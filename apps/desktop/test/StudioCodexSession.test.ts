import { RunnerToMainEnvelope } from "@zeke/shared";
import { Schema } from "effect";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterEach, assert, describe, it } from "vitest";
import { isRecord } from "../src/runner/adapters/adapterUtils.ts";
import { makeCodexAdapter } from "../src/runner/adapters/codexAdapter.ts";
import { makeCredentialLock } from "../src/runner/adapters/credentialLock.ts";
import type { HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { isProcessGroupAlive } from "../src/runner/ProcessHost.ts";
import {
  chatgptAccount,
  codexSignedOutAccount,
  makeCodexRunInput as makeBaseInput,
  makeMockCodexRpcServer as makeMockRpcServer,
  makeReadyCodexDeps,
  setUpFakeCodexCli,
  writeExecutableNodeScript as writeExecutableScript,
} from "./studioCodexTestHelpers.ts";
import {
  cleanupTempDirs,
  makeDirectRuntimeHarness,
  makeTempDir,
  waitFor,
} from "./studioRunnerTestHelpers.ts";

afterEach(() => {
  cleanupTempDirs();
});

describe("Codex Session Resume Fallback, Auth Expiry & RunnerRuntime Conformance", () => {
  it("falls back to fresh thread with fallbackPrompt + fresh providerSessionId on missing thread, but never masks auth errors", async () => {
    const workDir = makeTempDir("zeke-codex-resume-");
    let resumeMode: "missing" | "auth_error" = "missing";
    const receivedPrompts: Array<string> = [];
    let threadStartCalls = 0;

    const adapter = makeCodexAdapter({
      discoveryDeps: makeReadyCodexDeps(),
      spawnServer: async () =>
        makeMockRpcServer((msg, send) => {
          const method = typeof msg.method === "string" ? msg.method : "";
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (method === "thread/resume") {
            send({
              jsonrpc: "2.0",
              id: msg.id,
              error:
                resumeMode === "missing"
                  ? { code: -32000, message: "Thread not found" }
                  : { code: -32000, message: "401 Unauthorized: login required" },
            });
          } else if (method === "thread/start") {
            threadStartCalls += 1;
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: { thread: { id: `fresh-thread-${threadStartCalls}` } },
            });
          } else if (method === "turn/start") {
            const params = isRecord(msg.params) ? msg.params : {};
            const inputs = Array.isArray(params.input) ? params.input : [];
            const first =
              isRecord(inputs[0]) && typeof inputs[0].text === "string" ? inputs[0].text : "";
            receivedPrompts.push(first);
            send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-fb" } } });
            send({
              jsonrpc: "2.0",
              method: "item/agentMessage/delta",
              params: { threadId: params.threadId, turnId: "turn-fb", delta: "Recovered!" },
            });
            send({
              jsonrpc: "2.0",
              method: "turn/completed",
              params: { threadId: params.threadId, turn: { id: "turn-fb", status: "completed" } },
            });
          }
        }),
    });

    const bound: Array<{ readonly providerSessionId: string; readonly nativeSessionRef: string }> =
      [];
    let text = "";
    const handle1 = await adapter.startRun(
      makeBaseInput({
        runId: "run-resume-fb",
        workDir,
        prompt: "Follow-up prompt",
        fallbackPrompt: "Full conversation handoff prompt",
        providerSessionId: "old-session-id",
        nativeSessionRef: "deleted-thread",
        onDelta: (d) => {
          text += d;
        },
        onBound: (info) => bound.push(info),
      }),
    );
    await handle1.done;

    assert.strictEqual(text, "Recovered!");
    assert.deepStrictEqual(receivedPrompts, ["Full conversation handoff prompt"]);
    assert.lengthOf(bound, 1);
    assert.strictEqual(bound[0]?.nativeSessionRef, "fresh-thread-1");
    assert.notStrictEqual(
      bound[0]?.providerSessionId,
      "old-session-id",
      "must mint a fresh providerSessionId on fresh-session fallback",
    );

    // Auth error on thread/resume must NOT fall back to thread/start!
    resumeMode = "auth_error";
    let terminal: { readonly status: string; readonly errorCode?: string | null } | undefined;
    const handle2 = await adapter.startRun(
      makeBaseInput({
        runId: "run-resume-auth",
        workDir,
        prompt: "Next prompt",
        fallbackPrompt: "Should not be used",
        providerSessionId: "old-session-id",
        nativeSessionRef: "existing-thread",
        onTerminal: (info) => {
          terminal = info;
        },
      }),
    );
    await handle2.done;

    assert.strictEqual(threadStartCalls, 1, "auth error must NOT trigger thread/start fallback");
    assert.strictEqual(terminal?.status, "failed");
    assert.strictEqual(terminal?.errorCode, "provider_signed_out");
    adapter.dispose?.();
  });

  it("handles expired login cleanly by invalidating capability prober and emitting structured provider_signed_out", async () => {
    const workDir = makeTempDir("zeke-codex-auth-");
    let signedIn = true;
    const adapter = makeCodexAdapter({
      discoveryDeps: makeReadyCodexDeps({
        account: () => (signedIn ? chatgptAccount(null) : codexSignedOutAccount),
      }),
      spawnServer: async () =>
        makeMockRpcServer((msg, send) => {
          const method = typeof msg.method === "string" ? msg.method : "";
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (method === "thread/start") {
            send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-auth" } } });
          } else if (method === "turn/start") {
            send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-auth" } } });
            send({
              jsonrpc: "2.0",
              method: "turn/completed",
              params: {
                threadId: "thr-auth",
                turn: {
                  id: "turn-auth",
                  status: "failed",
                  error: { message: "Session token expired", codexErrorInfo: "unauthorized" },
                },
              },
            });
          }
        }),
    });

    let terminal1: { readonly status: string; readonly errorCode?: string | null } | undefined;
    const h1 = await adapter.startRun(
      makeBaseInput({
        runId: "run-auth-1",
        workDir,
        onTerminal: (info) => {
          terminal1 = info;
        },
      }),
    );
    await h1.done;
    assert.strictEqual(terminal1?.status, "failed");
    assert.strictEqual(terminal1?.errorCode, "provider_signed_out");

    // Because failure invalidated the ready capability cache, the next turn immediately re-probes and fails with provider_signed_out.
    signedIn = false;
    let terminal2: { readonly status: string; readonly errorCode?: string | null } | undefined;
    const h2 = await adapter.startRun(
      makeBaseInput({
        runId: "run-auth-2",
        workDir,
        onTerminal: (info) => {
          terminal2 = info;
        },
      }),
    );
    await h2.done;
    assert.strictEqual(terminal2?.status, "failed");
    assert.strictEqual(terminal2?.errorCode, "provider_signed_out");
    adapter.dispose?.();
  });

  it("spawns one codex app-server for a first turn and none for a warm one, then rechecks after the TTL", async () => {
    const dir = makeTempDir("zeke-codex-warm-");
    const fake = setUpFakeCodexCli(dir, chatgptAccount("a@example.com"));
    const run = async (adapter: HarnessAdapter, nativeSessionRef: string | null = null) => {
      const bound: Array<string> = [];
      const ended: Array<{ readonly status: string; readonly errorCode?: string | null }> = [];
      const handle = await adapter.startRun(
        makeBaseInput({
          workDir: dir,
          nativeSessionRef,
          onBound: (info) => bound.push(info.nativeSessionRef),
          onTerminal: (info) => ended.push(info),
        }),
      );
      await handle.done;
      return { thread: bound[0] ?? null, ...ended[0] };
    };

    const warm = makeCodexAdapter({ discoveryDeps: fake.deps });
    const expiring = makeCodexAdapter({ discoveryDeps: fake.deps, readyTtlMillis: 0 });
    try {
      const first = await run(warm);
      assert.strictEqual(first.status, "completed");
      assert.lengthOf(fake.serverPids(), 1);
      const startsAfterFirst = fake.calls().filter(({ call }) => call.startsWith("start ")).length;
      assert.strictEqual((await run(warm, first.thread)).status, "completed");
      assert.strictEqual(
        fake.calls().filter(({ call }) => call.startsWith("start ")).length,
        startsAfterFirst,
        "a warm turn starts no process at all",
      );
      assert.lengthOf(
        fake.calls().filter(({ call }) => call === "account/read"),
        1,
      );

      // Past the TTL only a fresh process can see that another account signed in.
      const owned = await run(expiring);
      assert.lengthOf(fake.serverPids(), 2);
      fake.setAccount(chatgptAccount("b@example.com"));
      const switched = await run(expiring, owned.thread);
      assert.strictEqual(switched.errorCode, "codex_session_retired");
      assert.lengthOf(fake.serverPids(), 3);
      assert.strictEqual((await run(expiring)).status, "completed");
      fake.setAccount(codexSignedOutAccount);
      assert.strictEqual((await run(expiring)).errorCode, "provider_signed_out");
    } finally {
      warm.dispose?.(50);
      expiring.dispose?.(50);
    }
    await waitFor(() => fake.serverPids().every((pid) => !isProcessGroupAlive(pid)));
  });

  it("refuses a first turn, and keeps no daemon, when Codex is signed out or not the account just checked", async () => {
    const dir = makeTempDir("zeke-codex-cold-");
    const fake = setUpFakeCodexCli(dir, codexSignedOutAccount);
    const adapter = makeCodexAdapter({ discoveryDeps: fake.deps });
    const run = async () => {
      let ended: { readonly status: string; readonly errorCode?: string | null } | undefined;
      const handle = await adapter.startRun(
        makeBaseInput({
          workDir: dir,
          onTerminal: (info) => {
            ended = info;
          },
        }),
      );
      await handle.done;
      return ended;
    };
    try {
      assert.strictEqual((await run())?.errorCode, "provider_signed_out");
      await waitFor(() => fake.serverPids().every((pid) => !isProcessGroupAlive(pid)));

      // Checked as A and cached; the login changes before the first turn's daemon starts.
      fake.setAccount(chatgptAccount("a@example.com"));
      assert.strictEqual((await adapter.probeCapability()).status, "ready");
      fake.setAccount(chatgptAccount("b@example.com"));
      assert.strictEqual((await run())?.errorCode, "codex_session_retired");
      fake.setAccount(codexSignedOutAccount);
      assert.strictEqual((await run())?.errorCode, "provider_signed_out");
      assert.isFalse(fake.calls().some(({ call }) => call.startsWith("thread/")));

      fake.setAccount(chatgptAccount("b@example.com"));
      assert.strictEqual((await run())?.status, "completed");
    } finally {
      adapter.dispose?.(50);
    }
    await waitFor(() => fake.serverPids().every((pid) => !isProcessGroupAlive(pid)));
  });

  it("cancels at once while Codex is still answering account/read, cold or warm", async () => {
    const dir = makeTempDir("zeke-codex-cancel-");
    const fake = setUpFakeCodexCli(dir, chatgptAccount("a@example.com"));
    const reads = () => fake.calls().filter(({ call }) => call === "account/read").length;
    const cancelDuringAccountRead = async (adapter: HarnessAdapter) => {
      const abort = new AbortController();
      const before = reads();
      let status: string | undefined;
      const starting = adapter.startRun(
        makeBaseInput({
          workDir: dir,
          abortSignal: abort.signal,
          onTerminal: (info) => {
            status = info.status;
          },
        }),
      );
      await waitFor(() => reads() > before);
      const cancelledAt = Date.now();
      abort.abort("user_cancelled");
      await (
        await starting
      ).done;
      assert.strictEqual(status, "cancelled");
      assert.isBelow(Date.now() - cancelledAt, 2_000, "must not wait out the 10s account probe");
    };

    const warm = makeCodexAdapter({ discoveryDeps: fake.deps, readyTtlMillis: 0 });
    const cold = makeCodexAdapter({ discoveryDeps: fake.deps });
    try {
      await (
        await warm.startRun(makeBaseInput({ workDir: dir }))
      ).done;
      const [pooled] = fake.serverPids();
      fake.setAccount("hang");
      await cancelDuringAccountRead(warm);
      // Only the throwaway probe dies: the daemon other chats share stays up.
      const probe = fake.serverPids()[1]!;
      await waitFor(() => !isProcessGroupAlive(probe));
      assert.isTrue(isProcessGroupAlive(pooled!));
      await cancelDuringAccountRead(cold);
    } finally {
      warm.dispose?.(50);
      cold.dispose?.(50);
    }
    await waitFor(() => fake.serverPids().every((pid) => !isProcessGroupAlive(pid)));
  });

  it("runs a real OS pooled codex app-server through startRunnerRuntime with schema-valid frames, cancel, and 0 surviving PGIDs", async () => {
    const dir = makeTempDir("zeke-codex-rt-");
    const workDir = path.join(dir, "work");
    mkdirSync(workDir, { recursive: true });
    const mockCodexBin = writeExecutableScript(
      dir,
      "codex",
      `
      let buf = "";
      let turnSeq = 0;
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
              send({ jsonrpc: "2.0", id: m.id, result: { serverInfo: { name: "mock-codex" } } });
            } else if (m.method === "thread/start") {
              send({ jsonrpc: "2.0", id: m.id, result: { thread: { id: "real-thread-1" } } });
            } else if (m.method === "thread/resume") {
              send({ jsonrpc: "2.0", id: m.id, result: { thread: { id: m.params.threadId } } });
            } else if (m.method === "turn/start") {
              turnSeq += 1;
              const turnId = "real-turn-" + turnSeq;
              const text = m.params.input?.[0]?.text ?? "";
              send({ jsonrpc: "2.0", id: m.id, result: { turn: { id: turnId } } });
              if (text === "HANG_FOR_CANCEL") {
                send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: m.params.threadId, turnId, delta: "Working..." } });
              } else {
                send({ jsonrpc: "2.0", method: "turn/plan/updated", params: { threadId: m.params.threadId, turnId, plan: [{ step: "Answer user", status: "in_progress" }] } });
                send({ jsonrpc: "2.0", method: "item/started", params: { threadId: m.params.threadId, turnId, item: { id: "cmd-1", type: "commandExecution", command: "echo hi" } } });
                send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: m.params.threadId, turnId, item: { id: "cmd-1", type: "commandExecution", command: "echo hi", exitCode: 0 } } });
                send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: m.params.threadId, turnId, delta: "Reply:" + text } });
                send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: m.params.threadId, turn: { id: turnId, status: "completed" } } });
              }
            } else if (m.method === "turn/interrupt") {
              send({ jsonrpc: "2.0", id: m.id, result: {} });
              send({
                jsonrpc: "2.0",
                method: "turn/completed",
                params: { threadId: m.params.threadId, turn: { id: m.params.turnId, status: "interrupted" } },
              });
            }
          }
          nl = buf.indexOf("\\n");
        }
      });
      `,
    );

    const codexAdapter = makeCodexAdapter({
      credentialLock: makeCredentialLock(),
      discoveryDeps: makeReadyCodexDeps({ binaryPath: mockCodexBin }),
    });

    const spawnedPgids: Array<number> = [];
    const harness = makeDirectRuntimeHarness({
      adapters: [codexAdapter],
      coalesceMillis: 5,
      onOutbound: (env, sendMain) => {
        assert.isTrue(Schema.is(RunnerToMainEnvelope)(env));
        if (env.payload["_tag"] === "ChildRegistered") {
          spawnedPgids.push(env.payload.pgid);
          sendMain(
            {
              _tag: "ChildRegisteredAck",
              runId: env.payload.runId,
              pgid: env.payload.pgid,
            },
            100 + spawnedPgids.length,
          );
        }
      },
    });

    harness.sendMain(
      {
        _tag: "Initialize",
        limits: {
          maxInFlightBytesPerRun: 1024 * 1024,
          maxInFlightBytesGlobal: 4 * 1024 * 1024,
          controlReserveBytes: 64 * 1024,
        },
      },
      1,
    );
    await waitFor(() => harness.outbound.some((e) => e.payload["_tag"] === "Ready"));

    // Turn 1: fresh thread
    harness.sendMain(
      {
        _tag: "StartRun",
        runId: "rt-codex-1",
        chatId: "chat-rt",
        prompt: "one",
        fallbackPrompt: null,
        workDir,
        protectedRoots: [dir],
        inputsDir: null,
        attachments: [],
        target: {
          providerInstanceId: "codex:default",
          provider: "codex",
          model: "gpt-6.3-astra",
          options: { permissionMode: "supervised", reasoningEffort: "medium" },
        },
        providerSessionId: null,
        nativeSessionRef: null,
        resumeGeneration: 0,
      },
      2,
    );
    await waitFor(() =>
      harness.outbound.some(
        (e) => e.payload["_tag"] === "RunTerminal" && e.payload.runId === "rt-codex-1",
      ),
    );

    // Turn 2: cancel mid-turn via CancelRun (must interrupt without killing shared daemon!)
    harness.sendMain(
      {
        _tag: "StartRun",
        runId: "rt-codex-cancel",
        chatId: "chat-rt",
        prompt: "HANG_FOR_CANCEL",
        fallbackPrompt: null,
        workDir,
        protectedRoots: [dir],
        inputsDir: null,
        attachments: [],
        target: {
          providerInstanceId: "codex:default",
          provider: "codex",
          model: "gpt-6.3-astra",
          options: { permissionMode: "supervised", reasoningEffort: "medium" },
        },
        providerSessionId: null,
        nativeSessionRef: "real-thread-1",
        resumeGeneration: 0,
      },
      3,
    );
    await waitFor(() =>
      harness.outbound.some(
        (e) => e.payload["_tag"] === "TextDelta" && e.payload.runId === "rt-codex-cancel",
      ),
    );
    harness.sendMain({ _tag: "CancelRun", runId: "rt-codex-cancel", reason: "user_stop" }, 4);
    await waitFor(() =>
      harness.outbound.some(
        (e) =>
          e.payload["_tag"] === "RunTerminal" &&
          e.payload.runId === "rt-codex-cancel" &&
          e.payload.status === "cancelled",
      ),
    );

    // Turn 3: resumes same thread on the SAME pooled OS daemon!
    harness.sendMain(
      {
        _tag: "StartRun",
        runId: "rt-codex-2",
        chatId: "chat-rt",
        prompt: "two",
        fallbackPrompt: null,
        workDir,
        protectedRoots: [dir],
        inputsDir: null,
        attachments: [],
        target: {
          providerInstanceId: "codex:default",
          provider: "codex",
          model: "gpt-6.3-astra",
          options: { permissionMode: "supervised", reasoningEffort: "medium" },
        },
        providerSessionId: null,
        nativeSessionRef: "real-thread-1",
        resumeGeneration: 0,
      },
      5,
    );
    await waitFor(() =>
      harness.outbound.some(
        (e) =>
          e.payload["_tag"] === "RunTerminal" &&
          e.payload.runId === "rt-codex-2" &&
          e.payload.status === "completed",
      ),
    );

    const codexSpawns = harness.outbound.filter(
      (e) => e.payload["_tag"] === "ChildRegistered" && e.payload.runId.startsWith("codex-server-"),
    );
    assert.lengthOf(codexSpawns, 1, "all 3 turns must share ONE pooled codex app-server daemon");

    await harness.runtime.stop();
    await waitFor(() => spawnedPgids.every((pgid) => !isProcessGroupAlive(pgid)));
    assert.isTrue(spawnedPgids.every((pgid) => !isProcessGroupAlive(pgid)));
  });
});
