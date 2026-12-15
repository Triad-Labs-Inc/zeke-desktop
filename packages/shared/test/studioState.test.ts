import {
  cancelApprovalState,
  canonicalJsonStringify,
  canTransitionApprovalStatus,
  canTransitionRunStatus,
  decideApprovalState,
  expireApprovalState,
  isTerminalApprovalStatus,
  isTerminalRunStatus,
  ChildRegisteredEvent,
  InitializeCommand,
  MainToRunnerEnvelope,
  orphanApprovalState,
  RunnerModelInfo,
  RunnerProviderCapability,
  RunnerToMainEnvelope,
  RunTarget,
  settleApprovalState,
  StudioApproval,
  StudioRun,
  studioNonTerminalRunStatuses,
  studioRunnerProtocolVersion,
  studioTerminalApprovalStatuses,
  studioTerminalRunStatuses,
  transitionRunStatus,
} from "@zeke/shared";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

describe("Studio run state transitions", () => {
  it("allows valid nonterminal lifecycle transitions", () => {
    expect(transitionRunStatus("queued", "starting")).toEqual({ ok: true, status: "starting" });
    expect(transitionRunStatus("starting", "running")).toEqual({ ok: true, status: "running" });
    expect(transitionRunStatus("running", "waiting_approval")).toEqual({
      ok: true,
      status: "waiting_approval",
    });
    expect(transitionRunStatus("waiting_approval", "running")).toEqual({
      ok: true,
      status: "running",
    });
    expect(transitionRunStatus("running", "cancelling")).toEqual({
      ok: true,
      status: "cancelling",
    });
    expect(transitionRunStatus("cancelling", "cancelled")).toEqual({
      ok: true,
      status: "cancelled",
    });
    expect(transitionRunStatus("running", "completed")).toEqual({
      ok: true,
      status: "completed",
    });
  });

  it("allows every nonterminal status to transition to interrupted on crash or restart", () => {
    for (const status of studioNonTerminalRunStatuses) {
      expect(isTerminalRunStatus(status)).toBe(false);
      expect(canTransitionRunStatus(status, "interrupted")).toBe(true);
      expect(transitionRunStatus(status, "interrupted")).toEqual({
        ok: true,
        status: "interrupted",
      });
    }
  });

  it("enforces immutable terminal run statuses", () => {
    const allTargets = [...studioNonTerminalRunStatuses, ...studioTerminalRunStatuses];
    for (const terminal of studioTerminalRunStatuses) {
      expect(isTerminalRunStatus(terminal)).toBe(true);
      for (const target of allTargets) {
        expect(canTransitionRunStatus(terminal, target)).toBe(false);
        expect(transitionRunStatus(terminal, target)).toEqual({
          ok: false,
          reason: "terminal_immutable",
          from: terminal,
          to: target,
        });
      }
    }
  });

  it("rejects invalid nonterminal jumps", () => {
    expect(transitionRunStatus("queued", "completed")).toEqual({
      ok: false,
      reason: "invalid_transition",
      from: "queued",
      to: "completed",
    });
    expect(transitionRunStatus("waiting_approval", "completed")).toEqual({
      ok: false,
      reason: "invalid_transition",
      from: "waiting_approval",
      to: "completed",
    });
    expect(transitionRunStatus("cancelling", "running")).toEqual({
      ok: false,
      reason: "invalid_transition",
      from: "cancelling",
      to: "running",
    });
  });
});

describe("Studio dual-lifetime approval transitions", () => {
  const pendingState = {
    status: "pending" as const,
    decision: null,
    decidedAt: null,
    settledAt: null,
    decisionNote: null,
  };

  it("transitions pending -> decided -> settled cleanly", () => {
    const decided = decideApprovalState(pendingState, "approved", "2026-01-01T00:00:01Z", "ok");
    expect(decided).toEqual({
      ok: true,
      state: {
        status: "decided",
        decision: "approved",
        decidedAt: "2026-01-01T00:00:01Z",
        settledAt: null,
        decisionNote: "ok",
      },
    });
    if (!decided.ok) {
      throw new Error("expected ok");
    }

    const settled = settleApprovalState(decided.state, "2026-01-01T00:00:02Z");
    expect(settled).toEqual({
      ok: true,
      state: {
        status: "settled",
        decision: "approved",
        decidedAt: "2026-01-01T00:00:01Z",
        settledAt: "2026-01-01T00:00:02Z",
        decisionNote: "ok",
      },
    });
  });

  it("preserves a recorded decision when orphaned before runner settlement", () => {
    const decided = decideApprovalState(pendingState, "approved", "2026-01-01T00:00:01Z", "allow");
    if (!decided.ok) {
      throw new Error("expected ok");
    }

    const orphaned = orphanApprovalState(decided.state, "2026-01-01T00:00:05Z");
    expect(orphaned).toEqual({
      ok: true,
      state: {
        status: "orphaned",
        decision: "approved",
        decidedAt: "2026-01-01T00:00:01Z",
        settledAt: "2026-01-01T00:00:05Z",
        decisionNote: "allow",
      },
    });
  });

  it("orphans an undecided pending approval with null decision", () => {
    expect(orphanApprovalState(pendingState, "2026-01-01T00:00:05Z")).toEqual({
      ok: true,
      state: {
        status: "orphaned",
        decision: null,
        decidedAt: null,
        settledAt: "2026-01-01T00:00:05Z",
        decisionNote: null,
      },
    });
  });

  it("rejects double decisions, settling undecided approvals, and expiring decided approvals", () => {
    const decided = decideApprovalState(pendingState, "denied", "2026-01-01T00:00:01Z");
    if (!decided.ok) {
      throw new Error("expected ok");
    }
    expect(decideApprovalState(decided.state, "approved", "2026-01-01T00:00:02Z")).toEqual({
      ok: false,
      reason: "already_decided",
      from: "decided",
      to: "decided",
    });
    expect(settleApprovalState(pendingState, "2026-01-01T00:00:02Z")).toEqual({
      ok: false,
      reason: "not_decided",
      from: "pending",
      to: "settled",
    });
    expect(expireApprovalState(decided.state, "2026-01-01T00:00:02Z")).toEqual({
      ok: false,
      reason: "not_pending",
      from: "decided",
      to: "expired",
    });
  });

  it("cancels pending or decided approvals and locks all terminal statuses", () => {
    const cancelled = cancelApprovalState(pendingState, "2026-01-01T00:00:03Z");
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) {
      throw new Error("expected ok");
    }
    expect(cancelled.state.status).toBe("cancelled");

    for (const terminal of studioTerminalApprovalStatuses) {
      expect(isTerminalApprovalStatus(terminal)).toBe(true);
      expect(canTransitionApprovalStatus(terminal, "decided")).toBe(false);
      expect(canTransitionApprovalStatus(terminal, "orphaned")).toBe(false);
      const state = {
        status: terminal,
        decision: "approved" as const,
        decidedAt: "2026-01-01T00:00:01Z",
        settledAt: "2026-01-01T00:00:02Z",
        decisionNote: null,
      };
      expect(decideApprovalState(state, "denied", "2026-01-01T00:00:09Z").ok).toBe(false);
      expect(settleApprovalState(state, "2026-01-01T00:00:09Z").ok).toBe(false);
      expect(orphanApprovalState(state, "2026-01-01T00:00:09Z").ok).toBe(false);
      expect(cancelApprovalState(state, "2026-01-01T00:00:09Z").ok).toBe(false);
      expect(expireApprovalState(state, "2026-01-01T00:00:09Z").ok).toBe(false);
    }
  });
});

describe("Studio wire & protocol schemas", () => {
  it("round-trips RunTarget, StudioRun, StudioApproval, and runner envelopes", () => {
    const target = Schema.decodeUnknownSync(RunTarget)({
      providerInstanceId: "claude-code:default",
      provider: "claude-code",
      model: "claude-sonnet-4-6",
      options: { permissionMode: "supervised", reasoningEffort: "high" },
    });

    const run = Schema.decodeUnknownSync(StudioRun)({
      runId: "run-1",
      chatId: "chat-1",
      userMessageId: "msg-1",
      assistantMessageId: null,
      clientRequestId: "req-1",
      target,
      origin: "studio",
      parentRunId: null,
      recoveryOfRunId: "run-0",
      providerSessionId: null,
      status: "queued",
      plan: null,
      errorCode: null,
      errorMessage: null,
      createdAt: "2026-01-01T00:00:00Z",
      startedAt: null,
      finishedAt: null,
      suspendedAt: null,
    });
    expect(run.recoveryOfRunId).toBe("run-0");

    const approval = Schema.decodeUnknownSync(StudioApproval)({
      approvalId: "appr-1",
      runId: "run-1",
      chatId: "chat-1",
      kind: "command",
      title: "Run tests",
      plainSummary: "Run vitest in the chat workspace",
      technicalDetails: { command: "pnpm test" },
      targetPath: "work/package.json",
      status: "pending",
      decision: null,
      decisionNote: null,
      requestedAt: "2026-01-01T00:00:01Z",
      decidedAt: null,
      settledAt: null,
    });
    expect(approval.kind).toBe("command");

    const mainEnvelope = Schema.decodeUnknownSync(MainToRunnerEnvelope)({
      protocolVersion: studioRunnerProtocolVersion,
      epoch: 1,
      seq: 2,
      payload: {
        _tag: "Initialize",
        limits: {
          maxInFlightBytesPerRun: 1024 * 1024,
          maxInFlightBytesGlobal: 8 * 1024 * 1024,
          controlReserveBytes: 256 * 1024,
        },
      },
    });
    expect(Schema.is(InitializeCommand)(mainEnvelope.payload)).toBe(true);

    const runnerEnvelope = Schema.decodeUnknownSync(RunnerToMainEnvelope)({
      protocolVersion: studioRunnerProtocolVersion,
      epoch: 1,
      seq: 3,
      payload: {
        _tag: "ChildRegistered",
        runId: "run-1",
        pid: 1234,
        pgid: 1234,
        binary: "/opt/homebrew/bin/claude",
      },
    });
    expect(Schema.is(ChildRegisteredEvent)(runnerEnvelope.payload)).toBe(true);

    const modelInfo = Schema.decodeUnknownSync(RunnerModelInfo)({
      id: "claude-opus-5-5",
      label: "Opus 5.5",
      description: "Complex work and everyday tasks",
      isDefault: true,
      supportsEffort: true,
      supportedEfforts: ["low", "medium", "high", "max"],
    });
    expect(modelInfo.id).toBe("claude-opus-5-5");

    const capabilityWithModels = Schema.decodeUnknownSync(RunnerProviderCapability)({
      provider: "claude-code",
      status: "ready",
      binaryPath: "/usr/local/bin/claude",
      version: "2.1.346",
      minimumVersion: "2.0.0",
      configDir: null,
      models: ["claude-opus-5-5"],
      modelInfos: [modelInfo],
      authCommand: "claude auth login",
      installCommand: "curl -fsSL https://claude.ai/install.sh | bash",
      detail: "Signed in to Claude Code.",
    });
    expect(capabilityWithModels.modelInfos?.[0]?.label).toBe("Opus 5.5");
  });

  it("canonicalizes object key order and sparse array holes deterministically", () => {
    const a = canonicalJsonStringify({ b: 2, a: { y: 1, x: undefined, z: 3 } });
    const b = canonicalJsonStringify({ a: { z: 3, y: 1 }, b: 2 });
    expect(a).toBe(b);
    expect(a).toBe('{"a":{"y":1,"z":3},"b":2}');
    // Sparse arrays serialize holes as null, matching JSON.stringify.
    const oneHole: Array<unknown> = [];
    oneHole.length = 1;
    expect(canonicalJsonStringify(oneHole)).toBe("[null]");
    const sparse: Array<unknown> = [];
    sparse.length = 2;
    sparse[1] = "ok";
    expect(canonicalJsonStringify(sparse)).toBe('[null,"ok"]');
    expect(canonicalJsonStringify(oneHole)).not.toBe(canonicalJsonStringify([]));
  });
});
