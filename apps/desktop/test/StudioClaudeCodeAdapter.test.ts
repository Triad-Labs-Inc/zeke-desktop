import type { PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import {
  type RunnerProviderCapability,
  RunnerToMainEnvelope,
  type RunTarget,
  StudioActivityItem,
  type StudioPlan,
} from "@zeke/shared";
import { Schema } from "effect";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, assert, describe, it } from "vitest";
import {
  buildClaudeChildEnv,
  buildClaudeSandboxSettings,
  createTrackedSdkProcessProxy,
  evaluateClaudeToolPermission,
} from "../src/runner/adapters/claudePermissionMediator.ts";
import {
  type ClaudeQueryRunner,
  makeClaudeCodeAdapter,
} from "../src/runner/adapters/claudeCodeAdapter.ts";
import { makeCredentialLock } from "../src/runner/adapters/credentialLock.ts";
import {
  type AdapterApprovalOutcome,
  type AdapterApprovalRequest,
  type AdapterRunInput,
  makeHarnessRegistry,
  makeProviderSessions,
} from "../src/runner/HarnessAdapter.ts";
import { isProcessGroupAlive, makeProcessHost } from "../src/runner/ProcessHost.ts";
import { type RunnerPort, startRunnerRuntime } from "../src/runner/RunnerRuntime.ts";
import {
  cleanupTempDirs,
  makeReadyClaudeDiscoveryDeps,
  makeTempDir,
} from "./studioRunnerTestHelpers.ts";

afterEach(() => {
  cleanupTempDirs();
});

const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const readyClaudeDeps = () => makeReadyClaudeDiscoveryDeps("claude-sonnet-4-6");

const makeBaseInput = (overrides: {
  readonly workDir: string;
  readonly protectedRoots?: ReadonlyArray<string>;
  readonly readOnlyRoots?: ReadonlyArray<string>;
  readonly inputsDir?: string | null;
  readonly prompt?: string;
  readonly fallbackPrompt?: string | null;
  readonly target?: RunTarget;
  readonly providerSessionId?: string | null;
  readonly nativeSessionRef?: string | null;
  readonly abortSignal?: AbortSignal;
  readonly processHost?: AdapterRunInput["processHost"];
  readonly onApproval?: (req: AdapterApprovalRequest) => Promise<AdapterApprovalOutcome>;
  readonly onApprovalSettled?: (approvalId: string) => void;
  readonly onDelta?: (delta: string) => void;
  readonly onActivity?: (item: StudioActivityItem) => void;
  readonly onPlan?: (plan: StudioPlan) => void;
  readonly onBound?: (info: {
    readonly providerSessionId: string;
    readonly nativeSessionRef: string;
    readonly configDir: string | null;
    readonly credentialGeneration: number;
  }) => void;
  readonly onTerminal?: (info: {
    readonly status: string;
    readonly errorCode?: string | null;
    readonly errorMessage?: string | null;
  }) => void;
}): AdapterRunInput => ({
  runId: "run-claude-1",
  chatId: "chat-1",
  prompt: overrides.prompt ?? "Hello Claude",
  fallbackPrompt: overrides.fallbackPrompt ?? null,
  workDir: overrides.workDir,
  protectedRoots: overrides.protectedRoots ?? [],
  readOnlyRoots: overrides.readOnlyRoots ?? [],
  inputsDir: overrides.inputsDir ?? null,
  attachments: [],
  target: overrides.target ?? {
    providerInstanceId: "claude-code:default",
    provider: "claude-code",
    model: "claude-sonnet-4-6",
    options: { permissionMode: "supervised", reasoningEffort: "medium" },
  },
  providerSessionId: overrides.providerSessionId ?? null,
  nativeSessionRef: overrides.nativeSessionRef ?? null,
  resumeGeneration: 0,
  processHost:
    overrides.processHost ??
    makeProcessHost({
      registerAndAwaitAck: async () => {},
      notifyExited: () => {},
    }),
  abortSignal: overrides.abortSignal ?? new AbortController().signal,
  emitter: {
    emitStarted: () => {},
    emitPromptHandedOver: () => {},
    emitTextDelta: (d) => overrides.onDelta?.(d),
    emitActivity: (item) => overrides.onActivity?.(item),
    emitPlan: (plan) => overrides.onPlan?.(plan),
    requestApproval: (req) =>
      overrides.onApproval?.(req) ?? Promise.resolve({ decision: "denied", decisionNote: null }),
    emitApprovalSettled: (approvalId) => overrides.onApprovalSettled?.(approvalId),
    emitProviderSessionBound: (info) => overrides.onBound?.(info),
    emitTerminal: (info) => overrides.onTerminal?.(info),
  },
});

describe("Claude Code SDK Adapter", () => {
  it("exposes accurate HarnessAdapterDescriptor and probes capabilities cleanly", async () => {
    const adapter = makeClaudeCodeAdapter({ discoveryDeps: readyClaudeDeps() });
    assert.strictEqual(adapter.provider, "claude-code");
    assert.strictEqual(adapter.kind, "local_cli");
    assert.strictEqual(adapter.descriptor.provider, "claude-code");
    assert.strictEqual(adapter.descriptor.supportsResume, true);
    assert.strictEqual(adapter.descriptor.supportsReasoningEffort, true);
    assert.strictEqual(adapter.descriptor.canEnforceNewFileOnly, false);
    assert.strictEqual(adapter.descriptor.supportsAllowOnce, true);
    assert.strictEqual(adapter.descriptor.supportsModelDiscovery, true);

    const cap: RunnerProviderCapability = await adapter.probeCapability();
    assert.strictEqual(cap.status, "ready");
    assert.strictEqual(cap.binaryPath, "/Users/test/.local/bin/claude");
    assert.deepStrictEqual(cap.models, ["claude-sonnet-4-6"]);
    assert.strictEqual(cap.modelInfos?.[0]?.description, "Test model");
  });

  it("streams text, mediates approvals (allow once & deny), allows inputs/ reads, and rewrites canonical write paths", async () => {
    const scopeDir = makeTempDir("zeke-claude-scope-");
    const workDir = path.join(scopeDir, "chats", "chat-1", "work");
    const inputsDir = path.join(scopeDir, "imports");
    const libraryDir = path.join(scopeDir, "library");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(inputsDir, { recursive: true });
    mkdirSync(libraryDir, { recursive: true });
    writeFileSync(path.join(inputsDir, "brief.txt"), "hello", "utf8");
    writeFileSync(path.join(workDir, "existing.txt"), "old", "utf8");

    const approvals: Array<AdapterApprovalRequest> = [];
    const permissionResults: Array<PermissionResult | null> = [];
    const boundSessions: Array<{
      readonly providerSessionId: string;
      readonly nativeSessionRef: string;
    }> = [];
    let capturedPathToExecutable: string | undefined;
    let text = "";
    let terminalStatus: string | undefined;

    const queryRunner: ClaudeQueryRunner = ({ options }) => {
      capturedPathToExecutable = options.pathToClaudeCodeExecutable;
      return (async function* () {
        yield { type: "system", subtype: "init", session_id: "claude-sess-1" };
        if (options.canUseTool !== undefined) {
          const signal = new AbortController().signal;
          // 1. Read inside inputsDir -> auto-allowed without prompting.
          permissionResults.push(
            await options.canUseTool(
              "Read",
              { file_path: path.join(inputsDir, "brief.txt") },
              {
                signal,
                toolUseID: "tu-1",
                requestId: "req-1",
              },
            ),
          );
          // 2. Write new file in supervised mode -> prompts (canEnforceNewFileOnly: false), approves once with canonical path.
          permissionResults.push(
            await options.canUseTool(
              "Write",
              { file_path: "./sub/../draft.md", content: "hi" },
              {
                signal,
                toolUseID: "tu-2",
                requestId: "req-2",
              },
            ),
          );
          // 3. WebFetch -> prompts and user denies with custom note.
          permissionResults.push(
            await options.canUseTool(
              "WebFetch",
              { url: "https://example.com" },
              {
                signal,
                toolUseID: "tu-3",
                requestId: "req-3",
              },
            ),
          );
          // 4. Write into protected libraryDir -> denied immediately without prompting.
          permissionResults.push(
            await options.canUseTool(
              "Write",
              { file_path: path.join(libraryDir, "secret.txt"), content: "x" },
              { signal, toolUseID: "tu-4", requestId: "req-4" },
            ),
          );
        }
        yield {
          type: "stream_event",
          session_id: "claude-sess-1",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "Done." } },
        };
        yield { type: "result", subtype: "success", session_id: "claude-sess-1" };
      })();
    };

    const adapter = makeClaudeCodeAdapter({
      discoveryDeps: readyClaudeDeps(),
      queryRunner,
    });

    const input = makeBaseInput({
      workDir,
      protectedRoots: [scopeDir, inputsDir, libraryDir],
      inputsDir,
      onApproval: async (req) => {
        approvals.push(req);
        if (req.kind === "file_write") {
          return { decision: "approved", decisionNote: null };
        }
        return { decision: "denied", decisionNote: "Stay offline please." };
      },
      onDelta: (d) => {
        text += d;
      },
      onBound: (info) => boundSessions.push(info),
      onTerminal: (info) => {
        terminalStatus = info.status;
      },
    });

    const handle = await adapter.startRun(input);
    await handle.done;

    assert.strictEqual(capturedPathToExecutable, "/Users/test/.local/bin/claude");
    assert.strictEqual(text, "Done.");
    assert.strictEqual(terminalStatus, "completed");
    assert.strictEqual(boundSessions.length, 1);
    assert.strictEqual(boundSessions[0]?.nativeSessionRef, "claude-sess-1");
    // Only Write (new file in supervised) and WebFetch should prompt; Read(inputs) auto-allowed and Write(library) auto-denied.
    assert.strictEqual(approvals.length, 2);
    assert.strictEqual(approvals[0]?.kind, "file_write");
    assert.strictEqual(approvals[1]?.kind, "network");

    const canonicalDraft = path.join(realpathSync.native(workDir), "draft.md");
    assert.deepStrictEqual(permissionResults[0], {
      behavior: "allow",
      updatedInput: { file_path: path.join(inputsDir, "brief.txt") },
    });
    assert.deepStrictEqual(permissionResults[1], {
      behavior: "allow",
      updatedInput: { file_path: canonicalDraft, content: "hi" },
    });
    assert.deepStrictEqual(permissionResults[2], {
      behavior: "deny",
      message: "Stay offline please.",
    });
    assert.strictEqual(permissionResults[3]?.behavior, "deny");
  });

  it("blocks protected roots and symlink escapes across allow_edits and full_access modes", async () => {
    const outer = makeTempDir("zeke-claude-outer-");
    const workDir = path.join(outer, "chats", "c1", "work");
    const libraryDir = path.join(outer, "library");
    const outsideDir = makeTempDir("zeke-claude-outside-");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(libraryDir, { recursive: true });
    symlinkSync(outsideDir, path.join(workDir, "escape-link"));

    const protectedRoots = [outer, libraryDir];
    const ac = new AbortController();

    // allow_edits: clean write inside workDir allowed with canonical path; symlink escape denied.
    const allowEditsInput = makeBaseInput({
      workDir,
      protectedRoots,
      target: {
        providerInstanceId: "claude-code:default",
        provider: "claude-code",
        model: "claude-sonnet-4-6",
        options: { permissionMode: "allow_edits" },
      },
    });
    const cleanAllowed = await evaluateClaudeToolPermission(
      allowEditsInput,
      "Write",
      { file_path: "./report.md", content: "ok" },
      ac.signal,
    );
    assert.strictEqual(cleanAllowed.behavior, "allow");
    assert.strictEqual(
      cleanAllowed.behavior === "allow" ? cleanAllowed.updatedInput?.file_path : null,
      path.join(realpathSync.native(workDir), "report.md"),
    );

    const symlinkDenied = await evaluateClaudeToolPermission(
      allowEditsInput,
      "Write",
      { file_path: path.join(workDir, "escape-link", "pwn.txt"), content: "no" },
      ac.signal,
    );
    assert.strictEqual(symlinkDenied.behavior, "deny");

    // full_access: protected libraryDir & .zeke-versions MUST still be denied!
    const fullAccessInput = makeBaseInput({
      workDir,
      protectedRoots,
      target: {
        providerInstanceId: "claude-code:default",
        provider: "claude-code",
        model: "claude-sonnet-4-6",
        options: { permissionMode: "full_access" },
      },
    });
    const protectedLibDenied = await evaluateClaudeToolPermission(
      fullAccessInput,
      "Write",
      { file_path: path.join(libraryDir, "original.pdf"), content: "overwrite" },
      ac.signal,
    );
    assert.strictEqual(protectedLibDenied.behavior, "deny");

    const protectedVersionsDenied = await evaluateClaudeToolPermission(
      fullAccessInput,
      "Edit",
      { file_path: path.join(workDir, ".zeke-versions", "v1.md") },
      ac.signal,
    );
    assert.strictEqual(protectedVersionsDenied.behavior, "deny");
  });

  it("sanitizes SDK child env and fails cleanly on result with is_error: true", async () => {
    const workDir = makeTempDir("zeke-claude-err-");
    const sanitized = buildClaudeChildEnv("/tmp/claude-profile", {
      ELECTRON_RUN_AS_NODE: "1",
      OPENAI_API_KEY: "must-not-leak",
      CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
    });
    assert.isUndefined(sanitized.ELECTRON_RUN_AS_NODE);
    assert.isUndefined(sanitized.OPENAI_API_KEY);
    assert.strictEqual(sanitized.CLAUDE_CONFIG_DIR, "/tmp/claude-profile");
    assert.strictEqual(sanitized.CLAUDE_CODE_ENTRYPOINT, "zeke-desktop");

    let terminal:
      | {
          readonly status: string;
          readonly errorCode?: string | null;
          readonly errorMessage?: string | null;
        }
      | undefined;
    const adapter = makeClaudeCodeAdapter({
      discoveryDeps: readyClaudeDeps(),
      queryRunner: () =>
        (async function* () {
          yield {
            type: "result",
            subtype: "success",
            is_error: true,
            result: "Rate limit exceeded",
          };
        })(),
    });
    const handle = await adapter.startRun(
      makeBaseInput({
        workDir,
        onTerminal: (info) => {
          terminal = info;
        },
      }),
    );
    await handle.done;
    assert.strictEqual(terminal?.status, "failed");
    assert.strictEqual(terminal?.errorCode, "claude_result_error");
    assert.strictEqual(terminal?.errorMessage, "Rate limit exceeded");
  });

  it("tells a usage limit apart, and keeps its notice out of the reply", async () => {
    const resetsAt = Math.floor(Date.now() / 1_000) + 3_600;
    const notice = "You've hit your session limit · resets 3:40pm";
    const messages = [
      { type: "system", subtype: "init", session_id: "sess-limit" },
      { type: "assistant", message: { content: [{ type: "text", text: "Half is done." }] } },
      { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt } },
      {
        type: "assistant",
        error: "rate_limit",
        message: { content: [{ type: "text", text: notice }] },
      },
    ];
    // The result says so, or claims all went well.
    for (const result of [
      { type: "result", subtype: "success", is_error: true, result: notice },
      { type: "result", subtype: "success", is_error: false, result: notice },
    ]) {
      const deltas: Array<string> = [];
      const ends: Array<unknown> = [];
      const adapter = makeClaudeCodeAdapter({
        discoveryDeps: readyClaudeDeps(),
        queryRunner: () =>
          (async function* () {
            yield* [...messages, result];
          })(),
      });
      const handle = await adapter.startRun(
        makeBaseInput({
          workDir: makeTempDir("zeke-claude-limit-"),
          onDelta: (delta) => deltas.push(delta),
          onTerminal: (info) => ends.push(info),
        }),
      );
      await handle.done;
      assert.deepStrictEqual(deltas, ["Half is done."]);
      assert.deepStrictEqual(ends, [
        {
          status: "failed",
          errorCode: "claude_result_error",
          errorMessage: notice,
          limit: { resetsAt: new Date(resetsAt * 1_000).toISOString() },
        },
      ]);
    }
  });

  it("retries fresh with fallbackPrompt when native resume fails with session-not-found, minting a new providerSessionId", async () => {
    const workDir = makeTempDir("zeke-claude-resume-");
    const calls: Array<{ readonly prompt: string; readonly resume: string | undefined }> = [];
    const bound: Array<{ readonly providerSessionId: string; readonly nativeSessionRef: string }> =
      [];
    let text = "";
    let terminalStatus: string | undefined;

    const adapter = makeClaudeCodeAdapter({
      discoveryDeps: readyClaudeDeps(),
      queryRunner: ({ prompt, options }) => {
        calls.push({ prompt, resume: options.resume });
        if (options.resume === "missing-native-ref") {
          return (async function* () {
            yield {
              type: "result",
              subtype: "error_during_execution",
              is_error: true,
              errors: ["No conversation found with session ID: missing-native-ref"],
            };
          })();
        }
        return (async function* () {
          yield { type: "system", subtype: "init", session_id: "fresh-native-ref" };
          yield {
            type: "stream_event",
            session_id: "fresh-native-ref",
            event: {
              type: "content_block_delta",
              delta: { type: "text_delta", text: "Recovered cleanly." },
            },
          };
          yield { type: "result", subtype: "success", session_id: "fresh-native-ref" };
        })();
      },
    });

    const handle = await adapter.startRun(
      makeBaseInput({
        workDir,
        prompt: "Continue from where you left off.",
        fallbackPrompt:
          "Previous conversation context:\nUser: Draft outline\n\nCurrent user request:\nContinue from where you left off.",
        providerSessionId: "old-ps-id",
        nativeSessionRef: "missing-native-ref",
        onDelta: (d) => {
          text += d;
        },
        onBound: (info) => bound.push(info),
        onTerminal: (info) => {
          terminalStatus = info.status;
        },
      }),
    );
    await handle.done;

    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[0]?.resume, "missing-native-ref");
    assert.strictEqual(calls[0]?.prompt, "Continue from where you left off.");
    assert.isUndefined(calls[1]?.resume);
    assert.include(calls[1]?.prompt ?? "", "Previous conversation context:");
    assert.strictEqual(text, "Recovered cleanly.");
    assert.strictEqual(terminalStatus, "completed");
    assert.strictEqual(bound.length, 1);
    assert.notStrictEqual(bound[0]?.providerSessionId, "old-ps-id");
    assert.strictEqual(bound[0]?.nativeSessionRef, "fresh-native-ref");
  });

  it("prevents a delayed Claude session_id from resurrecting a session after retireSessions", async () => {
    const workDir = makeTempDir("zeke-claude-retire-");
    const credLock = makeCredentialLock();
    const streamEntered = deferred();
    const allowYield = deferred();
    const boundRefs: Array<string> = [];

    const adapter = makeClaudeCodeAdapter({
      credentialLock: credLock,
      discoveryDeps: readyClaudeDeps(),
      queryRunner: () =>
        (async function* () {
          streamEntered.resolve();
          await allowYield.promise;
          yield {
            type: "stream_event",
            session_id: "stale-claude-session",
            event: { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } },
          };
          yield { type: "result", subtype: "success", session_id: "stale-claude-session" };
        })(),
    });

    const handle = await adapter.startRun(
      makeBaseInput({
        workDir,
        onBound: (info) => boundRefs.push(info.nativeSessionRef),
      }),
    );
    await streamEntered.promise;

    await adapter.retireSessions({ configDir: null, credentialGeneration: 2 });
    allowYield.resolve();
    await handle.done;

    assert.deepStrictEqual(boundRefs, []);
    assert.strictEqual(credLock.generationOf({ provider: "claude-code", configDir: null }), 2);
  });

  it("cancels deterministically via interrupt/close while awaiting an interactive approval", async () => {
    const workDir = makeTempDir("zeke-claude-cancel-");
    let interrupted = false;
    let closed = false;
    const approvalRequested = deferred();
    let terminalStatus: string | undefined;

    const adapter = makeClaudeCodeAdapter({
      discoveryDeps: readyClaudeDeps(),
      queryRunner: ({ options }) => ({
        interrupt: async () => {
          interrupted = true;
        },
        close: () => {
          closed = true;
        },
        async *[Symbol.asyncIterator]() {
          if (options.canUseTool !== undefined) {
            approvalRequested.resolve();
            await options.canUseTool(
              "Bash",
              { command: "echo hi" },
              { signal: options.abortController!.signal, toolUseID: "tu-bash", requestId: "req-5" },
            );
          }
          yield { type: "result", subtype: "success" };
        },
      }),
    });

    const settledApprovals: Array<string> = [];
    const ac = new AbortController();
    const handle = await adapter.startRun(
      makeBaseInput({
        workDir,
        abortSignal: ac.signal,
        onApproval: () => new Promise<AdapterApprovalOutcome>(() => {}),
        onApprovalSettled: (id) => settledApprovals.push(id),
        onTerminal: (info) => {
          terminalStatus = info.status;
        },
      }),
    );
    await approvalRequested.promise;
    ac.abort("user_stop");
    await handle.cancel("user_stop");
    await handle.done;

    assert.isTrue(interrupted);
    assert.isTrue(closed);
    assert.strictEqual(terminalStatus, "cancelled");
    assert.deepStrictEqual(settledApprovals, []);
  });

  it("enforces SDK isolation, rejects multi-key path confusion and Glob traversal, and avoids unhandled rejection on failed approval delivery", async () => {
    const scopeDir = makeTempDir("zeke-claude-sec-");
    const workDir = path.join(scopeDir, "work");
    const protectedRoot = path.join(scopeDir, "library");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(protectedRoot, { recursive: true });

    // 1. SDK isolation flags (`settingSources: []` + `strictMcpConfig: true`)
    //    and OS-level sandbox rules for supervised/allow_edits (disabled in `full_access`,
    //    where command-text and file-write guards enforce protected/read-only roots).
    let capturedSettingSources: unknown;
    let capturedStrictMcp: unknown;
    let capturedSandbox: unknown;
    let capturedSettingsDelivery: unknown;
    const adapter = makeClaudeCodeAdapter({
      discoveryDeps: readyClaudeDeps(),
      queryRunner: ({ options }) => {
        capturedSettingSources = options.settingSources;
        capturedStrictMcp = options.strictMcpConfig;
        capturedSandbox = options.sandbox;
        capturedSettingsDelivery = options.settingsDelivery;
        return (async function* () {
          yield { type: "result", subtype: "success" };
        })();
      },
    });
    const runHandle = await adapter.startRun(
      makeBaseInput({ workDir, protectedRoots: [scopeDir, protectedRoot] }),
    );
    await runHandle.done;
    assert.deepStrictEqual(capturedSettingSources, []);
    assert.strictEqual(capturedStrictMcp, true);
    assert.strictEqual(capturedSettingsDelivery, "initialize");
    assert.deepStrictEqual(
      capturedSandbox,
      buildClaudeSandboxSettings("supervised", workDir, [scopeDir, protectedRoot]),
    );
    // Ancestor `scopeDir` must be omitted from `denyWrite` so `workDir` remains writable,
    // while non-ancestor `protectedRoot` and lazy/nonexistent `imports` are canonicalized.
    const lazyImports = path.join(scopeDir, "imports");
    const sb = buildClaudeSandboxSettings("supervised", workDir, [
      scopeDir,
      protectedRoot,
      lazyImports,
    ]);
    assert.isTrue(sb?.enabled);
    assert.isTrue(sb?.failIfUnavailable);
    assert.isFalse(sb?.autoAllowBashIfSandboxed);
    assert.isTrue(sb?.allowUnsandboxedCommands);
    assert.isTrue(sb?.network?.allowLocalBinding);
    assert.include(sb?.filesystem?.denyWrite ?? [], realpathSync.native(protectedRoot));
    assert.include(
      sb?.filesystem?.denyWrite ?? [],
      path.join(realpathSync.native(scopeDir), "imports"),
    );
    assert.notInclude(sb?.filesystem?.denyWrite ?? [], realpathSync.native(scopeDir));

    // In `full_access`, Seatbelt sandbox is NOT forced on (`undefined`).
    assert.isUndefined(
      buildClaudeSandboxSettings("full_access", workDir, [scopeDir, protectedRoot, lazyImports]),
    );
    let capturedFullAccessSandbox: unknown = "unset";
    let capturedFullAccessSettingsDelivery: unknown = "unset";
    const fullAccessAdapter = makeClaudeCodeAdapter({
      discoveryDeps: readyClaudeDeps(),
      queryRunner: ({ options }) => {
        capturedFullAccessSandbox = options.sandbox;
        capturedFullAccessSettingsDelivery = options.settingsDelivery;
        return (async function* () {
          yield { type: "result", subtype: "success" };
        })();
      },
    });
    const fullRunHandle = await fullAccessAdapter.startRun(
      makeBaseInput({
        workDir,
        protectedRoots: [scopeDir, protectedRoot],
        target: {
          providerInstanceId: "claude-code:default",
          provider: "claude-code",
          model: "claude-sonnet-4-6",
          options: { permissionMode: "full_access", reasoningEffort: "medium" },
        },
      }),
    );
    await fullRunHandle.done;
    assert.isUndefined(capturedFullAccessSandbox);
    assert.isUndefined(capturedFullAccessSettingsDelivery);

    const readOnlyRepo = makeTempDir("zeke-claude-readonly-");
    const fullAccessPrompts: Array<string> = [];
    const fullAccessBashInput = makeBaseInput({
      workDir,
      protectedRoots: [scopeDir, protectedRoot],
      readOnlyRoots: [readOnlyRepo],
      target: {
        providerInstanceId: "claude-code:default",
        provider: "claude-code",
        model: "claude-sonnet-4-6",
        options: { permissionMode: "full_access", reasoningEffort: "medium" },
      },
      onApproval: async (req) => {
        fullAccessPrompts.push(req.plainSummary);
        return { decision: "denied", decisionNote: null };
      },
    });

    // `Bash` touching protected roots MUST be hard-denied even in `full_access` (zero prompt).
    const unsandboxedBash = await evaluateClaudeToolPermission(
      fullAccessBashInput,
      "Bash",
      { command: "touch ../library/pwned", dangerouslyDisableSandbox: true },
      new AbortController().signal,
    );
    assert.strictEqual(unsandboxedBash.behavior, "deny");
    assert.strictEqual(fullAccessPrompts.length, 0);

    // Normal inspectable commands auto-allow in `full_access` (even when `description` mentions `~`).
    for (const command of [
      "git clone https://github.com/org/repo.git",
      "swift build",
      "make app-adhoc",
    ]) {
      const allowed = await evaluateClaudeToolPermission(
        fullAccessBashInput,
        "Bash",
        { command, description: "Run local workflow in ~ or .." },
        new AbortController().signal,
      );
      assert.strictEqual(allowed.behavior, "allow", command);
    }
    assert.strictEqual(fullAccessPrompts.length, 0);

    // Commands touching `readOnlyRoots` or wildcard evasions prompt in `full_access`.
    const readOnlyCmd = await evaluateClaudeToolPermission(
      fullAccessBashInput,
      "Bash",
      { command: `touch "${path.join(readOnlyRepo, "x.txt")}"` },
      new AbortController().signal,
    );
    assert.strictEqual(readOnlyCmd.behavior, "deny");
    assert.strictEqual(fullAccessPrompts.length, 1);
    assert.include(fullAccessPrompts[0] ?? "", "outside the sandbox");

    const wildcardCmd = await evaluateClaudeToolPermission(
      fullAccessBashInput,
      "Bash",
      { command: `rm -rf ${path.dirname(scopeDir)}/*/library` },
      new AbortController().signal,
    );
    assert.strictEqual(wildcardCmd.behavior, "deny");
    assert.strictEqual(fullAccessPrompts.length, 2);

    // Wildcard inside protected ancestor `scopeDir` is hard-denied with zero prompt.
    const protectedWildcardCmd = await evaluateClaudeToolPermission(
      fullAccessBashInput,
      "Bash",
      { command: `rm -rf "${scopeDir}/libr*"` },
      new AbortController().signal,
    );
    assert.strictEqual(protectedWildcardCmd.behavior, "deny");
    assert.strictEqual(fullAccessPrompts.length, 2);

    // `Read` inside protectedRoots is hard-denied even in `full_access`, while `readOnlyRoots` is readable.
    const protectedRead = await evaluateClaudeToolPermission(
      fullAccessBashInput,
      "Read",
      { file_path: path.join(protectedRoot, "secret.md") },
      new AbortController().signal,
    );
    assert.strictEqual(protectedRead.behavior, "deny");
    const readOnlyRead = await evaluateClaudeToolPermission(
      fullAccessBashInput,
      "Read",
      { file_path: path.join(readOnlyRepo, "README.md") },
      new AbortController().signal,
    );
    assert.strictEqual(readOnlyRead.behavior, "allow");
    const readOnlyWrite = await evaluateClaudeToolPermission(
      fullAccessBashInput,
      "Write",
      { file_path: path.join(readOnlyRepo, "README.md"), content: "no" },
      new AbortController().signal,
    );
    assert.strictEqual(readOnlyWrite.behavior, "deny");

    // Traversal `Glob` patterns and recursive searches enclosing protectedRoots must prompt in `full_access`
    // (never silently fall through to `full_access` auto-allow).
    const fullAccessGlobTraversal = await evaluateClaudeToolPermission(
      fullAccessBashInput,
      "Glob",
      { pattern: "../../library/**" },
      new AbortController().signal,
    );
    assert.strictEqual(fullAccessGlobTraversal.behavior, "deny");
    assert.strictEqual(fullAccessPrompts.length, 3);

    const fullAccessGrepAncestor = await evaluateClaudeToolPermission(
      fullAccessBashInput,
      "Grep",
      { path: path.dirname(scopeDir), pattern: "secret" },
      new AbortController().signal,
    );
    assert.strictEqual(fullAccessGrepAncestor.behavior, "deny");
    assert.strictEqual(fullAccessPrompts.length, 4);

    // `allow_edits` keeps Seatbelt enabled with allowLocalBinding and allowUnsandboxedCommands.
    const sbAllowEdits = buildClaudeSandboxSettings("allow_edits", workDir, [
      scopeDir,
      protectedRoot,
    ]);
    assert.isTrue(sbAllowEdits?.enabled);
    assert.isTrue(sbAllowEdits?.allowUnsandboxedCommands);
    assert.isTrue(sbAllowEdits?.network?.allowLocalBinding);

    // In `supervised` / `allow_edits`, `dangerouslyDisableSandbox: true` prompts for normal commands
    // with an explicit unsandboxed summary and approves strictly that one command (never widening mode),
    // while still hard-denying protectedRoots, readOnlyRoots, and uninspectable commands.
    for (const tier of ["supervised", "allow_edits"] as const) {
      const escalationSummaries: Array<string> = [];
      const tierInput = makeBaseInput({
        workDir,
        protectedRoots: [scopeDir, protectedRoot],
        readOnlyRoots: [readOnlyRepo],
        target: {
          providerInstanceId: "claude-code:default",
          provider: "claude-code",
          model: "claude-sonnet-4-6",
          options: { permissionMode: tier, reasoningEffort: "medium" },
        },
        onApproval: async (req) => {
          escalationSummaries.push(req.plainSummary);
          return { decision: "approved", decisionNote: null };
        },
      });

      const gitClone = await evaluateClaudeToolPermission(
        tierInput,
        "Bash",
        { command: "git clone https://github.com/org/repo.git", dangerouslyDisableSandbox: true },
        new AbortController().signal,
      );
      assert.strictEqual(gitClone.behavior, "allow");
      if (gitClone.behavior === "allow") {
        assert.isUndefined(gitClone.updatedPermissions);
      }
      assert.strictEqual(escalationSummaries.length, 1);
      assert.include(
        escalationSummaries[0] ?? "",
        "outside the sandbox (with your user permissions)",
      );

      const deniedProtected = await evaluateClaudeToolPermission(
        tierInput,
        "Bash",
        {
          command: `cat "${path.join(protectedRoot, "secret.md")}"`,
          dangerouslyDisableSandbox: true,
        },
        new AbortController().signal,
      );
      assert.strictEqual(deniedProtected.behavior, "deny");

      const deniedReadOnly = await evaluateClaudeToolPermission(
        tierInput,
        "Bash",
        { command: `touch "${path.join(readOnlyRepo, "x.txt")}"`, dangerouslyDisableSandbox: true },
        new AbortController().signal,
      );
      assert.strictEqual(deniedReadOnly.behavior, "deny");

      const deniedEmpty = await evaluateClaudeToolPermission(
        tierInput,
        "Bash",
        { command: "", dangerouslyDisableSandbox: true },
        new AbortController().signal,
      );
      assert.strictEqual(deniedEmpty.behavior, "deny");

      const deniedEvasion = await evaluateClaudeToolPermission(
        tierInput,
        "Bash",
        { command: `rm -rf ${path.dirname(scopeDir)}/*/library`, dangerouslyDisableSandbox: true },
        new AbortController().signal,
      );
      assert.strictEqual(deniedEvasion.behavior, "deny");
      // None of the four hard-denied calls prompted the user.
      assert.strictEqual(escalationSummaries.length, 1);

      // Attached-codebase thread: sandboxed Bash reading a staged attachment in `inputsDir`
      // prompts for user approval (Seatbelt enforces read-only) while `dangerouslyDisableSandbox: true`
      // and writes to `inputsDir` remain hard-denied.
      const attachedRepo = makeTempDir("zeke-claude-attached-");
      const attachedPrompts: Array<string> = [];
      const attachedInput = makeBaseInput({
        workDir: attachedRepo,
        inputsDir: workDir,
        protectedRoots: [scopeDir, protectedRoot],
        target: {
          providerInstanceId: "claude-code:default",
          provider: "claude-code",
          model: "claude-sonnet-4-6",
          options: { permissionMode: tier, reasoningEffort: "medium" },
        },
        onApproval: async (req) => {
          attachedPrompts.push(req.plainSummary);
          return { decision: "approved", decisionNote: null };
        },
      });
      const readStaged = await evaluateClaudeToolPermission(
        attachedInput,
        "Bash",
        { command: `pdftotext "${path.join(workDir, "brief.pdf")}" -` },
        new AbortController().signal,
      );
      assert.strictEqual(readStaged.behavior, "allow");
      assert.strictEqual(attachedPrompts.length, 1);

      const unsandboxedStaged = await evaluateClaudeToolPermission(
        attachedInput,
        "Bash",
        {
          command: `pdftotext "${path.join(workDir, "brief.pdf")}" -`,
          dangerouslyDisableSandbox: true,
        },
        new AbortController().signal,
      );
      assert.strictEqual(unsandboxedStaged.behavior, "deny");
      assert.strictEqual(attachedPrompts.length, 1);
    }

    // 2. Multi-key path confusion: NotebookEdit decoy `file_path` + protected `notebook_path`
    //    must be denied even in `full_access` mode.
    const fullAccessInput = makeBaseInput({
      workDir,
      protectedRoots: [protectedRoot],
      target: {
        providerInstanceId: "claude-code:default",
        provider: "claude-code",
        model: "claude-sonnet-4-6",
        options: { permissionMode: "full_access", reasoningEffort: "medium" },
      },
    });
    const notebookBypass = await evaluateClaudeToolPermission(
      fullAccessInput,
      "NotebookEdit",
      {
        file_path: path.join(workDir, "decoy.txt"),
        notebook_path: path.join(protectedRoot, "secret.ipynb"),
      },
      new AbortController().signal,
    );
    assert.strictEqual(notebookBypass.behavior, "deny");

    // Conflicting path keys on Write must also be denied.
    const conflictingWrite = await evaluateClaudeToolPermission(
      fullAccessInput,
      "Write",
      {
        file_path: path.join(workDir, "a.txt"),
        notebook_path: path.join(workDir, "b.txt"),
      },
      new AbortController().signal,
    );
    assert.strictEqual(conflictingWrite.behavior, "deny");

    // 3. Glob decoy `file_path` + outside `path`, and Glob traversal/absolute `pattern` must prompt.
    const promptedTools: Array<string> = [];
    const supervisedInput = makeBaseInput({
      workDir,
      onApproval: async (req) => {
        const rawToolName = req.technicalDetails?.toolName;
        promptedTools.push(typeof rawToolName === "string" ? rawToolName : "");
        return { decision: "denied", decisionNote: null };
      },
    });
    const globDecoy = await evaluateClaudeToolPermission(
      supervisedInput,
      "Glob",
      { file_path: path.join(workDir, "decoy"), path: "/etc" },
      new AbortController().signal,
    );
    const unsafeGlobPatterns = [
      "../../../../etc/*",
      "/etc/*",
      "{/etc/*,*.md}",
      "sub/{..,a}/secret",
      "{~/.ssh/*,*.md}",
      "{a,}/etc/*",
      ".{.,}/etc/*",
      "{,}../etc/*",
      "..{,a}/etc/*",
      "{,a}~/.ssh/*",
      "[.][.]/etc/*",
      "src/\0../etc/*",
      "{a,b\\},/etc/*,c\\{}",
      "{a,b\\},../etc/*,c\\{}",
      "{[}],/etc/*,[{]}",
      "{-..0}etc/*",
      "{-..0}{-..0}/etc/*",
      "{{-..0},a}etc/*",
      '{"}",/etc/*,"{"}',
      '{a,""}/etc/*',
      '{a,"../etc/*"}',
      "{a,\u00A0}/etc/*",
      "{-.\u00A0.0}etc/*",
      "{-.\uFEFF.0}etc/*",
      "{(}),/etc/*,({)}",
    ];
    for (const pattern of unsafeGlobPatterns) {
      const res = await evaluateClaudeToolPermission(
        supervisedInput,
        "Glob",
        { pattern },
        new AbortController().signal,
      );
      assert.strictEqual(res.behavior, "deny", `Expected prompt/deny for unsafe Glob: ${pattern}`);
    }
    assert.strictEqual(globDecoy.behavior, "deny");
    assert.strictEqual(promptedTools.length, 1 + unsafeGlobPatterns.length);

    // Legitimate workspace brace pattern must remain auto-allowed in supervised mode.
    const benignGlob = await evaluateClaudeToolPermission(
      supervisedInput,
      "Glob",
      { pattern: "src/**/*.{ts,tsx}" },
      new AbortController().signal,
    );
    assert.strictEqual(benignGlob.behavior, "allow");
    assert.strictEqual(promptedTools.length, 1 + unsafeGlobPatterns.length);

    // 4. Synchronously aborting + rejecting `requestApproval` must not trigger UnhandledPromiseRejection
    //    or emit `ApprovalSettled`.
    const settledOnReject: Array<string> = [];
    const unhandled: Array<unknown> = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const failAc = new AbortController();
      const rejectInput = makeBaseInput({
        workDir,
        abortSignal: failAc.signal,
        onApproval: () => {
          failAc.abort("runner_queue_overflow");
          return Promise.reject(new Error("runner_queue_overflow"));
        },
        onApprovalSettled: (id) => settledOnReject.push(id),
      });
      const res = await evaluateClaudeToolPermission(
        rejectInput,
        "Bash",
        { command: "echo test" },
        failAc.signal,
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(res.behavior, "deny");
      assert.deepStrictEqual(settledOnReject, []);
      assert.deepStrictEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("createTrackedSdkProcessProxy preserves fast-exit stdout, handles pre-spawn abort, and reaps mid-run abort", async () => {
    const workDir = makeTempDir("zeke-claude-proxy-");

    // 1. Pre-aborted signal emits consistent `(null, "SIGTERM")` without spawning.
    const preAborted = new AbortController();
    preAborted.abort("cancelled");
    const abortedProxy = createTrackedSdkProcessProxy(
      makeBaseInput({ workDir }),
      {
        command: process.execPath,
        args: ["-e", "process.stdout.write('never')"],
        cwd: workDir,
        env: {},
        signal: preAborted.signal,
      },
      null,
    );
    const abortedExit = await new Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>((resolve) => {
      abortedProxy.once("exit", (code, signal) => resolve({ code, signal }));
    });
    assert.isTrue(abortedProxy.killed);
    assert.isNull(abortedProxy.exitCode);
    assert.strictEqual(abortedProxy.signalCode, "SIGTERM");
    assert.deepStrictEqual(abortedExit, { code: null, signal: "SIGTERM" });

    // 2. Fast-exit process whose child exits DURING `registerAndAwaitAck` still delivers
    //    all stdout bytes before `exit` fires on the proxy.
    const delayedHost = makeProcessHost({
      registerAndAwaitAck: async () => {
        await new Promise((r) => setTimeout(r, 120));
      },
      notifyExited: () => {},
    });
    const fastProxy = createTrackedSdkProcessProxy(
      makeBaseInput({ workDir, processHost: delayedHost }),
      {
        command: process.execPath,
        args: ["-e", "process.stdout.write('fast-frame\\n', () => process.exit(0));"],
        cwd: workDir,
        env: { CLAUDE_CODE_ENTRYPOINT: "sdk-ts" },
        signal: new AbortController().signal,
      },
      null,
    );
    let capturedStdout = "";
    fastProxy.stdout.on("data", (chunk: Buffer | string) => {
      capturedStdout += chunk.toString();
    });
    const fastExit = await new Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>((resolve) => {
      fastProxy.once("exit", (code, signal) => resolve({ code, signal }));
    });
    if (!fastProxy.stdout.readableEnded) {
      await new Promise<void>((resolve) => fastProxy.stdout.once("end", resolve));
    }
    assert.strictEqual(capturedStdout, "fast-frame\n");
    assert.deepStrictEqual(fastExit, { code: 0, signal: null });

    // 3. Mid-run abort reaps the spawned detached PGID cleanly.
    let trackedPgid = 0;
    const pgidReady = deferred();
    const abortHost = makeProcessHost({
      registerAndAwaitAck: async (info) => {
        trackedPgid = info.pgid;
        pgidReady.resolve();
      },
      notifyExited: () => {},
    });
    const runAc = new AbortController();
    const longProxy = createTrackedSdkProcessProxy(
      makeBaseInput({ workDir, processHost: abortHost, abortSignal: runAc.signal }),
      {
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
        cwd: workDir,
        env: {},
        signal: runAc.signal,
      },
      null,
    );
    const longExited = deferred();
    longProxy.once("exit", () => longExited.resolve());
    await pgidReady.promise;
    assert.isTrue(trackedPgid > 1);
    runAc.abort("user_cancel");
    await longExited.promise;
    const deadline = Date.now() + 2_500;
    while (Date.now() < deadline && isProcessGroupAlive(trackedPgid)) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.isFalse(isProcessGroupAlive(trackedPgid));
  });

  it("emits schema-valid RunnerToMainEnvelope frames through RunnerRuntime", async () => {
    const workDir = makeTempDir("zeke-claude-runtime-");
    const decodeRunner = Schema.decodeUnknownSync(RunnerToMainEnvelope);
    const outgoing: Array<RunnerToMainEnvelope> = [];
    const handlers = new Set<(msg: unknown) => void>();
    const doneDeferred = deferred();

    const port: RunnerPort = {
      send: (raw) => {
        const decoded = decodeRunner(raw);
        outgoing.push(decoded);
        if (decoded.payload["_tag"] === "RunTerminal") {
          doneDeferred.resolve();
        }
      },
      onMessage: (handler) => {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
      onClose: () => () => {},
    };
    const sendMain = (msg: unknown) => {
      for (const h of handlers) h(msg);
    };

    const adapter = makeClaudeCodeAdapter({
      discoveryDeps: readyClaudeDeps(),
      queryRunner: () =>
        (async function* () {
          yield { type: "system", subtype: "init", session_id: "sess-wire-1" };
          yield {
            type: "assistant",
            message: {
              content: [
                { type: "tool_use", id: "tu-read", name: "Read", input: { file_path: "a.txt" } },
              ],
            },
          };
          yield {
            type: "user",
            message: {
              content: [{ type: "tool_result", tool_use_id: "tu-read", is_error: false }],
            },
          };
          yield {
            type: "stream_event",
            session_id: "sess-wire-1",
            event: { type: "content_block_delta", delta: { type: "text_delta", text: "Wire OK" } },
          };
          yield { type: "result", subtype: "success", session_id: "sess-wire-1" };
        })(),
    });

    const runtime = startRunnerRuntime({
      port,
      registry: makeHarnessRegistry([adapter]),
      sessions: makeProviderSessions(),
    });

    sendMain({
      protocolVersion: 1,
      epoch: 1,
      seq: 1,
      payload: {
        _tag: "Initialize",
        limits: {
          maxInFlightBytesPerRun: 1024 * 1024,
          maxInFlightBytesGlobal: 8 * 1024 * 1024,
          controlReserveBytes: 256 * 1024,
        },
      },
    });

    sendMain({
      protocolVersion: 1,
      epoch: 1,
      seq: 2,
      payload: { _tag: "ProbeCapabilities", probeId: "probe-1" },
    });

    sendMain({
      protocolVersion: 1,
      epoch: 1,
      seq: 3,
      payload: {
        _tag: "StartRun",
        runId: "run-wire-1",
        chatId: "chat-wire-1",
        prompt: "Read a.txt",
        fallbackPrompt: null,
        workDir,
        protectedRoots: [],
        inputsDir: null,
        attachments: [],
        target: {
          providerInstanceId: "claude-code:default",
          provider: "claude-code",
          model: "claude-sonnet-4-6",
          options: { permissionMode: "supervised" },
        },
        providerSessionId: null,
        nativeSessionRef: null,
        resumeGeneration: 0,
      },
    });

    await doneDeferred.promise;
    await runtime.stop();

    const tags = outgoing.map((e) => e.payload["_tag"]);
    assert.include(tags, "CapabilitiesReport");
    assert.include(tags, "ProviderSessionBound");
    assert.include(tags, "ActivityEvent");
    assert.include(tags, "TextDelta");
    assert.include(tags, "RunTerminal");
  });
});
