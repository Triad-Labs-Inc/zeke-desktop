import type { RunnerProviderCapability, RunTarget, StudioMessage, StudioRun } from "@zeke/shared";
import { describe, expect, it } from "vitest";
import {
  reconcileModelSelection,
  resolveEffortForModel,
} from "../src/renderer/lib/studioModels.ts";
import {
  computeStudioTimelineSwitches,
  formatSameProviderSwitchLabel,
} from "../src/renderer/lib/studioModelSwitch.ts";

const now = "2026-01-01T00:00:00.000Z";

const liveCapabilities: ReadonlyArray<RunnerProviderCapability> = [
  {
    provider: "claude-code",
    status: "ready",
    binaryPath: "/usr/local/bin/claude",
    version: "2.1.0",
    minimumVersion: "2.0.0",
    configDir: null,
    models: ["claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5"],
    modelInfos: [
      {
        id: "claude-sonnet-4-6",
        label: "Sonnet 4.6",
        description: null,
        isDefault: true,
        supportsEffort: true,
        supportedEfforts: ["low", "medium", "high"],
      },
      {
        id: "claude-opus-4-6",
        label: "Opus 4.6",
        description: null,
        supportsEffort: true,
        supportedEfforts: ["low", "medium", "high", "max"],
      },
      {
        id: "claude-haiku-4-5",
        label: "Haiku 4.5",
        description: null,
        supportsEffort: false,
        supportedEfforts: [],
      },
    ],
    authCommand: "claude auth login",
    installCommand: "curl -fsSL https://claude.ai/install.sh | bash",
    detail: "Signed in to Claude Code.",
  },
  {
    provider: "codex",
    status: "ready",
    binaryPath: "/usr/local/bin/codex",
    version: "0.120.0",
    minimumVersion: "0.100.0",
    configDir: null,
    models: ["gpt-5.4"],
    modelInfos: [
      {
        id: "gpt-5.4",
        label: "GPT-5.4",
        description: null,
        isDefault: true,
        supportsEffort: true,
        supportedEfforts: ["low", "high"],
      },
    ],
    authCommand: "codex login",
    installCommand: "npm install -g @openai/codex",
    detail: "Signed in to Codex.",
  },
  {
    provider: "antigravity",
    status: "ready",
    binaryPath: "/usr/local/bin/agy",
    version: "1.6.0",
    minimumVersion: "1.5.1",
    configDir: null,
    models: ["gemini-3.1-pro"],
    modelInfos: [
      {
        id: "gemini-3.1-pro",
        label: "Gemini 3.1 Pro",
        description: null,
        isDefault: true,
        supportsEffort: true,
        supportedEfforts: ["medium", "high"],
      },
    ],
    authCommand: "agy login",
    installCommand: "Download Antigravity",
    detail: "Signed in to Antigravity.",
  },
];

const makeTarget = (
  provider: RunTarget["provider"],
  model: string,
  reasoningEffort?: RunTarget["options"]["reasoningEffort"],
): RunTarget => ({
  providerInstanceId: `${provider}:default`,
  provider,
  model,
  options: {
    permissionMode: "supervised",
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
  },
});

const makeRun = (
  runId: string,
  target: RunTarget,
  status: StudioRun["status"] = "completed",
): StudioRun => ({
  runId,
  chatId: "chat-1",
  userMessageId: `u-${runId}`,
  assistantMessageId: `a-${runId}`,
  clientRequestId: `req-${runId}`,
  requestHash: `hash-${runId}`,
  target,
  origin: "studio",
  parentRunId: null,
  recoveryOfRunId: null,
  providerSessionId: null,
  status,
  plan: null,
  errorCode: null,
  errorMessage: null,
  createdAt: now,
  startedAt: now,
  finishedAt: status === "completed" ? now : null,
  suspendedAt: null,
});

const makeMsg = (
  messageId: string,
  runId: string,
  role: StudioMessage["role"],
  content: string,
): StudioMessage => ({
  messageId,
  chatId: "chat-1",
  runId,
  role,
  content,
  attachments: [],
  finalized: true,
  createdAt: now,
  updatedAt: now,
});

describe("Studio model selection, late-reply safety, and timeline switches", () => {
  it("computes same-provider switches, cross-provider handoffs, and pending bottom handoffs accurately", () => {
    const r1 = makeRun("r1", makeTarget("claude-code", "claude-sonnet-4-6", "medium"));
    const r2 = makeRun("r2", makeTarget("claude-code", "claude-opus-4-6", "high"));
    const r3 = makeRun("r3", makeTarget("codex", "gpt-5.4", "high"));

    const messages: ReadonlyArray<StudioMessage> = [
      makeMsg("m1", "r1", "user", "First"),
      makeMsg("m2", "r1", "assistant", "Done 1"),
      makeMsg("m3", "r2", "user", "Second"),
      makeMsg("m4", "r2", "assistant", "Done 2"),
      makeMsg("m5", "r3", "user", "Third"),
      makeMsg("m6", "r3", "assistant", "Done 3"),
    ];

    const state = computeStudioTimelineSwitches({
      runs: [r1, r2, r3],
      messages,
      capabilities: liveCapabilities,
      composerTarget: makeTarget("antigravity", "gemini-3.1-pro", "high"),
      hasActiveRun: false,
    });

    expect(state.hasMultipleModels).toBe(true);
    expect(state.sameProviderSwitchByMessageId.get("m3")).toBe("Sonnet 4.6 Medium → Opus 4.6 High");
    expect(state.handoffByMessageId.get("m5")).toEqual({
      fromLabel: "Claude Code · Opus 4.6",
      toLabel: "Codex · GPT-5.4",
    });
    expect(state.pendingHandoff).toEqual({
      fromLabel: "Codex · GPT-5.4",
      toLabel: "Antigravity · Gemini 3.1 Pro",
    });

    expect(formatSameProviderSwitchLabel(r1.target, r1.target, liveCapabilities)).toBeNull();
    expect(formatSameProviderSwitchLabel(r1.target, r3.target, liveCapabilities)).toBeNull();
  });

  it("enforces supported reasoning efforts and preserves explicit user model choices across late capability arrivals", () => {
    const haiku = resolveEffortForModel(
      {
        provider: "claude-code",
        model: "claude-haiku-4-5",
        label: "Haiku 4.5",
        description: null,
        isDefault: false,
        overflow: false,
        supportsEffort: false,
        supportedEfforts: [],
      },
      "high",
    );
    expect(haiku).toBeUndefined();

    // User explicitly picked Codex GPT-5.4 with "high" effort: late probe preserves it.
    const kept = reconcileModelSelection({
      current: { provider: "codex", model: "gpt-5.4", reasoningEffort: "high" },
      userPickedModel: true,
      capabilities: liveCapabilities,
    });
    expect(kept).toEqual({ provider: "codex", model: "gpt-5.4", reasoningEffort: "high" });

    // User explicitly picked a signed-out provider to inspect setup: late probe keeps their choice!
    const signedOutAgy = liveCapabilities.map((cap) =>
      cap.provider === "antigravity" ? { ...cap, status: "signed_out" as const } : cap,
    );
    const keptNonReady = reconcileModelSelection({
      current: { provider: "antigravity", model: "gemini-3.1-pro", reasoningEffort: "medium" },
      userPickedModel: true,
      capabilities: signedOutAgy,
    });
    expect(keptNonReady.provider).toBe("antigravity");
  });
});
