import {
  cancelApprovalState,
  canonicalJsonStringify,
  capPermissionMode,
  clampPermissionModeToSupported,
  classifyStudioModelOptions,
  findOptionValueForLegacyEffort,
  formatStudioModelOptionValueLabel,
  isSafeModelOptionToken,
  isStudioPermissionMode,
  permissionModeRank,
  sanitizeRunTargetExtraOptions,
  studioProviderPermissionModes,
  studioReasoningEffortFromOptionValue,
  canonicalStudioActivityId,
  canTransitionApprovalStatus,
  canTransitionRunStatus,
  ChildRegisteredEvent,
  decideApprovalState,
  expireApprovalState,
  InitializeCommand,
  isTerminalApprovalStatus,
  isTerminalRunStatus,
  MainToRunnerEnvelope,
  orphanApprovalState,
  RunnerModelInfo,
  RunnerProviderCapability,
  RunnerToMainEnvelope,
  RunTarget,
  settleApprovalState,
  shortenStudioThreadReport,
  studioThreadMessageBodyMaxLength,
  StartRunCommand,
  StudioActivityItem,
  StudioApproval,
  StudioChat,
  studioChatRootId,
  StudioLibraryFile,
  StudioLibraryFileVersion,
  StudioLibrarySearchMatch,
  StudioRun,
  studioLibraryFileOrigins,
  studioNonTerminalRunStatuses,
  studioRunnerProtocolVersion,
  studioTerminalApprovalStatuses,
  studioTerminalRunStatuses,
  topLevelStudioChatPlace,
  transitionRunStatus,
  upsertStudioActivity,
} from "@zeke/shared";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

describe("Studio permission modes", () => {
  it("ranks the four tiers from narrowest to widest", () => {
    expect(permissionModeRank).toEqual({
      supervised: 0,
      allow_edits: 1,
      auto: 2,
      full_access: 3,
    });
    expect(capPermissionMode("full_access", "auto")).toBe("auto");
    expect(capPermissionMode("auto", "allow_edits")).toBe("allow_edits");
  });

  it("recognises only the four modes", () => {
    for (const mode of ["supervised", "allow_edits", "auto", "full_access"]) {
      expect(isStudioPermissionMode(mode)).toBe(true);
    }
    for (const value of ["yolo", "", null, undefined, 2, "Auto", ["auto"]]) {
      expect(isStudioPermissionMode(value)).toBe(false);
    }
  });

  it("clamps to the widest supported mode at or below the request", () => {
    const noAuto = ["supervised", "allow_edits", "full_access"] as const;
    expect(clampPermissionModeToSupported("auto", noAuto)).toBe("allow_edits");
    expect(clampPermissionModeToSupported("full_access", noAuto)).toBe("full_access");
    expect(clampPermissionModeToSupported("full_access", ["supervised", "auto"])).toBe("auto");
    expect(clampPermissionModeToSupported("allow_edits", ["supervised"])).toBe("supervised");
  });

  it("keeps the request when no list is declared, and falls to the narrowest mode otherwise", () => {
    expect(clampPermissionModeToSupported("auto")).toBe("auto");
    expect(clampPermissionModeToSupported("full_access", [])).toBe("full_access");
    expect(clampPermissionModeToSupported("supervised", ["full_access", "allow_edits"])).toBe(
      "allow_edits",
    );
  });

  it("declares Auto only for agents that have one", () => {
    expect(studioProviderPermissionModes.codex).toContain("auto");
    expect(studioProviderPermissionModes["claude-code"]).toContain("auto");
    expect(studioProviderPermissionModes.antigravity).toContain("auto");
    expect(studioProviderPermissionModes.opencode).not.toContain("auto");
    expect(studioProviderPermissionModes.pi).not.toContain("auto");
  });

  it("decodes auto in RunTarget and optional supportedPermissionModes on capabilities", () => {
    const target = Schema.decodeUnknownSync(RunTarget)({
      providerInstanceId: "codex:default",
      provider: "codex",
      model: "gpt-5.4",
      options: { permissionMode: "auto" },
    });
    expect(target.options.permissionMode).toBe("auto");
    const base = {
      provider: "codex",
      status: "ready",
      binaryPath: null,
      version: null,
      minimumVersion: null,
      configDir: null,
      models: [],
      authCommand: null,
      installCommand: null,
      detail: null,
    };
    expect(Schema.decodeUnknownSync(RunnerProviderCapability)(base).supportedPermissionModes).toBe(
      undefined,
    );
    expect(
      Schema.decodeUnknownSync(RunnerProviderCapability)({
        ...base,
        supportedPermissionModes: ["supervised", "auto"],
      }).supportedPermissionModes,
    ).toEqual(["supervised", "auto"]);
    expect(() =>
      Schema.decodeUnknownSync(RunnerProviderCapability)({
        ...base,
        supportedPermissionModes: ["yolo"],
      }),
    ).toThrow(/"full_access"/);
  });
});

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

  it("preserves a recorded decision when orphaned or cancelled before runner settlement", () => {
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

    const cancelled = cancelApprovalState(decided.state, "2026-01-01T00:00:06Z");
    expect(cancelled).toEqual({
      ok: true,
      state: {
        status: "cancelled",
        decision: "approved",
        decidedAt: "2026-01-01T00:00:01Z",
        settledAt: "2026-01-01T00:00:06Z",
        decisionNote: "allow",
      },
    });
  });

  it("forbids re-deciding, expiring after decision, or settling before decision", () => {
    expect(settleApprovalState(pendingState, "2026-01-01T00:00:02Z")).toEqual({
      ok: false,
      reason: "not_decided",
      from: "pending",
      to: "settled",
    });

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
    expect(expireApprovalState(decided.state, "2026-01-01T00:00:03Z")).toEqual({
      ok: false,
      reason: "not_pending",
      from: "decided",
      to: "expired",
    });
  });

  it("enforces immutable terminal approval statuses", () => {
    for (const terminal of studioTerminalApprovalStatuses) {
      expect(isTerminalApprovalStatus(terminal)).toBe(true);
      expect(canTransitionApprovalStatus(terminal, "settled")).toBe(false);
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

describe("Studio wire, library & protocol schemas", () => {
  it("round-trips RunTarget, StudioRun, StudioApproval, library files, and runner envelopes", () => {
    const target = Schema.decodeSync(RunTarget)({
      providerInstanceId: "claude-code:default",
      provider: "claude-code",
      model: "claude-sonnet-4-6",
      options: { permissionMode: "supervised", reasoningEffort: "high" },
    });

    const run = Schema.decodeSync(StudioRun)({
      runId: "run-1",
      chatId: "chat-1",
      userMessageId: "msg-1",
      assistantMessageId: null,
      clientRequestId: "req-1",
      requestHash: "abc123deadbeef",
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
    expect(run.requestHash).toBe("abc123deadbeef");

    const approval = Schema.decodeSync(StudioApproval)({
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

    expect(studioLibraryFileOrigins).toEqual([
      "attachment",
      "generated",
      "imported",
      "native_document",
    ]);

    const libraryFile = Schema.decodeSync(StudioLibraryFile)({
      fileId: "file-1",
      sourceChatId: null,
      projectId: null,
      sourceChatTitle: "Q4 Review",
      origin: "attachment",
      relativePath: "inputs/budget.xlsx",
      storagePath: "library/file-1/current/budget.xlsx",
      originalPath: "library/file-1/original/budget.xlsx",
      displayName: "budget.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      sizeBytes: 2048,
      latestVersionId: "ver-1",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:01:00Z",
      deletedAt: null,
    });
    expect(libraryFile.sourceChatId).toBeNull();
    expect(libraryFile.originalPath).toBe("library/file-1/original/budget.xlsx");

    const fileVersion = Schema.decodeSync(StudioLibraryFileVersion)({
      versionId: "ver-1",
      fileId: "file-1",
      versionNumber: 1,
      runId: null,
      snapshotPath: "library/file-1/versions/v1/budget.xlsx",
      sha256: "e3b0c44298fc1c149afbf4c8996fb924",
      sizeBytes: 2048,
      pinned: true,
      createdAt: "2026-01-01T00:00:00Z",
    });
    expect(fileVersion.versionNumber).toBe(1);

    const searchMatch = Schema.decodeSync(StudioLibrarySearchMatch)({
      fileId: "file-1",
      sourceChatId: null,
      sourceChatTitle: "Q4 Review",
      displayName: "budget.xlsx",
      relativePath: "inputs/budget.xlsx",
      snippet: "Quarterly forecast",
    });
    expect(searchMatch.sourceChatId).toBeNull();

    const mainEnvelope = Schema.decodeSync(MainToRunnerEnvelope)({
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

    const runnerEnvelope = Schema.decodeSync(RunnerToMainEnvelope)({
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

    const activity = Schema.decodeSync(StudioActivityItem)({
      id: "act-1",
      kind: "tool",
      title: "Inspect workspace",
      detail: null,
      status: "running",
      startedAt: "2026-01-01T00:00:00Z",
      finishedAt: null,
    });
    expect(activity.detail).toBeNull();
    expect(activity.finishedAt).toBeNull();

    const startRun = Schema.decodeSync(StartRunCommand)({
      _tag: "StartRun",
      runId: "run-1",
      chatId: "chat-1",
      prompt: "Summarize",
      fallbackPrompt: null,
      workDir: "/tmp/work",
      inputsDir: null,
      attachments: [],
      target,
      providerSessionId: null,
      nativeSessionRef: null,
      resumeGeneration: 0,
    });
    expect(startRun.fallbackPrompt).toBeNull();
    expect(startRun.inputsDir).toBeNull();

    const modelInfo = Schema.decodeSync(RunnerModelInfo)({
      id: "claude-opus-5-5",
      label: "Opus 5.5",
      description: "Complex work and everyday tasks",
      isDefault: true,
      supportsEffort: true,
      supportedEfforts: ["low", "medium", "high", "max"],
    });
    expect(modelInfo.id).toBe("claude-opus-5-5");

    const capabilityWithModels = Schema.decodeSync(RunnerProviderCapability)({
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

  it("canonicalizes object key order, sparse array holes, and heartbeat activity IDs", () => {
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

    expect(canonicalStudioActivityId("toolu_abc-heartbeat-0")).toBe("toolu_abc");
    expect(canonicalStudioActivityId("toolu_abc-heartbeat-42")).toBe("toolu_abc");
    expect(canonicalStudioActivityId("toolu_abc")).toBe("toolu_abc");
  });
});

describe("Studio activity contentOffset", () => {
  const base: StudioActivityItem = {
    id: "toolu_1",
    kind: "command",
    title: "Run tests",
    detail: null,
    status: "running",
    startedAt: "2026-12-16T08:00:00.000Z",
    finishedAt: null,
  };

  it("decodes steps with and without an offset, and rejects a negative or fractional one", () => {
    const decode = Schema.decodeUnknownSync(StudioActivityItem);
    expect(decode(base)).toEqual(base);
    expect("contentOffset" in decode(base)).toBe(false);
    expect(decode({ ...base, contentOffset: 42 }).contentOffset).toBe(42);
    expect(() => decode({ ...base, contentOffset: -1 })).toThrow(/contentOffset/);
    expect(() => decode({ ...base, contentOffset: 1.5 })).toThrow(/contentOffset/);
  });

  it("keeps a step's first offset when later events for it carry another", () => {
    const first = upsertStudioActivity([], { ...base, contentOffset: 12 });
    const settled = upsertStudioActivity(first, {
      ...base,
      status: "completed",
      finishedAt: "2026-12-16T08:00:04.000Z",
      contentOffset: 80,
    });
    expect(settled).toEqual([
      {
        ...base,
        status: "completed",
        finishedAt: "2026-12-16T08:00:04.000Z",
        contentOffset: 12,
      },
    ]);

    // A step first seen without one (older app) takes the first offset it is given.
    const legacy = upsertStudioActivity([], base);
    expect(upsertStudioActivity(legacy, { ...base, contentOffset: 30 })[0]?.contentOffset).toBe(30);
    // Heartbeats never move it either.
    const heartbeat = upsertStudioActivity(first, {
      ...base,
      id: "toolu_1-heartbeat-0",
      contentOffset: 99,
    });
    expect(heartbeat[0]?.contentOffset).toBe(12);
  });
});

describe("Studio model option classification, formatting, and extra sanitization", () => {
  it("validates safe option tokens and bounds RunTarget.options.extra", () => {
    expect(isSafeModelOptionToken("reasoning_effort")).toBe(true);
    expect(isSafeModelOptionToken("xhigh")).toBe(true);
    expect(isSafeModelOptionToken("tier-1.fast")).toBe(true);
    expect(isSafeModelOptionToken("")).toBe(false);
    expect(isSafeModelOptionToken("__proto__")).toBe(false);
    expect(isSafeModelOptionToken("constructor")).toBe(false);
    expect(isSafeModelOptionToken("prototype")).toBe(false);
    expect(isSafeModelOptionToken("bad space")).toBe(false);
    expect(isSafeModelOptionToken("line\nbreak")).toBe(false);
    expect(isSafeModelOptionToken("a".repeat(65))).toBe(false);
    expect(isSafeModelOptionToken(123)).toBe(false);

    expect(sanitizeRunTargetExtraOptions(null)).toBeUndefined();
    expect(sanitizeRunTargetExtraOptions([])).toBeUndefined();
    expect(
      sanitizeRunTargetExtraOptions({ "bad key": "low", effort: { nested: true } }),
    ).toBeUndefined();

    const oversized: Record<string, unknown> = {
      constructor: "pollute",
      prototype: "pollute",
      nonString: 42,
    };
    for (let i = 0; i < 12; i += 1) {
      oversized[`opt_${i}`] = `val_${i}`;
    }
    const sanitized = sanitizeRunTargetExtraOptions(oversized);
    expect(Object.keys(sanitized ?? {})).toHaveLength(8);
    expect(sanitized?.opt_0).toBe("val_0");
    expect(sanitized?.opt_7).toBe("val_7");
    expect(sanitized?.opt_8).toBeUndefined();
  });

  it("formats wire option values and classifies thinking, fast-mode, and secondary options", () => {
    expect(formatStudioModelOptionValueLabel("off")).toBe("Off");
    expect(formatStudioModelOptionValueLabel("minimal")).toBe("Minimal");
    expect(formatStudioModelOptionValueLabel("low")).toBe("Low");
    expect(formatStudioModelOptionValueLabel("medium")).toBe("Medium");
    expect(formatStudioModelOptionValueLabel("high")).toBe("High");
    expect(formatStudioModelOptionValueLabel("xhigh")).toBe("Extra High");
    expect(formatStudioModelOptionValueLabel("extra")).toBe("Extra");
    expect(formatStudioModelOptionValueLabel("max")).toBe("Max");
    expect(formatStudioModelOptionValueLabel("ultra")).toBe("Ultra");
    expect(formatStudioModelOptionValueLabel("ultrathink")).toBe("Ultrathink");
    expect(formatStudioModelOptionValueLabel("persistent")).toBe("Persistent");
    expect(formatStudioModelOptionValueLabel("standard")).toBe("Standard");
    expect(formatStudioModelOptionValueLabel("fast")).toBe("Fast");
    expect(formatStudioModelOptionValueLabel("custom_verbosity-mode")).toBe(
      "Custom Verbosity Mode",
    );

    for (const thinkingId of [
      "reasoning_effort",
      "effort",
      "thought_level",
      "variant",
      "thinking_level",
      "reasoningEffort",
    ]) {
      const classified = classifyStudioModelOptions([
        {
          id: thinkingId,
          label: "Reasoning",
          values: [{ id: "high", label: "High" }],
          default: "high",
        },
        {
          id: thinkingId === "effort" ? "fast_mode" : "service_tier",
          label: "Speed",
          values: [
            { id: "standard", label: "Standard" },
            { id: "fast", label: "Fast" },
          ],
          default: "standard",
        },
        {
          id: "verbosity",
          label: "Verbosity",
          values: [{ id: "concise", label: "Concise" }],
          default: "concise",
        },
      ]);
      expect(classified.thinking?.id).toBe(thinkingId);
      expect(classified.fastMode?.id).toBe(thinkingId === "effort" ? "fast_mode" : "service_tier");
      expect(classified.secondary.map((o) => o.id)).toEqual(["verbosity"]);
    }

    expect(classifyStudioModelOptions(undefined)).toEqual({
      thinking: null,
      fastMode: null,
      secondary: [],
    });
  });

  it("maps native thinking values to/from legacy 4-level reasoningEffort", () => {
    expect(studioReasoningEffortFromOptionValue("low")).toBe("low");
    expect(studioReasoningEffortFromOptionValue("medium")).toBe("medium");
    expect(studioReasoningEffortFromOptionValue("high")).toBe("high");
    expect(studioReasoningEffortFromOptionValue("xhigh")).toBe("max");
    expect(studioReasoningEffortFromOptionValue("ultra")).toBe("max");
    expect(studioReasoningEffortFromOptionValue("persistent")).toBe("max");
    expect(studioReasoningEffortFromOptionValue("ultrathink")).toBe("max");
    expect(studioReasoningEffortFromOptionValue("extra")).toBe("max");
    expect(studioReasoningEffortFromOptionValue("off")).toBeUndefined();
    expect(studioReasoningEffortFromOptionValue("minimal")).toBeUndefined();

    const codexOpt = {
      id: "reasoning_effort",
      label: "Reasoning",
      values: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
        { id: "xhigh", label: "Extra High" },
        { id: "ultra", label: "Ultra" },
      ],
      default: "medium",
    };
    expect(findOptionValueForLegacyEffort(codexOpt, "high")).toBe("high");
    expect(findOptionValueForLegacyEffort(codexOpt, "max")).toBe("xhigh");

    const cappedOpt = {
      id: "effort",
      label: "Effort",
      values: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
      ],
      default: "medium",
    };
    expect(findOptionValueForLegacyEffort(cappedOpt, "max")).toBe("high");
  });
});

describe("Studio threads inside threads", () => {
  const saved = {
    chatId: "c-1",
    title: "T",
    titleSource: "auto",
    projectId: null,
    codebaseId: null,
    executionMode: "project_only",
    worktreePath: null,
    worktreeBranch: null,
    status: "active",
    workDir: null,
    draftText: "",
    lastTarget: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null,
  };
  const decodeChat = Schema.decodeUnknownSync(StudioChat);

  it("reads a chat saved before threads nested as a top-level one", () => {
    const chat = decodeChat(saved);
    expect(chat).toEqual({ ...saved, ...topLevelStudioChatPlace });
    expect(studioChatRootId(chat)).toBe("c-1");
  });

  it("keeps a sub-thread's place, and refuses an unknown access", () => {
    const place = {
      parentChatId: "c-0",
      rootChatId: "c-top",
      createdBy: "agent",
      spawnedByRunId: "r-1",
      access: "read_only",
      readsChatId: "c-2",
    };
    const chat = decodeChat({ ...saved, ...place });
    expect(chat).toEqual({ ...saved, ...place });
    expect(studioChatRootId(chat)).toBe("c-top");
    expect(() => decodeChat({ ...saved, access: "admin" })).toThrow(/access/);
  });

  it("shortens only a report that is too long, and says by how much", () => {
    const fits = "x".repeat(studioThreadMessageBodyMaxLength);
    expect(shortenStudioThreadReport(fits)).toBe(fits);
    // An emoji on the cut goes whole, wherever the cut falls.
    for (const start of ["", "x"]) {
      const body = `${start}${"😀".repeat(studioThreadMessageBodyMaxLength)}`;
      const short = shortenStudioThreadReport(body);
      expect(short.length).toBeLessThanOrEqual(studioThreadMessageBodyMaxLength);
      expect(short.isWellFormed()).toBe(true);
      const [kept = "", note = ""] = short.split("\n\n");
      expect(note).toBe(
        `[Shortened by Zeke: ${body.length - kept.length} more characters were left out.]`,
      );
    }
  });
});
