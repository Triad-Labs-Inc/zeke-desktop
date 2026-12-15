import { assert, describe, it } from "@effect/vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach } from "vitest";
import { isRecord } from "../src/runner/adapters/adapterUtils.ts";
import { makeClaudeCodeAdapter } from "../src/runner/adapters/claudeCodeAdapter.ts";
import { makeCodexAdapter } from "../src/runner/adapters/codexAdapter.ts";
import { makeCredentialLock } from "../src/runner/adapters/credentialLock.ts";
import type { AdapterRunInput } from "../src/runner/HarnessAdapter.ts";
import { makeProcessHost } from "../src/runner/ProcessHost.ts";

const tempDirs: Array<string> = [];

const makeTempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "zeke-studio-races-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

describe("Studio Harness Adapter Race & Isolation Regressions", () => {
  it("prevents a delayed Claude session_id from resurrecting a session after retireSessions", async () => {
    const workDir = makeTempDir();
    const credLock = makeCredentialLock();
    const streamEntered = deferred();
    const allowYield = deferred();
    const boundRefs: Array<string> = [];

    const adapter = makeClaudeCodeAdapter({
      credentialLock: credLock,
      discoveryDeps: {
        resolvedPath: () => "/Users/test/.local/bin",
        findBinary: () => "/Users/test/.local/bin/claude",
        execProbe: async (_bin, args) =>
          args[0] === "--version"
            ? { exitCode: 0, stdout: "2.1.346 (Claude Code)", stderr: "", timedOut: false }
            : {
                exitCode: 0,
                stdout: JSON.stringify({ loggedIn: true }),
                stderr: "",
                timedOut: false,
              },
      },
      queryRunner: () =>
        (async function* () {
          streamEntered.resolve();
          await allowYield.promise;
          yield {
            type: "stream_event",
            session_id: "stale-claude-session",
            event: {
              type: "content_block_delta",
              delta: { type: "text_delta", text: "hi" },
            },
          };
          yield { type: "result", subtype: "success", session_id: "stale-claude-session" };
        })(),
    });

    const abortController = new AbortController();
    const input: AdapterRunInput = {
      runId: "claude-retire-race",
      chatId: "chat-1",
      prompt: "hello",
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
      processHost: makeProcessHost({ registerAndAwaitAck: async () => {}, notifyExited: () => {} }),
      abortSignal: abortController.signal,
      emitter: {
        emitStarted: () => {},
        emitTextDelta: () => {},
        emitActivity: () => {},
        emitPlan: () => {},
        requestApproval: async () => ({ decision: "denied", decisionNote: null }),
        emitApprovalSettled: () => {},
        emitProviderSessionBound: (info) => {
          boundRefs.push(info.nativeSessionRef);
        },
        emitTerminal: () => {},
      },
    };

    const handle = await adapter.startRun(input);
    await streamEntered.promise;

    // Retire sessions AFTER queryRunner returned (read lock released) but BEFORE session_id arrives!
    await adapter.retireSessions({ configDir: null, credentialGeneration: 2 });
    allowYield.resolve();
    await handle.done;

    assert.deepStrictEqual(boundRefs, []);
    assert.strictEqual(credLock.generationOf({ provider: "claude-code", configDir: null }), 2);
  });

  it("ignores late Codex turn/completed events from an earlier cancelled turn on the same thread", async () => {
    const workDir = makeTempDir();
    let turnNumber = 0;
    const turn1Started = deferred();
    const turn2Started = deferred();
    let sendToClient: ((payload: Record<string, unknown>) => void) | undefined;

    const adapter = makeCodexAdapter({
      discoveryDeps: {
        resolvedPath: () => "/opt/homebrew/bin",
        findBinary: () => "/opt/homebrew/bin/codex",
        execProbe: async (_bin, args) =>
          args[0] === "--version"
            ? { exitCode: 0, stdout: "codex-cli 0.177.4", stderr: "", timedOut: false }
            : { exitCode: 0, stdout: "Logged in using ChatGPT", stderr: "", timedOut: false },
      },
      spawnServer: async () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        let buf = "";
        const send = (payload: Record<string, unknown>) => {
          if (!stdout.destroyed) {
            stdout.write(`${JSON.stringify(payload)}\n`);
          }
        };
        sendToClient = send;

        stdin.on("data", (chunk: Buffer | string) => {
          buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
          let nl = buf.indexOf("\n");
          while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line.length > 0) {
              const msg: unknown = JSON.parse(line);
              if (isRecord(msg)) {
                const method = typeof msg.method === "string" ? msg.method : undefined;
                if (method === "initialize") {
                  send({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (method === "thread/start") {
                  send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thread-shared" } } });
                } else if (method === "thread/resume") {
                  send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thread-shared" } } });
                } else if (method === "turn/start") {
                  turnNumber += 1;
                  const tid = `turn-${turnNumber}`;
                  send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: tid } } });
                  if (turnNumber === 1) {
                    turn1Started.resolve();
                  } else if (turnNumber === 2) {
                    turn2Started.resolve();
                  }
                } else if (method === "turn/interrupt") {
                  send({ jsonrpc: "2.0", id: msg.id, result: {} });
                }
              }
            }
            nl = buf.indexOf("\n");
          }
        });

        return {
          stdin,
          stdout,
          terminate: async () => {
            stdin.end();
            stdout.end();
          },
        };
      },
    });

    const host = makeProcessHost({ registerAndAwaitAck: async () => {}, notifyExited: () => {} });
    const makeInput = (runId: string, nativeSessionRef: string | null) => {
      let text = "";
      let terminalStatus: string | undefined;
      const ac = new AbortController();
      const input: AdapterRunInput = {
        runId,
        chatId: "chat-shared",
        prompt: runId,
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
        nativeSessionRef,
        resumeGeneration: 0,
        processHost: host,
        abortSignal: ac.signal,
        emitter: {
          emitStarted: () => {},
          emitTextDelta: (d) => {
            text += d;
          },
          emitActivity: () => {},
          emitPlan: () => {},
          requestApproval: async () => ({ decision: "denied", decisionNote: null }),
          emitApprovalSettled: () => {},
          emitProviderSessionBound: () => {},
          emitTerminal: (info) => {
            terminalStatus = info.status;
          },
        },
      };
      return { input, getText: () => text, getTerminal: () => terminalStatus };
    };

    // 1. Start Turn 1 and cancel locally BEFORE its server-side turn/completed arrives.
    const t1 = makeInput("codex-t1", null);
    const h1 = await adapter.startRun(t1.input);
    await turn1Started.promise;
    await h1.cancel("user_stop");
    await h1.done;
    assert.strictEqual(t1.getTerminal(), "cancelled");

    // 2. Immediately resume the SAME thread for Turn 2.
    const t2 = makeInput("codex-t2", "thread-shared");
    const h2 = await adapter.startRun(t2.input);
    await turn2Started.promise;

    // 3. Late turn/completed for turn-1 arrives (using params.turn.id shape!).
    // Must be IGNORED and must NOT end Turn 2!
    sendToClient?.({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "thread-shared", turn: { id: "turn-1", status: "interrupted" } },
    });

    // 4. Turn 2's real output and completion arrive next.
    sendToClient?.({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "thread-shared", turnId: "turn-2", delta: "Full Turn 2 reply" },
    });
    sendToClient?.({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "thread-shared", turn: { id: "turn-2", status: "completed" } },
    });

    await h2.done;
    assert.strictEqual(t2.getText(), "Full Turn 2 reply");
    assert.strictEqual(t2.getTerminal(), "completed");

    await adapter.retireSessions({ configDir: null, credentialGeneration: 1 });
  });
});
