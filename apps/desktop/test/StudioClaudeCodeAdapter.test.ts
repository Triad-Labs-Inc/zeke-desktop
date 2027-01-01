import type { PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import {
  type RunnerProviderCapability,
  RunnerToMainEnvelope,
  type RunTarget,
  StudioActivityItem,
  type StudioPermissionMode,
  type StudioPlan,
} from "@zeke/shared";
import { Schema } from "effect";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, assert, describe, it } from "vitest";
import {
  buildClaudeChildEnv,
  createTrackedSdkProcessProxy,
  evaluateClaudeToolPermission,
  type ClaudeAskContext,
  folderHooks,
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

const targetIn = (permissionMode: StudioPermissionMode): RunTarget => ({
  providerInstanceId: "claude-code:default",
  provider: "claude-code",
  model: "claude-sonnet-4-6",
  options: { permissionMode },
});

const makeBaseInput = (overrides: {
  readonly workDir: string;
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

/** What a run gives the SDK. */
const optionsOf = async (
  overrides: Partial<AdapterRunInput>,
): Promise<Parameters<ClaudeQueryRunner>[0]["options"]> => {
  let given: Parameters<ClaudeQueryRunner>[0]["options"] = {};
  const adapter = makeClaudeCodeAdapter({
    discoveryDeps: {
      ...readyClaudeDeps(),
      execProbe: async (_binary, args) => ({
        exitCode: 0,
        stdout: args[0] === "--version" ? "2.1.358 (Claude Code)" : '{"loggedIn":true}',
        stderr: "",
        timedOut: false,
      }),
    },
    queryRunner: ({ options }) => {
      given = options;
      return (async function* () {
        yield { type: "result", subtype: "success" };
      })();
    },
  });
  const run = await adapter.startRun({
    ...makeBaseInput({ workDir: makeTempDir("zeke-claude-options-") }),
    ...overrides,
  });
  await run.done;
  return given;
};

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

  it("streams text, mediates approvals (allow once & deny), and allows inputs/ reads", async () => {
    const scopeDir = makeTempDir("zeke-claude-scope-");
    const workDir = path.join(scopeDir, "chats", "chat-1", "work");
    const inputsDir = path.join(scopeDir, "imports");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(inputsDir, { recursive: true });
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
          // 2. Write new file in supervised mode -> prompts, approves once.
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
    // Only Write (new file in supervised) and WebFetch should prompt; Read(inputs) auto-allowed.
    assert.strictEqual(approvals.length, 2);
    assert.strictEqual(approvals[0]?.kind, "file_write");
    assert.strictEqual(approvals[1]?.kind, "network");

    assert.deepStrictEqual(permissionResults[0], {
      behavior: "allow",
      updatedInput: { file_path: path.join(inputsDir, "brief.txt") },
    });
    assert.deepStrictEqual(permissionResults[1], {
      behavior: "allow",
      updatedInput: { file_path: "./sub/../draft.md", content: "hi" },
    });
    assert.deepStrictEqual(permissionResults[2], {
      behavior: "deny",
      message: "Stay offline please.",
    });
  });

  it.each([
    ["supervised", "default"],
    ["allow_edits", "acceptEdits"],
    ["auto", "auto"],
    ["full_access", "bypassPermissions"],
  ] as const)("runs %s in Claude Code's own %s mode, unsandboxed", async (mode, claudeMode) => {
    const options = await optionsOf({ target: targetIn(mode) });
    assert.strictEqual(options.permissionMode, claudeMode);
    assert.strictEqual(
      options.allowDangerouslySkipPermissions,
      mode === "full_access" ? true : undefined,
    );
    assert.isUndefined(options.sandbox);
    assert.isUndefined(options.hooks);
    assert.isDefined(options.canUseTool);
  });

  it("edits a repository the thread cloned as freely as its own folder, but not Git's", async () => {
    const cloned = makeTempDir("zeke-claude-cloned-");
    const options = await optionsOf({ extraWritableRoots: [cloned, "/repo/.git"] });
    assert.deepStrictEqual(options.settings, { permissions: { additionalDirectories: [cloned] } });
    // This one would load the repository's own skills, commands and agents too.
    assert.strictEqual(options.additionalDirectories, undefined);
  });

  it("loads the person's Claude settings, except where a run may do less than its mode", async () => {
    const own = await optionsOf({});
    assert.deepStrictEqual(own.settingSources, ["user", "project", "local"]);
    assert.isFalse(own.strictMcpConfig);
    const held = await optionsOf({ withoutOwnSetup: true });
    assert.deepStrictEqual(held.settingSources, []);
    assert.isTrue(held.strictMcpConfig);
  });

  it("refuses edits in a read-only folder that holds the working one, in every mode", async () => {
    const mainCheckout = makeTempDir("zeke-claude-main-");
    const workDir = path.join(mainCheckout, "worktrees", "one");
    mkdirSync(workDir, { recursive: true });
    symlinkSync(mainCheckout, path.join(workDir, "way-out"));
    const hook = folderHooks({ workDir, readOnlyRoots: [mainCheckout] })?.PreToolUse?.[0];
    assert.isDefined(hook);
    const decisionFor = async (
      toolName: string,
      toolInput: Record<string, unknown>,
      cwd = workDir,
    ) => {
      const answer = await hook.hooks[0]!(
        {
          hook_event_name: "PreToolUse",
          tool_name: toolName,
          tool_input: toolInput,
          tool_use_id: "tu-1",
          session_id: "s",
          transcript_path: "",
          cwd,
        },
        "tu-1",
        { signal: new AbortController().signal },
      );
      return JSON.stringify(answer).includes('"deny"') ? "deny" : "pass";
    };
    for (const name of ["Write", "Edit", "NotebookEdit"]) {
      assert.match(name, new RegExp(`^(?:${hook.matcher})$`, "u"));
    }
    const inMain = path.join(mainCheckout, "a.ts");
    assert.strictEqual(await decisionFor("Write", { file_path: inMain }), "deny");
    assert.strictEqual(await decisionFor("Edit", { file_path: "../../a.ts" }), "deny");
    assert.strictEqual(await decisionFor("Edit", { file_path: "a.ts" }, mainCheckout), "deny");
    assert.strictEqual(await decisionFor("NotebookEdit", { notebook_path: inMain }), "deny");
    assert.strictEqual(
      await decisionFor("Write", { file_path: path.join(workDir, "way-out", "a.ts") }),
      "deny",
    );
    assert.strictEqual(
      await decisionFor("Write", { file_path: path.join(workDir, "a.ts") }),
      "pass",
    );
  });

  it("asks the person in Full access when Claude Code's settings turn that mode off", async () => {
    const asked: Array<string> = [];
    const notes: Array<string> = [];
    for (const permissionMode of ["bypassPermissions", "default"]) {
      const adapter = makeClaudeCodeAdapter({
        discoveryDeps: readyClaudeDeps(),
        queryRunner: ({ options }) =>
          (async function* () {
            yield { type: "system", subtype: "init", session_id: "s", permissionMode };
            const call = {
              signal: new AbortController().signal,
              toolUseID: "tu",
              requestId: "r",
              decisionReasonType: "safetyCheck",
            };
            await options.canUseTool?.("Bash", { command: `echo ${permissionMode}` }, call);
            yield { type: "result", subtype: "success" };
          })(),
      });
      const run = await adapter.startRun(
        makeBaseInput({
          workDir: makeTempDir("zeke-claude-off-"),
          target: targetIn("full_access"),
          onApproval: async (request) => {
            asked.push(request.plainSummary);
            return { decision: "denied", decisionNote: null };
          },
          onActivity: (item) => {
            if (item.kind === "note") notes.push(item.title);
          },
        }),
      );
      await run.done;
    }
    assert.deepStrictEqual(asked, ["Claude wants to run: echo default"]);
    assert.deepStrictEqual(notes, ["Claude Code asks more than this mode does"]);
  });

  it("asks about a read outside the thread's folders, and about its own settings' ask rules", async () => {
    const workDir = makeTempDir("zeke-claude-reads-");
    const linked = makeTempDir("zeke-claude-linked-");
    let asked = 0;
    const input = makeBaseInput({
      workDir,
      readOnlyRoots: [linked],
      onApproval: async () => {
        asked += 1;
        return { decision: "denied", decisionNote: null };
      },
    });
    const { signal } = new AbortController();
    const asks = async (
      toolName: string,
      args: Record<string, unknown>,
      context: ClaudeAskContext = { isBypassing: false },
    ) => {
      const before = asked;
      await evaluateClaudeToolPermission(input, toolName, args, signal, context);
      return asked > before;
    };
    assert.isFalse(await asks("Read", { file_path: path.join(linked, "README.md") }));
    assert.isTrue(await asks("Read", { file_path: "/etc/hosts" }));
    assert.isFalse(await asks("Glob", { pattern: "src/**/*.{ts,tsx}" }));
    for (const pattern of ["../../etc/*", "/etc/*", "{~/.ssh/*,*.md}"]) {
      assert.isTrue(await asks("Glob", { pattern }), pattern);
    }
    assert.isTrue(
      await asks(
        "Read",
        { file_path: path.join(linked, "README.md") },
        { isBypassing: false, decisionReasonType: "rule" },
      ),
    );
    // As Claude Code 2.1.358 sent them in Full access.
    for (const [why, isAsked] of [
      [{ decisionReasonType: "rule" }, true],
      [{ decisionReasonType: "hook", decisionReason: "check with me" }, true],
      [{ isAskRule: true }, true],
      [{}, true],
      [{ decisionReasonType: "safetyCheck", decisionReason: "Sensitive file" }, false],
    ] as const) {
      const context = { isBypassing: true, ...why };
      assert.strictEqual(await asks("Bash", { command: "date" }, context), isAsked);
    }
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
        calls.push({ prompt: typeof prompt === "string" ? prompt : "", resume: options.resume });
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

  it("avoids an unhandled rejection when an approval can't be delivered", async () => {
    const workDir = makeTempDir("zeke-claude-sec-");
    // Synchronously aborting + rejecting `requestApproval` must not trigger UnhandledPromiseRejection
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
        { isBypassing: false },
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
        if (decoded.payload["_tag"] === "connection_catalog_request") {
          const { requestId, runId } = decoded.payload;
          const catalog = { tools: [], notice: null };
          const payload = { _tag: "connection_catalog_response", requestId, runId, catalog };
          sendMain({ protocolVersion: 1, epoch: 1, seq: 4, payload });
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

  it("marks Bash sandbox overrides explicitly and honors safetyCheck/classifier read prompts", async () => {
    const workDir = makeTempDir("zeke-claude-override-");
    const inputsDir = makeTempDir("zeke-claude-inputs-");
    const prompted: Array<AdapterApprovalRequest> = [];
    const input = makeBaseInput({
      workDir,
      inputsDir,
      target: {
        providerInstanceId: "claude-code:default",
        provider: "claude-code",
        model: "claude-sonnet-4-6",
        options: { permissionMode: "allow_edits" },
      },
      onApproval: async (req) => {
        prompted.push(req);
        return { decision: "denied", decisionNote: null };
      },
    });
    const signal = new AbortController().signal;

    // 1. Bash with dangerouslyDisableSandbox: true must warn explicitly that it runs outside the sandbox,
    //    and commands longer than 140 chars must show an ellipsis so a truncated tail is never hidden.
    const longCommand = `git push origin HEAD && echo ${"x".repeat(140)} && rm -rf /tmp/tail`;
    const sandboxOverride = await evaluateClaudeToolPermission(
      input,
      "Bash",
      { command: longCommand, dangerouslyDisableSandbox: true },
      signal,
      {
        isBypassing: false,
        decisionReasonType: "other",
        decisionReason: "\u001b[33mRequested sandbox bypass\u001b[0m",
      },
    );
    assert.strictEqual(sandboxOverride.behavior, "deny");
    assert.strictEqual(prompted.length, 1);
    assert.strictEqual(prompted[0]?.title, "Run terminal command outside sandbox");
    assert.include(prompted[0]?.plainSummary ?? "", "outside the sandbox");
    assert.include(prompted[0]?.plainSummary ?? "", "git push origin HEAD");
    assert.include(prompted[0]?.plainSummary ?? "", "…");
    assert.include(prompted[0]?.plainSummary ?? "", "Requested sandbox bypass");
    assert.notInclude(prompted[0]?.plainSummary ?? "", "\u001b");

    // 2. A Read flagged by Claude's own safetyCheck or Auto classifier must reach the person
    //    even inside inputsDir / readable paths, in both normal and bypassPermissions modes.
    for (const isBypassing of [false, true] as const) {
      for (const decisionReasonType of ["safetyCheck", "classifier"] as const) {
        const readRes = await evaluateClaudeToolPermission(
          input,
          "Read",
          { file_path: path.join(inputsDir, ".env") },
          signal,
          {
            isBypassing,
            decisionReasonType,
            decisionReason: "Sensitive file check",
          },
        );
        assert.strictEqual(
          readRes.behavior,
          "deny",
          `${String(isBypassing)} ${decisionReasonType}`,
        );
      }
    }
    assert.strictEqual(prompted.length, 5);
  });
});
