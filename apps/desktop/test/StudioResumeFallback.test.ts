import type { RunTarget, StudioActivityItem, StudioPlan, StudioProvider } from "@zeke/shared";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, assert, describe, it } from "vitest";
import { makeAntigravityAdapter } from "../src/runner/adapters/antigravityAdapter.ts";
import { makeClaudeCodeAdapter } from "../src/runner/adapters/claudeCodeAdapter.ts";
import type { CliDiscoveryDeps } from "../src/runner/adapters/cliDiscovery.ts";
import { makeCodexAdapter } from "../src/runner/adapters/codexAdapter.ts";
import type { AdapterRunEmitter, AdapterRunInput } from "../src/runner/HarnessAdapter.ts";
import { makeProcessHost } from "../src/runner/ProcessHost.ts";

const tempDirs: Array<string> = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const makeMockRpcPair = (
  onClientMessage: (msg: Record<string, unknown>, send: (payload: unknown) => void) => void,
) => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const send = (payload: unknown) => {
    stdout.write(`${JSON.stringify(payload)}\n`);
  };
  let buf = "";
  stdin.on("data", (chunk: Buffer | string) => {
    buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    while (true) {
      const nl = buf.indexOf("\n");
      if (nl < 0) {
        break;
      }
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line.length === 0) {
        continue;
      }
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed)) {
        onClientMessage(parsed, send);
      }
    }
  });
  return {
    stdin,
    stdout,
    stderr: new PassThrough(),
    pid: 99998,
    terminate: async () => {
      stdin.end();
      stdout.end();
    },
  };
};

const readyDeps = (provider: StudioProvider): CliDiscoveryDeps => {
  if (provider === "claude-code") {
    return {
      resolvedPath: () => "/usr/local/bin",
      findBinary: () => "/usr/local/bin/claude",
      execProbe: async (_bin, args) =>
        args[0] === "--version"
          ? { exitCode: 0, stdout: "2.1.346 (Claude Code)", stderr: "", timedOut: false }
          : {
              exitCode: 0,
              stdout: JSON.stringify({ loggedIn: true }),
              stderr: "",
              timedOut: false,
            },
      discoverModels: async () => [{ id: "claude-opus-5-5", label: "Opus 5.5", isDefault: true }],
    };
  }
  if (provider === "codex") {
    return {
      resolvedPath: () => "/usr/local/bin",
      findBinary: () => "/usr/local/bin/codex",
      execProbe: async (_bin, args) =>
        args[0] === "--version"
          ? { exitCode: 0, stdout: "codex-cli 0.177.4", stderr: "", timedOut: false }
          : { exitCode: 0, stdout: "Logged in using ChatGPT", stderr: "", timedOut: false },
      discoverModels: async () => [
        { id: "gpt-6.3-astra", label: "GPT-6.3-Astra", isDefault: true },
      ],
    };
  }
  return {
    resolvedPath: () => "/usr/local/bin",
    findBinary: () => "/usr/local/bin/agy",
    execProbe: async (_bin, args) =>
      args[0] === "--version"
        ? { exitCode: 0, stdout: "agy 1.6.0", stderr: "", timedOut: false }
        : { exitCode: 0, stdout: "Authenticated", stderr: "", timedOut: false },
    discoverModels: async () => [{ id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true }],
  };
};

const makeTarget = (provider: StudioProvider, model: string): RunTarget => ({
  provider,
  providerInstanceId: "default",
  model,
  options: { permissionMode: "supervised", reasoningEffort: "medium" },
});

const makeRunInput = (
  provider: StudioProvider,
  model: string,
  workDir: string,
  overrides: {
    readonly nativeSessionRef: string | null;
    readonly prompt?: string;
    readonly fallbackPrompt?: string | null;
  },
) => {
  const deltas: Array<string> = [];
  const boundSessions: Array<{
    readonly providerSessionId: string;
    readonly nativeSessionRef: string;
  }> = [];
  let startedCount = 0;
  let terminal: { readonly status: string; readonly errorCode?: string | null } | null = null;
  const emitter: AdapterRunEmitter = {
    emitStarted: () => {
      startedCount += 1;
    },
    emitTextDelta: (delta) => {
      deltas.push(delta);
    },
    emitActivity: () => undefined,
    emitPlan: () => undefined,
    emitProviderSessionBound: (info) => {
      boundSessions.push({
        providerSessionId: info.providerSessionId,
        nativeSessionRef: info.nativeSessionRef,
      });
    },
    requestApproval: async () => ({ decision: "denied", decisionNote: null }),
    emitApprovalSettled: () => undefined,
    emitTerminal: (info) => {
      terminal = { status: info.status, errorCode: info.errorCode ?? null };
    },
  };
  const input: AdapterRunInput = {
    runId: `run-${provider}`,
    chatId: "chat-1",
    prompt: overrides.prompt ?? "subtract 3",
    fallbackPrompt:
      overrides.fallbackPrompt !== undefined
        ? overrides.fallbackPrompt
        : "Earlier conversation history...\n\nCurrent user request:\nsubtract 3",
    workDir,
    inputsDir: path.join(workDir, "inputs"),
    attachments: [],
    target: makeTarget(provider, model),
    providerSessionId: "ps-1",
    nativeSessionRef: overrides.nativeSessionRef,
    resumeGeneration: 0,
    abortSignal: new AbortController().signal,
    processHost: makeProcessHost({
      registerAndAwaitAck: async () => undefined,
      notifyExited: () => undefined,
    }),
    emitter,
  };
  return {
    input,
    getState: () => ({
      deltas,
      boundRefs: boundSessions.map((s) => s.nativeSessionRef),
      boundSessions,
      startedCount,
      terminal,
    }),
  };
};

const makeClaudeStream = (messages: ReadonlyArray<unknown>) => {
  const gen = (async function* () {
    for (const m of messages) {
      yield m;
    }
  })();
  return Object.assign(gen, {
    interrupt: async () => undefined,
    close: () => undefined,
  });
};

describe("Native-session resume fallback to recovery handoff across all 3 adapters", () => {
  it("codexAdapter uses fallbackPrompt when thread/resume fails and normal prompt when thread/resume succeeds", async () => {
    const workDir = makeTempDir("zeke-codex-fallback-");
    const deliveredPrompts: Array<string> = [];
    let failResume = true;
    let turnSeq = 0;

    const adapter = makeCodexAdapter({
      discoveryDeps: readyDeps("codex"),
      spawnServer: async () =>
        makeMockRpcPair((msg, send) => {
          const id = msg.id;
          const method = typeof msg.method === "string" ? msg.method : undefined;
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } });
          } else if (method === "thread/resume") {
            if (failResume) {
              send({ jsonrpc: "2.0", id, error: { code: -32000, message: "thread not found" } });
            } else {
              send({ jsonrpc: "2.0", id, result: { thread: { id: "thread-existing" } } });
            }
          } else if (method === "thread/start") {
            send({ jsonrpc: "2.0", id, result: { thread: { id: "thread-fresh" } } });
          } else if (method === "turn/start") {
            turnSeq += 1;
            const turnId = `turn-${turnSeq}`;
            const params = isRecord(msg.params) ? msg.params : {};
            const items = Array.isArray(params.input) ? params.input : [];
            const first = isRecord(items[0]) ? items[0] : {};
            if (typeof first.text === "string") {
              deliveredPrompts.push(first.text);
            }
            const threadId = typeof params.threadId === "string" ? params.threadId : "thread-fresh";
            send({ jsonrpc: "2.0", id, result: { turn: { id: turnId } } });
            send({
              jsonrpc: "2.0",
              method: "item/agentMessage/delta",
              params: { threadId, turnId, delta: "1" },
            });
            send({
              jsonrpc: "2.0",
              method: "turn/completed",
              params: { threadId, turnId, status: "completed" },
            });
          }
        }),
    });

    // 1. Resume fails -> falls back to `thread/start`, mints fresh `providerSessionId`, and delivers `fallbackPrompt`.
    const run1 = makeRunInput("codex", "gpt-6.3-astra", workDir, {
      nativeSessionRef: "thread-expired",
    });
    const h1 = await adapter.startRun(run1.input);
    await h1.done;
    assert.strictEqual(run1.getState().terminal?.status, "completed");
    assert.include(deliveredPrompts[0] ?? "", "Earlier conversation history...");
    assert.notStrictEqual(run1.getState().boundSessions[0]?.providerSessionId, "ps-1");

    // 2. Resume succeeds -> keeps existing `providerSessionId` and delivers clean normal `prompt`.
    failResume = false;
    const run2 = makeRunInput("codex", "gpt-6.3-astra", workDir, {
      nativeSessionRef: "thread-existing",
    });
    const h2 = await adapter.startRun(run2.input);
    await h2.done;
    assert.strictEqual(run2.getState().terminal?.status, "completed");
    assert.strictEqual(deliveredPrompts[1], "subtract 3");
    assert.strictEqual(run2.getState().boundSessions[0]?.providerSessionId, "ps-1");

    await adapter.retireSessions({ configDir: null, credentialGeneration: 1 });
  });

  it("antigravityAdapter prefers session/resume before session/load and delivers fallbackPrompt on session/new", async () => {
    const workDir = makeTempDir("zeke-agy-resume-order-");
    const seenMethodsRun1: Array<string> = [];
    const seenPromptsRun1: Array<string> = [];

    const resumeFirstAdapter = makeAntigravityAdapter({
      discoveryDeps: readyDeps("antigravity"),
      spawnAcp: async () =>
        makeMockRpcPair((msg, send) => {
          const id = msg.id;
          const method = typeof msg.method === "string" ? msg.method : undefined;
          if (method !== undefined) {
            seenMethodsRun1.push(method);
          }
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } });
          } else if (method === "session/resume") {
            send({ jsonrpc: "2.0", id, result: { sessionId: "sess-resumed" } });
          } else if (method === "session/set_mode" || method === "session/set_config_option") {
            send({ jsonrpc: "2.0", id, result: {} });
          } else if (method === "session/prompt") {
            const params = isRecord(msg.params) ? msg.params : {};
            const blocks = Array.isArray(params.prompt) ? params.prompt : [];
            const first = isRecord(blocks[0]) ? blocks[0] : {};
            if (typeof first.text === "string") {
              seenPromptsRun1.push(first.text);
            }
            send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
          }
        }),
    });

    const run1 = makeRunInput("antigravity", "gemini-4-neon", workDir, {
      nativeSessionRef: "sess-1",
    });
    await (
      await resumeFirstAdapter.startRun(run1.input)
    ).done;
    assert.strictEqual(run1.getState().terminal?.status, "completed");
    assert.include(seenMethodsRun1, "session/resume");
    assert.notInclude(seenMethodsRun1, "session/load");
    assert.strictEqual(seenPromptsRun1[0], "subtract 3");

    // When BOTH session/resume and session/load fail -> falls back to session/new with fallbackPrompt.
    const seenPromptsRun2: Array<string> = [];
    const fallbackAdapter = makeAntigravityAdapter({
      discoveryDeps: readyDeps("antigravity"),
      spawnAcp: async () =>
        makeMockRpcPair((msg, send) => {
          const id = msg.id;
          const method = typeof msg.method === "string" ? msg.method : undefined;
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } });
          } else if (method === "session/resume" || method === "session/load") {
            send({ jsonrpc: "2.0", id, error: { code: -32000, message: "session expired" } });
          } else if (method === "session/new") {
            send({ jsonrpc: "2.0", id, result: { sessionId: "sess-fresh" } });
          } else if (method === "session/set_mode" || method === "session/set_config_option") {
            send({ jsonrpc: "2.0", id, result: {} });
          } else if (method === "session/prompt") {
            const params = isRecord(msg.params) ? msg.params : {};
            const blocks = Array.isArray(params.prompt) ? params.prompt : [];
            const first = isRecord(blocks[0]) ? blocks[0] : {};
            if (typeof first.text === "string") {
              seenPromptsRun2.push(first.text);
            }
            send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
          }
        }),
    });

    const run2 = makeRunInput("antigravity", "gemini-4-neon", workDir, {
      nativeSessionRef: "sess-expired",
    });
    await (
      await fallbackAdapter.startRun(run2.input)
    ).done;
    assert.strictEqual(run2.getState().terminal?.status, "completed");
    assert.include(seenPromptsRun2[0] ?? "", "Earlier conversation history...");
    assert.notStrictEqual(run2.getState().boundSessions[0]?.providerSessionId, "ps-1");

    // 3. Transport timeout on `session/resume` fails fast without falling through to `session/load` or `session/new`.
    const seenMethodsTimeout: Array<string> = [];
    const timeoutAdapter = makeAntigravityAdapter({
      discoveryDeps: readyDeps("antigravity"),
      rpcTimeoutMillis: 40,
      spawnAcp: async () =>
        makeMockRpcPair((msg, send) => {
          const method = typeof msg.method === "string" ? msg.method : undefined;
          if (method !== undefined) {
            seenMethodsTimeout.push(method);
          }
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
          }
          // Intentionally never answer `session/resume` to trigger RPC timeout.
        }),
    });
    const run3 = makeRunInput("antigravity", "gemini-4-neon", workDir, {
      nativeSessionRef: "sess-hung",
    });
    await (
      await timeoutAdapter.startRun(run3.input)
    ).done;
    assert.strictEqual(run3.getState().terminal?.status, "failed");
    assert.deepEqual(seenMethodsTimeout, ["initialize", "session/resume"]);
  });

  it("claudeCodeAdapter retries fresh with fallbackPrompt when resume fails before output, but never retries auth errors", async () => {
    const workDir = makeTempDir("zeke-claude-fallback-");
    const calls: Array<{ readonly prompt: string; readonly resume: string | undefined }> = [];

    const adapter = makeClaudeCodeAdapter({
      discoveryDeps: readyDeps("claude-code"),
      queryRunner: ({ prompt, options }) => {
        calls.push({ prompt, resume: options.resume });
        if (options.resume === "expired-session") {
          return makeClaudeStream([
            {
              type: "result",
              subtype: "error_during_execution",
              is_error: true,
              session_id: "expired-session",
              errors: ["No conversation found with session ID: expired-session"],
            },
          ]);
        }
        if (options.resume === "throw-expired-session") {
          const gen = (async function* () {
            if (Date.now() < 0) {
              yield {};
            }
            throw new Error("Could not resume session: throw-expired-session");
          })();
          return Object.assign(gen, {
            interrupt: async () => undefined,
            close: () => undefined,
          });
        }
        if (options.resume === "partial-then-fail-session") {
          return makeClaudeStream([
            {
              type: "stream_event",
              event: {
                type: "content_block_delta",
                delta: { type: "text_delta", text: "partial" },
              },
            },
            {
              type: "result",
              subtype: "error_during_execution",
              is_error: true,
              errors: ["No conversation found with session ID: partial-then-fail-session"],
            },
          ]);
        }
        if (options.resume === "auth-fail-session") {
          return makeClaudeStream([
            {
              type: "result",
              subtype: "error_during_execution",
              is_error: true,
              errors: ["authentication_failed: please run claude auth login"],
            },
          ]);
        }
        return makeClaudeStream([
          { type: "system", session_id: "fresh-claude-sess" },
          {
            type: "stream_event",
            event: {
              type: "content_block_delta",
              delta: { type: "text_delta", text: "1" },
            },
          },
          { type: "result", subtype: "success", is_error: false },
        ]);
      },
    });

    // 1. Expired session (error result carrying dead session_id) -> skips binding dead session,
    // retries once without `resume` using fresh `providerSessionId` and `fallbackPrompt`.
    const run1 = makeRunInput("claude-code", "claude-opus-5-5", workDir, {
      nativeSessionRef: "expired-session",
    });
    await (
      await adapter.startRun(run1.input)
    ).done;
    assert.strictEqual(run1.getState().terminal?.status, "completed");
    assert.strictEqual(run1.getState().startedCount, 1);
    assert.deepEqual(run1.getState().deltas, ["1"]);
    assert.deepEqual(run1.getState().boundRefs, ["fresh-claude-sess"]);
    assert.notStrictEqual(run1.getState().boundSessions[0]?.providerSessionId, "ps-1");
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[0]?.resume, "expired-session");
    assert.strictEqual(calls[0]?.prompt, "subtract 3");
    assert.isUndefined(calls[1]?.resume);
    assert.include(calls[1]?.prompt ?? "", "Earlier conversation history...");

    // 2. Thrown resume error before output -> retries fresh with fallbackPrompt.
    const run2 = makeRunInput("claude-code", "claude-opus-5-5", workDir, {
      nativeSessionRef: "throw-expired-session",
    });
    await (
      await adapter.startRun(run2.input)
    ).done;
    assert.strictEqual(run2.getState().terminal?.status, "completed");
    assert.strictEqual(calls.length, 4);
    assert.isUndefined(calls[3]?.resume);

    // 3. Failure AFTER partial output -> must NOT retry fresh.
    const run3 = makeRunInput("claude-code", "claude-opus-5-5", workDir, {
      nativeSessionRef: "partial-then-fail-session",
    });
    await (
      await adapter.startRun(run3.input)
    ).done;
    assert.strictEqual(run3.getState().terminal?.status, "failed");
    assert.deepEqual(run3.getState().deltas, ["partial"]);
    assert.strictEqual(calls.length, 5);

    // 4. Auth failure -> does NOT retry fresh.
    const run4 = makeRunInput("claude-code", "claude-opus-5-5", workDir, {
      nativeSessionRef: "auth-fail-session",
    });
    await (
      await adapter.startRun(run4.input)
    ).done;
    assert.strictEqual(run4.getState().terminal?.status, "failed");
    assert.strictEqual(calls.length, 6);
  });
});

describe("makeAntigravityAdapter ACP session/load replay suppression", () => {
  it("ignores historical agent_message_chunk, tool_call, and plan replays during session/load", async () => {
    const workDir = makeTempDir("zeke-agy-replay-");
    const deltas: Array<string> = [];
    const activities: Array<StudioActivityItem> = [];
    const plans: Array<StudioPlan> = [];
    let terminalStatus: string | null = null;
    let prePromptPermOutcome: unknown = null;
    let approvalPrompts = 0;

    const adapter = makeAntigravityAdapter({
      discoveryDeps: readyDeps("antigravity"),
      spawnAcp: async () =>
        makeMockRpcPair((msg, send) => {
          const id = msg.id;
          const method = typeof msg.method === "string" ? msg.method : undefined;
          if (id === "pre-prompt-perm" && method === undefined) {
            prePromptPermOutcome = msg.result;
            return;
          }
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } });
          } else if (method === "session/resume") {
            send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
          } else if (method === "session/load") {
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "sess-1",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Hey! How can I help you today?" },
                },
              },
            });
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "sess-1",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "old-tool",
                  kind: "read",
                  title: "Old historical read",
                  status: "completed",
                },
              },
            });
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "sess-1",
                update: {
                  sessionUpdate: "plan",
                  entries: [{ id: "old-step", content: "Old step", status: "completed" }],
                },
              },
            });
            send({
              jsonrpc: "2.0",
              id: "pre-prompt-perm",
              method: "session/request_permission",
              params: {
                toolCall: { kind: "execute", title: "Replay command" },
                options: [{ optionId: "opt-allow", kind: "allow_once" }],
              },
            });
            send({ jsonrpc: "2.0", id, result: { sessionId: "sess-1-canonical" } });
          } else if (method === "session/set_mode" || method === "session/set_config_option") {
            send({ jsonrpc: "2.0", id, result: {} });
          } else if (method === "session/prompt") {
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "other-session",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "WRONG SESSION" },
                },
              },
            });
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "sess-1-canonical",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "You just said Hye!" },
                },
              },
            });
            send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
          }
        }),
    });

    const emitter: AdapterRunEmitter = {
      emitStarted: () => undefined,
      emitTextDelta: (text) => {
        deltas.push(text);
      },
      emitActivity: (item) => {
        activities.push(item);
      },
      emitPlan: (plan) => {
        plans.push(plan);
      },
      emitProviderSessionBound: () => undefined,
      requestApproval: async () => {
        approvalPrompts += 1;
        return { decision: "denied", decisionNote: null };
      },
      emitApprovalSettled: () => undefined,
      emitTerminal: (info) => {
        terminalStatus = info.status;
      },
    };

    const runInput: AdapterRunInput = {
      runId: "run-replay-test",
      chatId: "chat-1",
      prompt: "What did I just ask you?",
      workDir,
      inputsDir: path.join(workDir, "inputs"),
      attachments: [],
      target: makeTarget("antigravity", "gemini-4-neon"),
      providerSessionId: "ps-1",
      nativeSessionRef: "sess-1",
      resumeGeneration: 0,
      abortSignal: new AbortController().signal,
      processHost: makeProcessHost({
        registerAndAwaitAck: async () => undefined,
        notifyExited: () => undefined,
      }),
      emitter,
    };

    const handle = await adapter.startRun(runInput);
    await handle.done;

    assert.strictEqual(terminalStatus, "completed");
    assert.deepEqual(deltas, ["You just said Hye!"]);
    assert.strictEqual(activities.length, 0);
    assert.strictEqual(plans.length, 0);
    assert.strictEqual(approvalPrompts, 0);
    assert.deepEqual(prePromptPermOutcome, { outcome: { outcome: "cancelled" } });
  });
});
