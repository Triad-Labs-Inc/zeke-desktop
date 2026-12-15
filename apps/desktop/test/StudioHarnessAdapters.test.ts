import type { Options as ClaudeSdkOptions } from "@anthropic-ai/claude-agent-sdk";
import { assert, describe, it } from "@effect/vitest";
import {
  type MainToRunnerEnvelope,
  type RunnerToMainEnvelope,
  RunnerToMainEnvelope as RunnerToMainEnvelopeSchema,
  type StudioActivityItem,
  type StudioPlan,
  type StudioProvider,
} from "@zeke/shared";
import { Schema } from "effect";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach } from "vitest";
import { isRecord } from "../src/runner/adapters/adapterUtils.ts";
import { makeAntigravityAdapter } from "../src/runner/adapters/antigravityAdapter.ts";
import { makeClaudeCodeAdapter } from "../src/runner/adapters/claudeCodeAdapter.ts";
import type { CliDiscoveryDeps } from "../src/runner/adapters/cliDiscovery.ts";
import { makeCodexAdapter, mapCodexPermissionPolicy } from "../src/runner/adapters/codexAdapter.ts";
import { makeCredentialLock } from "../src/runner/adapters/credentialLock.ts";
import {
  type AdapterApprovalRequest,
  type AdapterRunEmitter,
  type AdapterRunInput,
  makeHarnessRegistry,
  makeProviderSessions,
} from "../src/runner/HarnessAdapter.ts";
import { makeProcessHost } from "../src/runner/ProcessHost.ts";
import { type RunnerPort, startRunnerRuntime } from "../src/runner/RunnerRuntime.ts";

const tempFolders: Array<string> = [];

const makeTempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "zeke-studio-adapters-"));
  tempFolders.push(dir);
  return dir;
};

afterEach(() => {
  while (tempFolders.length > 0) {
    rmSync(tempFolders.pop()!, { recursive: true, force: true });
  }
});

const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const readyDiscoveryDeps = (provider: StudioProvider, binaryPath?: string): CliDiscoveryDeps => {
  if (provider === "claude-code") {
    return {
      resolvedPath: () => "/Users/test/.local/bin",
      findBinary: () => binaryPath ?? "/Users/test/.local/bin/claude",
      execProbe: async (_bin, args) =>
        args[0] === "--version"
          ? { exitCode: 0, stdout: "2.1.346 (Claude Code)", stderr: "", timedOut: false }
          : {
              exitCode: 0,
              stdout: JSON.stringify({ loggedIn: true }),
              stderr: "",
              timedOut: false,
            },
    };
  }
  if (provider === "codex") {
    return {
      resolvedPath: () => "/opt/homebrew/bin",
      findBinary: () => binaryPath ?? "/opt/homebrew/bin/codex",
      execProbe: async (_bin, args) =>
        args[0] === "--version"
          ? { exitCode: 0, stdout: "codex-cli 0.177.4", stderr: "", timedOut: false }
          : { exitCode: 0, stdout: "Logged in using ChatGPT", stderr: "", timedOut: false },
    };
  }
  return {
    resolvedPath: () => "/usr/local/bin",
    findBinary: () => binaryPath ?? "/usr/local/bin/agy",
    execProbe: async (_bin, args) =>
      args[0] === "--version"
        ? { exitCode: 0, stdout: "agy 1.5.1", stderr: "", timedOut: false }
        : { exitCode: 0, stdout: "Authenticated", stderr: "", timedOut: false },
  };
};

interface CapturedRunEvents {
  started: boolean;
  text: string;
  activities: Array<StudioActivityItem>;
  plans: Array<StudioPlan>;
  approvals: Array<AdapterApprovalRequest>;
  settledApprovals: Array<string>;
  boundSessions: Array<{
    readonly nativeSessionRef: string;
    readonly credentialGeneration: number;
  }>;
  terminal:
    | { readonly status: string; readonly errorCode?: string; readonly errorMessage?: string }
    | undefined;
}

const makeTestInput = (options: {
  readonly provider: StudioProvider;
  readonly workDir: string;
  readonly inputsDir?: string | null;
  readonly permissionMode?: "supervised" | "allow_edits" | "full_access";
  readonly providerSessionId?: string | null;
  readonly nativeSessionRef?: string | null;
  readonly onApproval?: (req: AdapterApprovalRequest) => "approved" | "denied";
}) => {
  const captured: CapturedRunEvents = {
    started: false,
    text: "",
    activities: [],
    plans: [],
    approvals: [],
    settledApprovals: [],
    boundSessions: [],
    terminal: undefined,
  };
  const abortController = new AbortController();
  const processHost = makeProcessHost({
    registerAndAwaitAck: async () => {},
    notifyExited: () => {},
  });

  const emitter: AdapterRunEmitter = {
    emitStarted: () => {
      captured.started = true;
    },
    emitTextDelta: (delta) => {
      captured.text += delta;
    },
    emitActivity: (item) => {
      captured.activities.push(item);
    },
    emitPlan: (plan) => {
      captured.plans.push(plan);
    },
    requestApproval: async (req) => {
      captured.approvals.push(req);
      const decision = options.onApproval ? options.onApproval(req) : "approved";
      return { decision, decisionNote: decision === "denied" ? "Declined in test" : null };
    },
    emitApprovalSettled: (approvalId) => {
      captured.settledApprovals.push(approvalId);
    },
    emitProviderSessionBound: (info) => {
      captured.boundSessions.push({
        nativeSessionRef: info.nativeSessionRef,
        credentialGeneration: info.credentialGeneration,
      });
    },
    emitTerminal: (info) => {
      if (captured.terminal === undefined) {
        captured.terminal = {
          status: info.status,
          ...(info.errorCode !== undefined && info.errorCode !== null
            ? { errorCode: info.errorCode }
            : {}),
          ...(info.errorMessage !== undefined && info.errorMessage !== null
            ? { errorMessage: info.errorMessage }
            : {}),
        };
      }
    },
  };

  const input: AdapterRunInput = {
    runId: `run-${options.provider}`,
    chatId: "chat-test",
    prompt: "Analyze the quarterly numbers",
    workDir: options.workDir,
    inputsDir: options.inputsDir ?? null,
    attachments: [],
    target: {
      providerInstanceId: `${options.provider}:default`,
      provider: options.provider,
      model: "test-model",
      options: {
        permissionMode: options.permissionMode ?? "supervised",
        reasoningEffort: "medium",
      },
    },
    providerSessionId: options.providerSessionId ?? null,
    nativeSessionRef: options.nativeSessionRef ?? null,
    resumeGeneration: 0,
    processHost,
    emitter,
    abortSignal: abortController.signal,
  };

  return { input, captured, abortController };
};

const makeMockRpcPair = (
  handler: (msg: Record<string, unknown>, send: (payload: Record<string, unknown>) => void) => void,
) => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let buf = "";
  let terminated = false;

  const send = (payload: Record<string, unknown>) => {
    if (!stdout.destroyed) {
      stdout.write(`${JSON.stringify(payload)}\n`);
    }
  };

  stdin.on("data", (chunk: Buffer | string) => {
    buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line.length > 0) {
        const parsed: unknown = JSON.parse(line);
        if (isRecord(parsed)) {
          handler(parsed, send);
        }
      }
      nl = buf.indexOf("\n");
    }
  });

  return {
    stdin,
    stdout,
    send,
    isTerminated: () => terminated,
    terminate: async () => {
      terminated = true;
      stdin.end();
      stdout.end();
    },
  };
};

const yieldClaudeLoginError = async function* () {
  yield {
    type: "result",
    subtype: "success",
    is_error: true,
    result: "Not logged in · Please run /login",
    session_id: "claude-err-1",
  };
};

describe("Claude Code SDK Adapter (replay, containment & credential generation)", () => {
  it("streams text, allows inputs/ reads, prompts for WebFetch, rewrites canonical write path, and re-binds on resume", async () => {
    const chatDir = makeTempDir();
    const outsideDir = makeTempDir();
    const workDir = path.join(chatDir, "work");
    const inputsDir = path.join(chatDir, "inputs");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(inputsDir, { recursive: true });
    symlinkSync(outsideDir, path.join(workDir, "escape"));
    writeFileSync(path.join(workDir, "existing.md"), "original");
    writeFileSync(path.join(inputsDir, "q3.csv"), "a,b\n1,2\n");

    const credLock = makeCredentialLock();
    let capturedOptions: ClaudeSdkOptions | undefined;
    let rewrittenWritePath: unknown;
    const permissionResults: Array<{ readonly tool: string; readonly behavior: string }> = [];

    const adapter = makeClaudeCodeAdapter({
      discoveryDeps: readyDiscoveryDeps("claude-code"),
      credentialLock: credLock,
      queryRunner: ({ options }) => {
        capturedOptions = options;
        async function* generate() {
          if (options.canUseTool !== undefined) {
            const ac = new AbortController();
            const opts = { signal: ac.signal, toolUseID: "tu-1", requestId: "req-1" };
            // 1. Read inside inputs/ -> auto-allowed without prompting!
            const readInputRes = await options.canUseTool(
              "Read",
              { file_path: "../inputs/q3.csv" },
              opts,
            );
            permissionResults.push({
              tool: "Read:inputs",
              behavior: readInputRes?.behavior ?? "null",
            });
            // 2. New file inside work/ -> allowed with rewritten canonical path!
            const createRes = await options.canUseTool("Write", { file_path: "summary.md" }, opts);
            permissionResults.push({ tool: "Write:new", behavior: createRes?.behavior ?? "null" });
            if (createRes?.behavior === "allow" && isRecord(createRes.updatedInput)) {
              rewrittenWritePath = createRes.updatedInput.file_path;
            }
            // 3. Symlink escape outside work/ -> hard-denied WITHOUT prompting!
            const escapeRes = await options.canUseTool(
              "Write",
              { file_path: "escape/pwn.txt" },
              opts,
            );
            permissionResults.push({
              tool: "Write:escape",
              behavior: escapeRes?.behavior ?? "null",
            });
            // 4. WebFetch in supervised mode -> MUST prompt as network approval!
            const webRes = await options.canUseTool(
              "WebFetch",
              { url: "https://example.com" },
              opts,
            );
            permissionResults.push({ tool: "WebFetch:deny", behavior: webRes?.behavior ?? "null" });
            // 5. Bash command -> prompts user -> approved!
            const bashRes = await options.canUseTool("Bash", { command: "ls -la" }, opts);
            permissionResults.push({ tool: "Bash:allow", behavior: bashRes?.behavior ?? "null" });
            // 6. Overwrite existing file -> prompts user -> denied!
            const editRes = await options.canUseTool("Edit", { file_path: "existing.md" }, opts);
            permissionResults.push({ tool: "Edit:deny", behavior: editRes?.behavior ?? "null" });
          }

          yield {
            type: "stream_event",
            session_id: "claude-sess-42",
            event: {
              type: "content_block_delta",
              delta: { type: "text_delta", text: "Hello " },
            },
          };
          yield {
            type: "stream_event",
            session_id: "claude-sess-42",
            event: {
              type: "content_block_delta",
              delta: { type: "text_delta", text: "from Claude!" },
            },
          };
          yield {
            type: "assistant",
            session_id: "claude-sess-42",
            message: {
              content: [
                { type: "text", text: "Hello from Claude!" },
                {
                  type: "tool_use",
                  id: "tu-plan",
                  name: "TodoWrite",
                  input: {
                    todos: [
                      { id: "1", content: "Inspect CSV", status: "completed" },
                      { id: "2", content: "Write report", status: "in_progress" },
                    ],
                  },
                },
                {
                  type: "tool_use",
                  id: "tu-bash",
                  name: "Bash",
                  input: { command: "ls -la" },
                },
              ],
            },
          };
          yield { type: "result", subtype: "success", session_id: "claude-sess-42" };
        }
        return generate();
      },
    });

    // Retire once beforehand to prove credentialGeneration advances and flows into ProviderSessionBound.
    await adapter.retireSessions({ configDir: null, credentialGeneration: 3 });

    const { input, captured } = makeTestInput({
      provider: "claude-code",
      workDir,
      inputsDir,
      providerSessionId: "ps-existing",
      nativeSessionRef: "claude-prev-session",
      onApproval: (req) => (req.kind === "command" ? "approved" : "denied"),
    });

    await (
      await adapter.startRun(input)
    ).done;

    assert.strictEqual(
      capturedOptions?.pathToClaudeCodeExecutable,
      "/Users/test/.local/bin/claude",
    );
    assert.strictEqual(capturedOptions?.resume, "claude-prev-session");
    assert.strictEqual(rewrittenWritePath, path.join(realpathSync.native(workDir), "summary.md"));

    assert.deepStrictEqual(permissionResults, [
      { tool: "Read:inputs", behavior: "allow" },
      { tool: "Write:new", behavior: "allow" },
      { tool: "Write:escape", behavior: "deny" },
      { tool: "WebFetch:deny", behavior: "deny" },
      { tool: "Bash:allow", behavior: "allow" },
      { tool: "Edit:deny", behavior: "deny" },
    ]);
    // WebFetch + Bash + Edit reached user (Read:inputs & Write:new auto-allowed; Write:escape hard-denied).
    assert.lengthOf(captured.approvals, 3);
    assert.strictEqual(captured.approvals[0]?.kind, "network");
    assert.lengthOf(captured.settledApprovals, 3);
    assert.strictEqual(captured.text, "Hello from Claude!");
    assert.deepStrictEqual(captured.boundSessions, [
      { nativeSessionRef: "claude-sess-42", credentialGeneration: 3 },
    ]);
    assert.lengthOf(captured.plans, 1);
    assert.strictEqual(captured.terminal?.status, "completed");
  });

  it("blocks protected .zeke-versions even in full_access and cancels deterministically", async () => {
    const chatDir = makeTempDir();
    const workDir = path.join(chatDir, "work");
    mkdirSync(workDir, { recursive: true });
    let blockedBehavior: string | undefined;
    let interrupted = false;
    const streamReady = deferred();

    const adapter = makeClaudeCodeAdapter({
      discoveryDeps: readyDiscoveryDeps("claude-code"),
      queryRunner: ({ options }) => {
        const gen = (async function* () {
          if (options.canUseTool !== undefined) {
            const ac = new AbortController();
            const res = await options.canUseTool(
              "Write",
              { file_path: "../.zeke-versions/art-1/v1.md" },
              { signal: ac.signal, toolUseID: "tu-prot", requestId: "req-prot" },
            );
            blockedBehavior = res?.behavior;
          }
          yield {
            type: "stream_event",
            session_id: "claude-cancel-1",
            event: { type: "content_block_delta", delta: { type: "text_delta", text: "Starting" } },
          };
          streamReady.resolve();
          await new Promise<void>((resolve) => {
            options.abortController?.signal.addEventListener("abort", () => resolve(), {
              once: true,
            });
          });
        })();
        return Object.assign(gen, {
          interrupt: async () => {
            interrupted = true;
          },
        });
      },
    });

    const { input, captured } = makeTestInput({
      provider: "claude-code",
      workDir,
      permissionMode: "full_access",
    });

    const handle = await adapter.startRun(input);
    await streamReady.promise;
    await handle.cancel("user_stop");
    await handle.done;

    assert.strictEqual(blockedBehavior, "deny");
    assert.isTrue(interrupted);
    assert.strictEqual(captured.terminal?.status, "cancelled");
  });

  it("sanitizes SDK env and fails when Claude SDK emits result with is_error: true", async () => {
    const workDir = makeTempDir();
    let capturedEnv: Record<string, string | undefined> | undefined;

    const adapter = makeClaudeCodeAdapter({
      discoveryDeps: readyDiscoveryDeps("claude-code"),
      queryRunner: ({ options }) => {
        capturedEnv = options.env;
        return yieldClaudeLoginError();
      },
    });

    const { input, captured } = makeTestInput({ provider: "claude-code", workDir });
    await (
      await adapter.startRun(input)
    ).done;

    assert.isDefined(capturedEnv);
    assert.isUndefined(capturedEnv?.ELECTRON_RUN_AS_NODE);
    assert.strictEqual(captured.terminal?.status, "failed");
    assert.strictEqual(captured.terminal?.errorCode, "claude_result_error");
  });
});

describe("Codex app-server Adapter (pooling, early events, approvals, resilience)", () => {
  it("maps 3 permission tiers fail-closed onto Codex v2 approvalPolicy and sandboxPolicy", () => {
    const workDir = makeTempDir();
    const supervised = mapCodexPermissionPolicy("supervised", workDir);
    assert.strictEqual(supervised.approvalPolicy, "untrusted");
    assert.strictEqual(supervised.sandbox, "read-only");

    const edits = mapCodexPermissionPolicy("allow_edits", workDir);
    assert.strictEqual(edits.approvalPolicy, "on-request");
    assert.strictEqual(edits.sandbox, "workspace-write");

    const full = mapCodexPermissionPolicy("full_access", workDir);
    assert.strictEqual(full.sandbox, "danger-full-access");
    assert.deepStrictEqual(full.approvalPolicy, {
      granular: {
        sandbox_approval: false,
        rules: false,
        skill_approval: false,
        request_permissions: false,
        mcp_elicitations: true,
      },
    });
  });

  it("shares one app-server across turns, correlates pre-ack events, keeps server alive on app errors, and handles cancel/retire", async () => {
    const chatDir = makeTempDir();
    const workDir = path.join(chatDir, "work");
    mkdirSync(workDir, { recursive: true });
    let spawnCount = 0;
    const approvalDecisions: Array<unknown> = [];
    const resumedThreadIds: Array<string> = [];
    const seenMethods: Array<string> = [];
    let mockServer: ReturnType<typeof makeMockRpcPair> | undefined;
    let turnStartedForCancel = deferred();
    let mode: "normal" | "app_error" | "cancel" = "normal";

    const adapter = makeCodexAdapter({
      discoveryDeps: readyDiscoveryDeps("codex"),
      spawnServer: async () => {
        spawnCount += 1;
        mockServer = makeMockRpcPair((msg, send) => {
          const id = msg.id;
          const method = typeof msg.method === "string" ? msg.method : undefined;
          if (method !== undefined) {
            seenMethods.push(method);
          }
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id, result: { serverInfo: { name: "codex" } } });
          } else if (method === "thread/start") {
            send({ jsonrpc: "2.0", id, result: { thread: { id: "thread-1" } } });
          } else if (method === "thread/resume") {
            const threadId =
              isRecord(msg.params) && typeof msg.params.threadId === "string"
                ? msg.params.threadId
                : "thread-unknown";
            resumedThreadIds.push(threadId);
            send({ jsonrpc: "2.0", id, result: { thread: { id: threadId } } });
          } else if (method === "turn/start") {
            if (mode === "app_error") {
              send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unsupported model" } });
              return;
            }
            if (mode === "cancel") {
              send({ jsonrpc: "2.0", id, result: { turn: { id: "turn-cancel" } } });
              turnStartedForCancel.resolve();
              return;
            }
            const turnId = `turn-${resumedThreadIds.length}`;
            send({
              jsonrpc: "2.0",
              method: "item/agentMessage/delta",
              params: { threadId: "thread-1", turnId, itemId: "m1", delta: "Early. " },
            });
            send({
              jsonrpc: "2.0",
              method: "turn/plan/updated",
              params: {
                threadId: "thread-1",
                turnId,
                plan: [{ step: "Run check", status: "inProgress" }],
              },
            });
            send({ jsonrpc: "2.0", id, result: { turn: { id: turnId } } });
            send({
              jsonrpc: "2.0",
              id: `srv-file-${turnId}`,
              method: "item/fileChange/requestApproval",
              params: {
                threadId: "thread-1",
                turnId,
                changes: [{ path: "../.zeke-versions/art-1/v1.md" }],
              },
            });
            send({
              jsonrpc: "2.0",
              id: `srv-cmd-${turnId}`,
              method: "item/commandExecution/requestApproval",
              params: { threadId: "thread-1", turnId, command: "echo hi", cwd: workDir },
            });
          } else if (method === "turn/interrupt") {
            send({ jsonrpc: "2.0", id, result: {} });
          } else if (typeof id === "string" && id.startsWith("srv-file-")) {
            approvalDecisions.push({ id, result: msg.result });
          } else if (typeof id === "string" && id.startsWith("srv-cmd-")) {
            approvalDecisions.push({ id, result: msg.result });
            const turnId = id.slice("srv-cmd-".length);
            send({
              jsonrpc: "2.0",
              method: "item/agentMessage/delta",
              params: { threadId: "thread-1", turnId, itemId: "m1", delta: "Done." },
            });
            send({
              jsonrpc: "2.0",
              method: "turn/completed",
              params: { threadId: "thread-1", turn: { id: turnId, status: "completed" } },
            });
          }
        });
        return mockServer;
      },
    });

    // Turn 1: fresh thread, protected fileChange hard-declined, command approved.
    const run1 = makeTestInput({ provider: "codex", workDir, onApproval: () => "approved" });
    await (
      await adapter.startRun(run1.input)
    ).done;
    assert.strictEqual(spawnCount, 1);
    assert.strictEqual(run1.captured.text, "Early. Done.");
    assert.strictEqual(run1.captured.boundSessions[0]?.nativeSessionRef, "thread-1");
    assert.deepStrictEqual(approvalDecisions, [
      { id: "srv-file-turn-0", result: { decision: "decline" } },
      { id: "srv-cmd-turn-0", result: { decision: "accept" } },
    ]);

    // Turn 2: application error on turn/start MUST NOT retire the pooled server!
    mode = "app_error";
    const runErr = makeTestInput({ provider: "codex", workDir, nativeSessionRef: "thread-1" });
    await (
      await adapter.startRun(runErr.input)
    ).done;
    assert.strictEqual(runErr.captured.terminal?.status, "failed");
    assert.isFalse(mockServer?.isTerminated());

    // Turn 3: cancel sends turn/interrupt on the SAME pooled server (`spawnCount` stays 1!).
    mode = "cancel";
    turnStartedForCancel = deferred();
    const runCancel = makeTestInput({ provider: "codex", workDir, nativeSessionRef: "thread-1" });
    const hCancel = await adapter.startRun(runCancel.input);
    await turnStartedForCancel.promise;
    await hCancel.cancel("user_stop");
    await hCancel.done;
    assert.strictEqual(spawnCount, 1);
    assert.include(seenMethods, "turn/interrupt");
    assert.strictEqual(runCancel.captured.terminal?.status, "cancelled");

    await adapter.retireSessions({ configDir: null, credentialGeneration: 2 });
    assert.isTrue(mockServer?.isTerminated());
  });
});

describe("Antigravity ACP Adapter (multi-location containment, authUrl, cancel)", () => {
  it("rejects multi-location escape in locations[1], strips non-Google auth URLs, and cancels cleanly", async () => {
    const chatDir = makeTempDir();
    const outsideDir = makeTempDir();
    const workDir = path.join(chatDir, "work");
    mkdirSync(workDir, { recursive: true });
    symlinkSync(outsideDir, path.join(workDir, "escape"));

    const permOutcomes: Array<unknown> = [];
    const adapter = makeAntigravityAdapter({
      discoveryDeps: readyDiscoveryDeps("antigravity"),
      spawnAcp: async () =>
        makeMockRpcPair((msg, send) => {
          const id = msg.id;
          const method = typeof msg.method === "string" ? msg.method : undefined;
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } });
          } else if (
            method === "session/resume" ||
            method === "session/load" ||
            method === "session/set_mode"
          ) {
            send({ jsonrpc: "2.0", id, result: {} });
          } else if (method === "session/prompt") {
            // Multi-location: locations[0] is safe, locations[1] escapes -> MUST reject without prompting!
            send({
              jsonrpc: "2.0",
              id: "perm-multi",
              method: "session/request_permission",
              params: {
                toolCall: {
                  kind: "write",
                  title: "Multi write",
                  locations: [
                    { path: path.join(workDir, "safe.md") },
                    { path: path.join(workDir, "escape", "evil.txt") },
                  ],
                },
                options: [
                  { optionId: "opt-allow", kind: "allow_once" },
                  { optionId: "opt-deny", kind: "reject_once" },
                ],
              },
            });
            send({
              jsonrpc: "2.0",
              id: "perm-exec",
              method: "session/request_permission",
              params: {
                toolCall: { kind: "execute", title: "Run build" },
                options: [
                  { optionId: "opt-allow", kind: "allow_once" },
                  { optionId: "opt-deny", kind: "reject_once" },
                ],
              },
            });
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "ACP reply." },
                },
              },
            });
            // Complete prompt once perm-exec response arrives.
            pendingPromptId = id;
          } else if (id === "perm-multi" || id === "perm-exec") {
            permOutcomes.push({ id, result: msg.result });
            if (id === "perm-exec" && pendingPromptId !== undefined) {
              send({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "end_turn" } });
            }
          }
        }),
    });
    let pendingPromptId: unknown;

    const run = makeTestInput({
      provider: "antigravity",
      workDir,
      nativeSessionRef: "acp-sess-9",
      onApproval: () => "approved",
    });
    await (
      await adapter.startRun(run.input)
    ).done;

    assert.deepStrictEqual(permOutcomes, [
      { id: "perm-multi", result: { outcome: { outcome: "selected", optionId: "opt-deny" } } },
      { id: "perm-exec", result: { outcome: { outcome: "selected", optionId: "opt-allow" } } },
    ]);
    assert.lengthOf(run.captured.approvals, 1);
    assert.strictEqual(run.captured.text, "ACP reply.");
    assert.strictEqual(run.captured.terminal?.status, "completed");

    // Verify direct handle.cancel() reports "cancelled" (not "failed") and sends session/cancel!
    const promptEntered = deferred();
    const seenCancelMethods: Array<string> = [];
    const cancelAdapter = makeAntigravityAdapter({
      discoveryDeps: readyDiscoveryDeps("antigravity"),
      spawnAcp: async () =>
        makeMockRpcPair((msg, send) => {
          const method = typeof msg.method === "string" ? msg.method : undefined;
          if (method !== undefined) {
            seenCancelMethods.push(method);
          }
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
          } else if (method === "session/new") {
            send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-c1" } });
          } else if (method === "session/set_mode") {
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (method === "session/prompt") {
            promptEntered.resolve();
          }
        }),
    });
    const cancelRun = makeTestInput({ provider: "antigravity", workDir });
    const cancelHandle = await cancelAdapter.startRun(cancelRun.input);
    await promptEntered.promise;
    await cancelHandle.cancel("user_stop");
    await cancelHandle.done;
    assert.include(seenCancelMethods, "session/cancel");
    assert.strictEqual(cancelRun.captured.terminal?.status, "cancelled");
    assert.isUndefined(cancelRun.captured.terminal?.errorCode);

    // Verify ACP authRequired strips non-Google phishing URLs.
    const authAdapter = makeAntigravityAdapter({
      discoveryDeps: readyDiscoveryDeps("antigravity"),
      spawnAcp: async () =>
        makeMockRpcPair((msg, send) => {
          if (msg.method === "initialize") {
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: 1,
                authRequired: true,
                authUrl: "https://evil.example/steal",
              },
            });
          }
        }),
    });
    const authRun = makeTestInput({ provider: "antigravity", workDir });
    await (
      await authAdapter.startRun(authRun.input)
    ).done;
    assert.strictEqual(authRun.captured.terminal?.errorCode, "provider_signed_out");
    assert.notInclude(authRun.captured.terminal?.errorMessage ?? "", "evil.example");
  });
});

describe("End-to-end RunnerRuntime + ProcessHost integration (real OS mock CLIs + wire schema checks)", () => {
  it("runs real OS Codex pooled daemon and Antigravity ACP child through startRunnerRuntime with schema-valid frames", async () => {
    const dir = makeTempDir();
    const workDir = path.join(dir, "work");
    mkdirSync(workDir, { recursive: true });

    // Create executable mock Codex app-server & Antigravity ACP Node scripts.
    const mockCodexBin = path.join(dir, "mock-codex.mjs");
    writeFileSync(
      mockCodexBin,
      `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: {} });
  else if (m.method === "thread/start") send({ jsonrpc: "2.0", id: m.id, result: { thread: { id: "real-thread-1" } } });
  else if (m.method === "thread/resume") send({ jsonrpc: "2.0", id: m.id, result: { thread: { id: m.params.threadId } } });
  else if (m.method === "turn/start") {
    const turnId = "real-turn-" + m.id;
    send({ jsonrpc: "2.0", id: m.id, result: { turn: { id: turnId } } });
    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: m.params.threadId, turnId, delta: "Codex OS ok" } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: m.params.threadId, turn: { id: turnId, status: "completed" } } });
  }
});
`,
    );
    chmodSync(mockCodexBin, 0o755);

    const mockAgyBin = path.join(dir, "mock-agy.mjs");
    writeFileSync(
      mockAgyBin,
      `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
  else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "real-acp-1" } });
  else if (m.method === "session/set_mode") send({ jsonrpc: "2.0", id: m.id, result: {} });
  else if (m.method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Agy OS ok" } } } });
    send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
  }
});
`,
    );
    chmodSync(mockAgyBin, 0o755);

    const codexAdapter = makeCodexAdapter({
      discoveryDeps: readyDiscoveryDeps("codex", mockCodexBin),
    });
    const agyAdapter = makeAntigravityAdapter({
      discoveryDeps: readyDiscoveryDeps("antigravity", mockAgyBin),
    });

    const emitted: Array<RunnerToMainEnvelope> = [];
    let messageHandler: ((msg: unknown) => void) | undefined;
    const waitForTerminal = new Map<string, ReturnType<typeof deferred<string>>>();
    const readyDeferred = deferred();

    let cmdSeq = 0;
    const sendCommand = (payload: MainToRunnerEnvelope["payload"]) => {
      cmdSeq += 1;
      const envelope: MainToRunnerEnvelope = {
        protocolVersion: 1,
        epoch: 1,
        seq: cmdSeq,
        payload,
      };
      messageHandler?.(envelope);
    };

    const port: RunnerPort = {
      send: (raw) => {
        const decoded = Schema.decodeUnknownSync(RunnerToMainEnvelopeSchema)(raw);
        emitted.push(decoded);
        const p = decoded.payload;
        if (p["_tag"] === "RunnerError") {
          throw new Error(`Unexpected RunnerError: ${p.code}: ${p.message}`);
        }
        if (p["_tag"] === "Ready") {
          readyDeferred.resolve();
        }
        if (p["_tag"] === "ChildRegistered") {
          queueMicrotask(() =>
            sendCommand({ _tag: "ChildRegisteredAck", runId: p.runId, pgid: p.pgid }),
          );
        }
        if (p["_tag"] === "RunTerminal") {
          waitForTerminal.get(p.runId)?.resolve(p.status);
        }
        if (decoded.seq > 0) {
          queueMicrotask(() => sendCommand({ _tag: "Ack", ackedSeq: decoded.seq }));
        }
      },
      onMessage: (listener) => {
        messageHandler = listener;
        return () => {
          messageHandler = undefined;
        };
      },
      onClose: () => () => {},
    };

    const runtime = startRunnerRuntime({
      port,
      registry: makeHarnessRegistry([codexAdapter, agyAdapter]),
      sessions: makeProviderSessions(),
    });

    sendCommand({
      _tag: "Initialize",
      limits: {
        maxInFlightBytesPerRun: 1024 * 1024,
        maxInFlightBytesGlobal: 8 * 1024 * 1024,
        controlReserveBytes: 256 * 1024,
      },
    });
    await readyDeferred.promise;

    // 1. Codex Turn 1 + Turn 2 on the real pooled OS child through real RunnerRuntime!
    for (const [runId, ref] of [
      ["rt-codex-1", null],
      ["rt-codex-2", "real-thread-1"],
    ] as const) {
      const done = deferred<string>();
      waitForTerminal.set(runId, done);
      sendCommand({
        _tag: "StartRun",
        runId,
        chatId: "chat-rt",
        prompt: "hi",
        workDir,
        inputsDir: null,
        attachments: [],
        target: {
          providerInstanceId: "codex:default",
          provider: "codex",
          model: "gpt-5.3-codex",
          options: { permissionMode: "supervised" },
        },
        providerSessionId: null,
        nativeSessionRef: ref,
        resumeGeneration: 0,
      });
      assert.strictEqual(await done.promise, "completed");
    }

    // 2. Antigravity real OS child completes immediately with zero terminateRun recursion!
    const agyDone = deferred<string>();
    waitForTerminal.set("rt-agy-1", agyDone);
    const agyStartMs = Date.now();
    sendCommand({
      _tag: "StartRun",
      runId: "rt-agy-1",
      chatId: "chat-rt",
      prompt: "hi",
      workDir,
      inputsDir: null,
      attachments: [],
      target: {
        providerInstanceId: "antigravity:default",
        provider: "antigravity",
        model: "gemini-3.1-pro",
        options: { permissionMode: "supervised" },
      },
      providerSessionId: null,
      nativeSessionRef: null,
      resumeGeneration: 0,
    });
    assert.strictEqual(await agyDone.promise, "completed");
    assert.isBelow(Date.now() - agyStartMs, 5_000);

    // Verify Codex spawned ONLY ONE shared OS child across both turns!
    const codexSpawns = emitted.filter(
      (e) => e.payload["_tag"] === "ChildRegistered" && e.payload.runId.startsWith("codex-server-"),
    );
    assert.lengthOf(codexSpawns, 1);

    await runtime.stop();
  });
});
