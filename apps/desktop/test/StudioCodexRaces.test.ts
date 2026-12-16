import { mkdirSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, assert, describe, it } from "vitest";
import { isRecord } from "../src/runner/adapters/adapterUtils.ts";
import { makeCodexAdapter } from "../src/runner/adapters/codexAdapter.ts";
import {
  createCodexTurnRouter,
  type ActiveTurnController,
} from "../src/runner/adapters/codexRouting.ts";
import { makeCredentialLock } from "../src/runner/adapters/credentialLock.ts";
import {
  createJsonRpcTransport,
  JsonRpcTransportError,
} from "../src/runner/adapters/jsonRpcTransport.ts";
import type { AdapterRunInput } from "../src/runner/HarnessAdapter.ts";
import { isProcessGroupAlive, makeProcessHost } from "../src/runner/ProcessHost.ts";
import {
  createDeferred as deferred,
  makeCodexRunInput,
  makeMockCodexRpcServer,
  makeReadyCodexDeps,
  type MockCodexRpcServer,
  writeExecutableNodeScript as writeExecutableScript,
} from "./studioCodexTestHelpers.ts";
import { cleanupTempDirs, makeTempDir, waitFor } from "./studioRunnerTestHelpers.ts";

afterEach(() => {
  cleanupTempDirs();
});

const readyCodexDeps = (binaryPath = "/opt/homebrew/bin/codex") =>
  makeReadyCodexDeps({ binaryPath });

const makeInput = (overrides: {
  readonly runId: string;
  readonly chatId?: string;
  readonly workDir: string;
  readonly nativeSessionRef?: string | null;
  readonly processHost?: AdapterRunInput["processHost"];
  readonly onDelta?: (d: string) => void;
  readonly onBound?: (ref: string) => void;
  readonly onTerminal?: (status: string, errorCode?: string | null) => void;
}) => {
  const ac = new AbortController();
  const input = makeCodexRunInput({
    runId: overrides.runId,
    chatId: overrides.chatId ?? overrides.runId,
    prompt: overrides.runId,
    workDir: overrides.workDir,
    nativeSessionRef: overrides.nativeSessionRef ?? null,
    ...(overrides.processHost !== undefined ? { processHost: overrides.processHost } : {}),
    abortSignal: ac.signal,
    ...(overrides.onDelta !== undefined ? { onDelta: overrides.onDelta } : {}),
    ...(overrides.onBound !== undefined
      ? { onBound: (info) => overrides.onBound?.(info.nativeSessionRef) }
      : {}),
    ...(overrides.onTerminal !== undefined
      ? { onTerminal: (info) => overrides.onTerminal?.(info.status, info.errorCode) }
      : {}),
  });
  return { input, ac };
};

describe("JSON-RPC 2.0 Stdio Transport Framing & Failure Safety", () => {
  it("decodes split multi-byte UTF-8, partial lines, bursts, and ignores non-JSON banners", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const notifications: Array<{ readonly method: string; readonly params: unknown }> = [];
    const serverRequests: Array<{ readonly method: string; readonly params: unknown }> = [];

    const transport = createJsonRpcTransport({
      stdin,
      stdout,
      onNotification: (n) => notifications.push(n),
      onServerRequest: (req) => {
        serverRequests.push({ method: req.method, params: req.params });
        return { decision: "accept" };
      },
    });

    let writtenToStdin = "";
    stdin.on("data", (chunk: Buffer) => {
      writtenToStdin += chunk.toString("utf8");
    });

    // Send non-JSON banner + multi-byte UTF-8 JSON split mid-character across Buffer chunks.
    const utf8Payload = Buffer.from(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "item/agentMessage/delta",
        params: { delta: "Hello ✨ 日本語 🚀" },
      })}\n`,
      "utf8",
    );
    const emojiOffset = utf8Payload.indexOf(Buffer.from("✨", "utf8")) + 1;
    stdout.write(Buffer.from("Starting codex app-server...\n", "utf8"));
    stdout.write(utf8Payload.subarray(0, emojiOffset));
    stdout.write(utf8Payload.subarray(emojiOffset));

    // Also send a server request split across two chunks without trailing burst issue.
    const reqLine = JSON.stringify({
      jsonrpc: "2.0",
      id: "srv-1",
      method: "item/commandExecution/requestApproval",
      params: { command: "echo ok" },
    });
    stdout.write(reqLine.slice(0, 20));
    stdout.write(`${reqLine.slice(20)}\n`);

    await waitFor(() => notifications.length === 1 && writtenToStdin.includes('"srv-1"'));
    assert.deepStrictEqual(notifications[0]?.params, { delta: "Hello ✨ 日本語 🚀" });
    assert.lengthOf(serverRequests, 1);
    assert.include(writtenToStdin, '"decision":"accept"');

    transport.close("done");
  });

  it("enforces maxLineBytes, rejects pending requests on EOF/crash, and handles unwritable stdin", async () => {
    const stdin1 = new PassThrough();
    const stdout1 = new PassThrough();
    let closeReason1: string | undefined;
    const t1 = createJsonRpcTransport({
      stdin: stdin1,
      stdout: stdout1,
      maxLineBytes: 64,
      onClose: (reason) => {
        closeReason1 = reason;
      },
    });

    const pending1 = t1.request("ping", {}, 5_000);
    stdout1.write("x".repeat(80));
    let err1: unknown;
    try {
      await pending1;
    } catch (e) {
      err1 = e;
    }
    assert.instanceOf(err1, JsonRpcTransportError);
    assert.strictEqual(closeReason1, "jsonrpc_line_limit_exceeded");
    assert.isTrue(t1.isClosed());

    // EOF tears down in-flight requests immediately.
    const stdin2 = new PassThrough();
    const stdout2 = new PassThrough();
    let closeReason2: string | undefined;
    const t2 = createJsonRpcTransport({
      stdin: stdin2,
      stdout: stdout2,
      onClose: (reason) => {
        closeReason2 = reason;
      },
    });
    const pending2 = t2.request("thread/start", {}, 5_000);
    stdout2.end();
    let err2: unknown;
    try {
      await pending2;
    } catch (e) {
      err2 = e;
    }
    assert.instanceOf(err2, JsonRpcTransportError);
    assert.strictEqual(closeReason2, "stdout_closed");

    // Unwritable stdin fails cleanly and closes transport.
    const stdin3 = new PassThrough();
    const stdout3 = new PassThrough();
    stdin3.destroy();
    let closeReason3: string | undefined;
    const t3 = createJsonRpcTransport({
      stdin: stdin3,
      stdout: stdout3,
      onClose: (reason) => {
        closeReason3 = reason;
      },
    });
    let err3: unknown;
    try {
      await t3.request("initialize", {}, 5_000);
    } catch (e) {
      err3 = e;
    }
    assert.instanceOf(err3, JsonRpcTransportError);
    assert.strictEqual(closeReason3, "stdin_not_writable");
  });
});

describe("Codex Adapter Concurrency, Races & Pooled Daemon Cleanup", () => {
  it("routes concurrent turns strictly by turnId (including pre-ack early notifications) with zero cross-talk", async () => {
    const workDir = makeTempDir("zeke-codex-concurrent-");
    let threadCount = 0;
    let turnCount = 0;
    const bothTurnsRequested = deferred();
    const pendingTurnAcks: Array<() => void> = [];
    let sendToClient: ((payload: Record<string, unknown>) => void) | undefined;

    const adapter = makeCodexAdapter({
      discoveryDeps: readyCodexDeps(),
      spawnServer: async () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const send = (payload: Record<string, unknown>) => {
          if (!stdout.destroyed) {
            stdout.write(`${JSON.stringify(payload)}\n`);
          }
        };
        sendToClient = send;
        let buf = "";
        stdin.on("data", (chunk: Buffer | string) => {
          buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
          let nl = buf.indexOf("\n");
          while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line.length > 0) {
              const msg: unknown = JSON.parse(line);
              if (isRecord(msg) && typeof msg.method === "string") {
                if (msg.method === "initialize") {
                  send({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (msg.method === "thread/start") {
                  threadCount += 1;
                  send({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: { thread: { id: `thr-${threadCount}` } },
                  });
                } else if (msg.method === "turn/start") {
                  turnCount += 1;
                  const tid = `turn-${turnCount}`;
                  const params = isRecord(msg.params) ? msg.params : {};
                  const threadId = typeof params.threadId === "string" ? params.threadId : "";
                  // Emit an early delta BEFORE replying to turn/start!
                  send({
                    jsonrpc: "2.0",
                    method: "item/agentMessage/delta",
                    params: { threadId, turnId: tid, delta: `early-${tid}|` },
                  });
                  const id = msg.id;
                  pendingTurnAcks.push(() => {
                    send({ jsonrpc: "2.0", id, result: { turn: { id: tid } } });
                  });
                  if (turnCount === 2) {
                    bothTurnsRequested.resolve();
                  }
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

    let textA = "";
    let textB = "";
    let statusA: string | undefined;
    let statusB: string | undefined;
    const runA = makeInput({
      runId: "run-a",
      chatId: "chat-a",
      workDir,
      onDelta: (d) => {
        textA += d;
      },
      onTerminal: (s) => {
        statusA = s;
      },
    });
    const runB = makeInput({
      runId: "run-b",
      chatId: "chat-b",
      workDir,
      onDelta: (d) => {
        textB += d;
      },
      onTerminal: (s) => {
        statusB = s;
      },
    });

    const [hA, hB] = await Promise.all([
      adapter.startRun(runA.input),
      adapter.startRun(runB.input),
    ]);
    await bothTurnsRequested.promise;

    // Release turn/start acks now.
    for (const ack of pendingTurnAcks) {
      ack();
    }

    // Interleave turn-2 and turn-1 deltas + completions.
    sendToClient?.({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "thr-2", turnId: "turn-2", delta: "body-2" },
    });
    sendToClient?.({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "thr-1", turnId: "turn-1", delta: "body-1" },
    });
    sendToClient?.({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "thr-2", turn: { id: "turn-2", status: "completed" } },
    });
    sendToClient?.({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "thr-1", turn: { id: "turn-1", status: "completed" } },
    });

    await Promise.all([hA.done, hB.done]);
    assert.strictEqual(statusA, "completed");
    assert.strictEqual(statusB, "completed");
    // Exact isolation regardless of which run won thread-1 vs thread-2.
    assert.sameMembers([textA, textB], ["early-turn-1|body-1", "early-turn-2|body-2"]);
    adapter.dispose?.();
  });

  it("ignores late Codex turn/completed events from an earlier cancelled turn on the same thread", async () => {
    const workDir = makeTempDir("zeke-codex-late-");
    let turnNumber = 0;
    const turn1Started = deferred();
    const turn2Started = deferred();
    let sendToClient: ((payload: Record<string, unknown>) => void) | undefined;

    const adapter = makeCodexAdapter({
      discoveryDeps: readyCodexDeps(),
      spawnServer: async () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const send = (payload: Record<string, unknown>) => {
          if (!stdout.destroyed) {
            stdout.write(`${JSON.stringify(payload)}\n`);
          }
        };
        sendToClient = send;
        let buf = "";
        stdin.on("data", (chunk: Buffer | string) => {
          buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
          let nl = buf.indexOf("\n");
          while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line.length > 0) {
              const msg: unknown = JSON.parse(line);
              if (isRecord(msg) && typeof msg.method === "string") {
                if (msg.method === "initialize") {
                  send({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (msg.method === "thread/start" || msg.method === "thread/resume") {
                  send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thread-shared" } } });
                } else if (msg.method === "turn/start") {
                  turnNumber += 1;
                  const tid = `turn-${turnNumber}`;
                  send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: tid } } });
                  if (turnNumber === 1) {
                    turn1Started.resolve();
                  } else if (turnNumber === 2) {
                    turn2Started.resolve();
                  }
                } else if (msg.method === "turn/interrupt") {
                  send({ jsonrpc: "2.0", id: msg.id, result: {} });
                  send({
                    jsonrpc: "2.0",
                    method: "turn/completed",
                    params: {
                      threadId: "thread-shared",
                      turn: { id: "turn-1", status: "interrupted" },
                    },
                  });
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

    let status1: string | undefined;
    const r1 = makeInput({
      runId: "codex-t1",
      workDir,
      onTerminal: (s) => {
        status1 = s;
      },
    });
    const h1 = await adapter.startRun(r1.input);
    await turn1Started.promise;
    await h1.cancel("user_stop");
    await h1.done;
    assert.strictEqual(status1, "cancelled");

    let text2 = "";
    let status2: string | undefined;
    const r2 = makeInput({
      runId: "codex-t2",
      workDir,
      nativeSessionRef: "thread-shared",
      onDelta: (d) => {
        text2 += d;
      },
      onTerminal: (s) => {
        status2 = s;
      },
    });
    const h2 = await adapter.startRun(r2.input);
    await turn2Started.promise;

    // Late turn/completed for turn-1 must be ignored and must NOT end turn-2.
    sendToClient?.({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "thread-shared", turn: { id: "turn-1", status: "interrupted" } },
    });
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
    assert.strictEqual(text2, "Full Turn 2 reply");
    assert.strictEqual(status2, "completed");
    adapter.dispose?.();
  });

  it("prevents a delayed thread/start response from binding a session after credential generation advances", async () => {
    const workDir = makeTempDir("zeke-codex-retire-race-");
    const credLock = makeCredentialLock();
    const threadStartEntered = deferred();
    let resolveDelayedThread: (() => void) | undefined;
    const boundRefs: Array<string> = [];
    let terminalStatus: string | undefined;

    const adapter = makeCodexAdapter({
      credentialLock: credLock,
      discoveryDeps: readyCodexDeps(),
      spawnServer: async () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const send = (payload: Record<string, unknown>) => {
          if (!stdout.destroyed && !stdout.writableEnded) {
            stdout.write(`${JSON.stringify(payload)}\n`);
          }
        };
        let buf = "";
        stdin.on("data", (chunk: Buffer | string) => {
          buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
          let nl = buf.indexOf("\n");
          while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line.length > 0) {
              const msg: unknown = JSON.parse(line);
              if (isRecord(msg) && typeof msg.method === "string") {
                if (msg.method === "initialize") {
                  send({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (msg.method === "thread/start") {
                  const id = msg.id;
                  resolveDelayedThread = () => {
                    send({ jsonrpc: "2.0", id, result: { thread: { id: "stale-codex-thread" } } });
                  };
                  threadStartEntered.resolve();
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

    const r = makeInput({
      runId: "codex-retire-race",
      workDir,
      onBound: (ref) => boundRefs.push(ref),
      onTerminal: (s) => {
        terminalStatus = s;
      },
    });
    const handle = await adapter.startRun(r.input);
    await threadStartEntered.promise;

    // Advance credentialGeneration while holding the write lock and resolve thread/start
    // before the server closes, proving the post-RPC read-lock generation re-check suppresses binding!
    await credLock.withWriteLock(
      { provider: "codex", configDir: null },
      async () => {
        resolveDelayedThread?.();
        await new Promise((res) => setTimeout(res, 15));
      },
      2,
    );
    await handle.done;

    assert.deepStrictEqual(boundRefs, []);
    assert.strictEqual(terminalStatus, "failed");
    assert.strictEqual(credLock.generationOf({ provider: "codex", configDir: null }), 2);
    await adapter.retireSessions({ configDir: null, credentialGeneration: 2 });
    adapter.dispose?.();
  });

  it("reaps real OS pooled daemon PGIDs cleanly on retireSessions and dispose() with 0 survivors", async () => {
    const dir = makeTempDir("zeke-codex-pgid-");
    const workDir = path.join(dir, "work");
    mkdirSync(workDir, { recursive: true });

    const mockCodex = writeExecutableScript(
      dir,
      "codex",
      `
      const { spawn } = require("node:child_process");
      // Spawn a grandchild in the same process group to prove full PGID reaping.
      const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      let buf = "";
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        buf += chunk;
        let nl = buf.indexOf("\\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line.length > 0) {
            const m = JSON.parse(line);
            if (m.method === "initialize") {
              send({ jsonrpc: "2.0", id: m.id, result: {} });
            } else if (m.method === "thread/start") {
              send({ jsonrpc: "2.0", id: m.id, result: { thread: { id: "thr-os" } } });
            } else if (m.method === "turn/start") {
              send({ jsonrpc: "2.0", id: m.id, result: { turn: { id: "turn-os" } } });
              send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-os", turn: { id: "turn-os", status: "completed" } } });
            }
          }
          nl = buf.indexOf("\\n");
        }
      });
      process.on("SIGTERM", () => {
        try { grandchild.kill("SIGTERM"); } catch {}
        process.exit(0);
      });
      `,
    );

    const registeredPgids: Array<number> = [];
    const host = makeProcessHost({
      registerAndAwaitAck: async (info) => {
        registeredPgids.push(info.pgid);
      },
      notifyExited: () => {},
    });

    const adapter = makeCodexAdapter({
      discoveryDeps: readyCodexDeps(mockCodex),
    });

    // Turn 1 spawns daemon #1.
    const r1 = makeInput({ runId: "pgid-1", workDir, processHost: host });
    const h1 = await adapter.startRun(r1.input);
    await h1.done;
    assert.lengthOf(registeredPgids, 1);
    const pgid1 = registeredPgids[0];
    assert.isDefined(pgid1);
    if (pgid1 === undefined) return;
    assert.isTrue(isProcessGroupAlive(pgid1));

    // retireSessions must reap daemon #1 (and its grandchild) completely.
    await adapter.retireSessions({ configDir: null, credentialGeneration: 1 });
    await waitFor(() => !isProcessGroupAlive(pgid1));
    assert.isFalse(isProcessGroupAlive(pgid1));

    // Turn 2 spawns daemon #2 under generation 1.
    const r2 = makeInput({ runId: "pgid-2", workDir, processHost: host });
    const h2 = await adapter.startRun(r2.input);
    await h2.done;
    assert.lengthOf(registeredPgids, 2);
    const pgid2 = registeredPgids[1];
    assert.isDefined(pgid2);
    if (pgid2 === undefined) return;
    assert.isTrue(isProcessGroupAlive(pgid2));

    // Calling retireSessions with the SAME generation (1) must NOT kill the healthy gen-1 daemon.
    await adapter.retireSessions({ configDir: null, credentialGeneration: 1 });
    assert.isTrue(isProcessGroupAlive(pgid2));

    // adapter.dispose(250) must reap daemon #2 cleanly with 0 surviving PGIDs and zero abnormalExitRuns leak.
    adapter.dispose?.(250);
    await waitFor(() => !isProcessGroupAlive(pgid2) && host.activePgids().length === 0);
    assert.isFalse(isProcessGroupAlive(pgid2));
    assert.deepStrictEqual(host.activePgids(), []);
  });

  it("reports server crash during turn/start as failed (not cancelled), survives remote -32001, fails on missing turnId, and deduplicates turn/interrupt", async () => {
    const workDir = makeTempDir("zeke-codex-edge-");

    // 1. Server crash while `turn/start` is pending -> MUST report `failed` (`codex_server_exited`), NOT `cancelled`.
    let crashServer: MockCodexRpcServer | undefined;
    let crashTerminal: { status: string; code: string | null | undefined } | undefined;
    const crashAdapter = makeCodexAdapter({
      discoveryDeps: readyCodexDeps(),
      spawnServer: async () => {
        crashServer = makeMockCodexRpcServer((msg, send) => {
          if (msg.method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (msg.method === "thread/start") {
            send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-crash" } } });
          } else if (msg.method === "turn/start") {
            // Simulate abrupt EOF / process crash before turn/start responds.
            crashServer?.stdout.end();
          }
        });
        return crashServer;
      },
    });
    const rCrash = makeInput({
      runId: "crash-turn-start",
      workDir,
      onTerminal: (status, code) => {
        crashTerminal = { status, code };
      },
    });
    const hCrash = await crashAdapter.startRun(rCrash.input);
    await hCrash.done;
    assert.strictEqual(crashTerminal?.status, "failed");
    assert.strictEqual(crashTerminal?.code, "codex_server_exited");
    crashAdapter.dispose?.();

    // 2. Remote JSON-RPC error code -32001 must NOT tear down a healthy pooled daemon,
    //    missing turnId fails promptly, and re-entrant cancel sends only ONE turn/interrupt.
    let spawnCount = 0;
    let interruptCount = 0;
    let startCall = 0;
    let liveSrv: MockCodexRpcServer | undefined;
    const edgeAdapter = makeCodexAdapter({
      discoveryDeps: readyCodexDeps(),
      spawnServer: async () => {
        spawnCount += 1;
        liveSrv = makeMockCodexRpcServer((msg, send) => {
          if (msg.method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (msg.method === "thread/start") {
            send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: `thr-e-${startCall}` } } });
          } else if (msg.method === "turn/start") {
            startCall += 1;
            if (startCall === 1) {
              // Remote server-defined error -32001 (NOT a local transport timeout).
              send({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32001, message: "custom app error" },
              });
            } else if (startCall === 2) {
              // Missing turnId -> must fail promptly instead of hanging forever.
              send({ jsonrpc: "2.0", id: msg.id, result: {} });
            } else {
              send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-cancel-dedup" } } });
            }
          } else if (msg.method === "turn/interrupt") {
            interruptCount += 1;
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          }
        });
        return liveSrv;
      },
    });

    try {
      let term1 = "";
      const r1 = makeInput({ runId: "e-1", workDir, onTerminal: (s) => (term1 = s) });
      await (
        await edgeAdapter.startRun(r1.input)
      ).done;
      assert.strictEqual(term1, "failed");
      assert.isFalse(
        liveSrv?.getTerminated() ?? true,
        "remote -32001 must NOT kill healthy daemon",
      );

      let term2 = "";
      const r2 = makeInput({ runId: "e-2", workDir, onTerminal: (s) => (term2 = s) });
      await (
        await edgeAdapter.startRun(r2.input)
      ).done;
      assert.strictEqual(term2, "failed");
      assert.strictEqual(
        spawnCount,
        1,
        "pooled daemon must be reused after remote -32001 & missing turnId",
      );

      // Re-entrant cancel via both abortSignal + handle.cancel() must emit exactly 1 turn/interrupt.
      let term3 = "";
      const r3 = makeInput({ runId: "e-3", workDir, onTerminal: (s) => (term3 = s) });
      const h3 = await edgeAdapter.startRun(r3.input);
      await waitFor(() => startCall === 3);
      await new Promise((resolve) => setTimeout(resolve, 15));
      r3.ac.abort("user_stop");
      await h3.cancel("user_stop");
      await h3.done;
      assert.strictEqual(term3, "cancelled");
      assert.strictEqual(interruptCount, 1);
    } finally {
      edgeAdapter.dispose?.(200);
    }

    // 3. Multi-waiter `beginTurnStart` strictly serializes concurrent callers on the same threadId.
    const router = createCodexTurnRouter();
    const makeCtrl = (id: string): ActiveTurnController => ({
      threadId: "thr-lock",
      turnId: undefined,
      input: makeInput({ runId: id, workDir }).input,
      cancelController: new AbortController(),
      isUserCancelled: () => false,
      streamedAgentMessageIds: new Set(),
      hasUnkeyedAgentDelta: false,
      fileChangePathsByItemId: new Map(),
      settled: false,
      settle: () => {},
    });
    const events: Array<string> = [];
    const rA = await router.beginTurnStart("thr-lock", makeCtrl("a"), new AbortController().signal);
    assert.isNotNull(rA);
    events.push("enter-a");
    let overlap = false;
    let activeCount = 1;
    const waiterB = router
      .beginTurnStart("thr-lock", makeCtrl("b"), new AbortController().signal)
      .then(async (release) => {
        assert.isNotNull(release);
        if (activeCount !== 0) overlap = true;
        activeCount += 1;
        events.push("enter-b");
        await new Promise((r) => setTimeout(r, 15));
        activeCount -= 1;
        events.push("exit-b");
        release();
      });
    const waiterC = router
      .beginTurnStart("thr-lock", makeCtrl("c"), new AbortController().signal)
      .then(async (release) => {
        assert.isNotNull(release);
        if (activeCount !== 0) overlap = true;
        activeCount += 1;
        events.push("enter-c");
        await new Promise((r) => setTimeout(r, 15));
        activeCount -= 1;
        events.push("exit-c");
        release();
      });
    activeCount -= 1;
    events.push("exit-a");
    rA();
    await Promise.all([waiterB, waiterC]);
    assert.isFalse(overlap, "concurrent beginTurnStart waiters must never overlap");
    assert.deepStrictEqual(events, ["enter-a", "exit-a", "enter-b", "exit-b", "enter-c", "exit-c"]);

    // 4. `maxTotalBytes` fails closed when aggregate stdout across small lines exceeds budget.
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let closedReason = "";
    const boundedTransport = createJsonRpcTransport({
      stdin,
      stdout,
      maxTotalBytes: 40,
      onClose: (reason) => {
        closedReason = reason;
      },
    });
    stdout.write('{"jsonrpc":"2.0","method":"a"}\n');
    stdout.write('{"jsonrpc":"2.0","method":"b"}\n');
    assert.isTrue(boundedTransport.isClosed());
    assert.strictEqual(closedReason, "stdout_limit_exceeded");

    // 5. Cancel before `turn/start` responds + subsequent `turn/start` timeout MUST retire the
    //    pooled daemon so an untracked cancelled turn cannot keep running on a shared server.
    let timeoutSpawnCount = 0;
    let firstTimeoutServer: MockCodexRpcServer | undefined;
    let sawFirstTurnStart = false;
    const timeoutAdapter = makeCodexAdapter({
      discoveryDeps: readyCodexDeps(),
      rpcTimeoutMillis: 80,
      spawnServer: async () => {
        timeoutSpawnCount += 1;
        const idx = timeoutSpawnCount;
        const srv = makeMockCodexRpcServer((msg, send) => {
          if (msg.method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (msg.method === "thread/start") {
            send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: `thr-to-${idx}` } } });
          } else if (msg.method === "turn/start") {
            if (idx === 1) {
              // Never respond so the post-cancel turn/start hits rpcTimeoutMillis.
              sawFirstTurnStart = true;
            } else {
              send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: `turn-to-${idx}` } } });
              queueMicrotask(() => {
                send({
                  jsonrpc: "2.0",
                  method: "turn/completed",
                  params: {
                    threadId: `thr-to-${idx}`,
                    turn: { id: `turn-to-${idx}`, status: "completed" },
                  },
                });
              });
            }
          }
        });
        if (idx === 1) {
          firstTimeoutServer = srv;
        }
        return srv;
      },
    });
    try {
      let cancelledTerm = "";
      const rTo1 = makeInput({
        runId: "to-1",
        workDir,
        onTerminal: (s) => (cancelledTerm = s),
      });
      const hTo1 = await timeoutAdapter.startRun(rTo1.input);
      await waitFor(() => sawFirstTurnStart);
      rTo1.ac.abort("user_stop");
      await hTo1.done;
      assert.strictEqual(cancelledTerm, "cancelled");
      await waitFor(() => firstTimeoutServer?.getTerminated() === true);

      let freshTerm = "";
      const rTo2 = makeInput({
        runId: "to-2",
        workDir,
        onTerminal: (s) => (freshTerm = s),
      });
      await (
        await timeoutAdapter.startRun(rTo2.input)
      ).done;
      assert.strictEqual(freshTerm, "completed");
      assert.strictEqual(
        timeoutSpawnCount,
        2,
        "next turn must spawn a fresh daemon after cancelled turn/start timed out",
      );
    } finally {
      timeoutAdapter.dispose?.(200);
    }
  });
});
