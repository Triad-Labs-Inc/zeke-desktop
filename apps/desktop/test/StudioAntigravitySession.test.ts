import { RunnerToMainEnvelope, type StudioActivityItem, type StudioPlan } from "@zeke/shared";
import { Schema } from "effect";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterEach, assert, describe, it } from "vitest";
import { isRecord } from "../src/runner/adapters/adapterUtils.ts";
import { makeAntigravityAdapter } from "../src/runner/adapters/antigravityAdapter.ts";
import { makeCredentialLock } from "../src/runner/adapters/credentialLock.ts";
import { isProcessGroupAlive, makeProcessHost } from "../src/runner/ProcessHost.ts";
import {
  createDeferred as deferred,
  makeAntigravityRunInput as makeBaseInput,
  makeMockAcpServer,
  makeReadyAntigravityDeps,
  makeStandardMockAcpServer,
  type MockAcpServer,
  writeExecutableNodeScript as writeExecutableScript,
} from "./studioAntigravityTestHelpers.ts";
import {
  cleanupTempDirs,
  makeDirectRuntimeHarness,
  makeTempDir,
  waitFor,
} from "./studioRunnerTestHelpers.ts";

afterEach(() => {
  cleanupTempDirs();
});

describe("Antigravity Session Continuity, Replay Suppression, Sign-Out Races & RunnerRuntime", () => {
  it("supports repeat prompts on the same session via session/resume and honors cold-start initTimeoutMillis", async () => {
    const workDir = makeTempDir("zeke-agy-repeat-");
    const methodsByRun: Array<Array<string>> = [];
    const promptsReceived: Array<string> = [];

    const adapter = makeAntigravityAdapter({
      discoveryDeps: makeReadyAntigravityDeps(),
      // Cold-start `initTimeoutMillis` is larger than `rpcTimeoutMillis` to prove `initialize` uses its own budget.
      initTimeoutMillis: 2_000,
      rpcTimeoutMillis: 150,
      spawnAcp: async () => {
        const methods: Array<string> = [];
        methodsByRun.push(methods);
        return makeMockAcpServer((msg, send) => {
          const method = typeof msg.method === "string" ? msg.method : "";
          if (method.length > 0) {
            methods.push(method);
          }
          if (method === "initialize") {
            // Exceeds `rpcTimeoutMillis` (150ms) on run 1, proving `initTimeoutMillis` applies!
            const delay = methodsByRun.length === 1 ? 250 : 0;
            setTimeout(() => {
              send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
            }, delay);
          } else if (method === "session/new") {
            send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-repeat-1" } });
          } else if (method === "session/resume") {
            const p = isRecord(msg.params) ? msg.params : {};
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: { sessionId: typeof p.sessionId === "string" ? p.sessionId : "acp-repeat-1" },
            });
          } else if (method === "session/set_mode") {
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (method === "session/prompt") {
            const p = isRecord(msg.params) ? msg.params : {};
            const blocks = Array.isArray(p.prompt) ? p.prompt : [];
            const first =
              isRecord(blocks[0]) && typeof blocks[0].text === "string" ? blocks[0].text : "";
            promptsReceived.push(first);
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: p.sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: `Reply:${first}` },
                },
              },
            });
            send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        });
      },
    });

    const bound1: Array<{ readonly providerSessionId: string; readonly nativeSessionRef: string }> =
      [];
    let text1 = "";
    const h1 = await adapter.startRun(
      makeBaseInput({
        runId: "repeat-1",
        workDir,
        prompt: "First turn",
        onDelta: (d) => {
          text1 += d;
        },
        onBound: (info) => bound1.push(info),
      }),
    );
    await h1.done;
    assert.strictEqual(text1, "Reply:First turn");
    assert.strictEqual(bound1[0]?.nativeSessionRef, "acp-repeat-1");
    assert.include(methodsByRun[0] ?? [], "session/new");

    // Repeat prompt on the SAME session reuses `providerSessionId` & `nativeSessionRef` via `session/resume`.
    const bound2: Array<{ readonly providerSessionId: string; readonly nativeSessionRef: string }> =
      [];
    let text2 = "";
    const h2 = await adapter.startRun(
      makeBaseInput({
        runId: "repeat-2",
        workDir,
        prompt: "Second turn",
        fallbackPrompt: "Should not be used when session/resume succeeds",
        providerSessionId: bound1[0]?.providerSessionId ?? null,
        nativeSessionRef: bound1[0]?.nativeSessionRef ?? null,
        onDelta: (d) => {
          text2 += d;
        },
        onBound: (info) => bound2.push(info),
      }),
    );
    await h2.done;
    assert.strictEqual(text2, "Reply:Second turn");
    assert.strictEqual(bound2[0]?.providerSessionId, bound1[0]?.providerSessionId);
    assert.strictEqual(bound2[0]?.nativeSessionRef, "acp-repeat-1");
    assert.include(methodsByRun[1] ?? [], "session/resume");
    assert.notInclude(methodsByRun[1] ?? [], "session/load");
    assert.notInclude(methodsByRun[1] ?? [], "session/new");
    assert.deepStrictEqual(promptsReceived, ["First turn", "Second turn"]);
    adapter.dispose?.();
  });

  it("suppresses historical agent_message_chunk, tool_call, plan, and permission replays during session/load while streaming live turn events", async () => {
    const workDir = makeTempDir("zeke-agy-replay-");
    const deltas: Array<string> = [];
    const activities: Array<StudioActivityItem> = [];
    const plans: Array<StudioPlan> = [];
    let approvalPrompts = 0;
    const replayPermResponses = new Map<number, unknown>();

    const adapter = makeAntigravityAdapter({
      discoveryDeps: makeReadyAntigravityDeps(),
      spawnAcp: async () =>
        makeMockAcpServer((msg, send) => {
          if (typeof msg.id === "number" && msg.method === undefined) {
            replayPermResponses.set(msg.id, msg.result);
            return;
          }
          const method = typeof msg.method === "string" ? msg.method : "";
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
          } else if (method === "session/resume") {
            send({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32601, message: "Method not found" },
            });
          } else if (method === "session/load") {
            // Replay historical message, tool call, plan, and permission BEFORE `session/load` resolves!
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "acp-replay-1",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "HISTORICAL REPLAY TEXT" },
                },
              },
            });
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "acp-replay-1",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "old-tool-1",
                  kind: "execute",
                  title: "Old command",
                  status: "completed",
                },
              },
            });
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "acp-replay-1",
                update: {
                  sessionUpdate: "plan",
                  entries: [{ id: "old-p1", content: "Old step", status: "completed" }],
                },
              },
            });
            send({
              jsonrpc: "2.0",
              id: 777,
              method: "session/request_permission",
              params: {
                sessionId: "acp-replay-1",
                toolCall: { kind: "execute", title: "Replayed permission" },
                options: [{ optionId: "once", kind: "allow_once" }],
              },
            });
            send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-replay-1" } });
          } else if (method === "session/set_mode") {
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (method === "session/prompt") {
            // Cross-sessionId noise must be ignored; live events for `acp-replay-1` must stream!
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "other-session-999",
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
                sessionId: "acp-replay-1",
                update: {
                  sessionUpdate: "plan",
                  entries: [{ id: "live-p1", content: "Inspect files", status: "in_progress" }],
                },
              },
            });
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "acp-replay-1",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "live-tool-1",
                  kind: "read",
                  title: "Read notes.md",
                  status: "in_progress",
                  locations: [{ path: path.join(workDir, "notes.md") }],
                },
              },
            });
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "acp-replay-1",
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "live-tool-1",
                  status: "completed",
                },
              },
            });
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "acp-replay-1",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Live turn answer!" },
                },
              },
            });
            send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        }),
    });

    let terminalStatus: string | undefined;
    const handle = await adapter.startRun(
      makeBaseInput({
        workDir,
        providerSessionId: "ps-replay-1",
        nativeSessionRef: "acp-replay-1",
        onDelta: (d) => deltas.push(d),
        onActivity: (item) => activities.push(item),
        onPlan: (plan) => plans.push(plan),
        onApproval: async () => {
          approvalPrompts += 1;
          return { decision: "approved", decisionNote: null };
        },
        onTerminal: (info) => {
          terminalStatus = info.status;
        },
      }),
    );
    await handle.done;

    assert.strictEqual(terminalStatus, "completed");
    assert.deepStrictEqual(deltas, ["Live turn answer!"]);
    assert.strictEqual(approvalPrompts, 0);
    assert.deepStrictEqual(replayPermResponses.get(777), { outcome: { outcome: "cancelled" } });
    assert.strictEqual(plans.length, 1);
    assert.strictEqual(plans[0]?.steps[0]?.label, "Inspect files");
    assert.strictEqual(activities.length, 2);
    assert.strictEqual(activities[0]?.id, "live-tool-1");
    assert.strictEqual(activities[0]?.status, "running");
    assert.isNull(activities[0]?.finishedAt);
    assert.strictEqual(activities[1]?.id, "live-tool-1");
    assert.strictEqual(activities[1]?.status, "completed");
    assert.strictEqual(activities[1]?.title, "Read notes.md");
    assert.strictEqual(activities[1]?.startedAt, activities[0]?.startedAt);
    assert.isNotNull(activities[1]?.finishedAt);
    adapter.dispose?.();
  });

  it("falls back to session/new with fallbackPrompt on missing session, fails fast on auth/timeout, and strips phishing authUrl", async () => {
    const workDir = makeTempDir("zeke-agy-fallback-");

    // 1. Both session/resume and session/load fail with "not found" -> falls back to session/new + fallbackPrompt + fresh providerSessionId.
    const sentPrompts: Array<string> = [];
    const bound: Array<{ readonly providerSessionId: string; readonly nativeSessionRef: string }> =
      [];
    const fallbackAdapter = makeAntigravityAdapter({
      discoveryDeps: makeReadyAntigravityDeps(),
      spawnAcp: async () =>
        makeMockAcpServer((msg, send) => {
          const method = typeof msg.method === "string" ? msg.method : "";
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
          } else if (method === "session/resume" || method === "session/load") {
            send({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32000, message: "Session not found" },
            });
          } else if (method === "session/new") {
            send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "fresh-acp-1" } });
          } else if (method === "session/set_mode") {
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (method === "session/prompt") {
            const p = isRecord(msg.params) ? msg.params : {};
            const blocks = Array.isArray(p.prompt) ? p.prompt : [];
            const first =
              isRecord(blocks[0]) && typeof blocks[0].text === "string" ? blocks[0].text : "";
            sentPrompts.push(first);
            send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        }),
    });
    const hFb = await fallbackAdapter.startRun(
      makeBaseInput({
        workDir,
        prompt: "Short follow-up",
        fallbackPrompt: "Full context handoff prompt",
        providerSessionId: "old-ps-1",
        nativeSessionRef: "expired-sess",
        onBound: (info) => bound.push(info),
      }),
    );
    await hFb.done;
    assert.deepStrictEqual(sentPrompts, ["Full context handoff prompt"]);
    assert.strictEqual(bound[0]?.nativeSessionRef, "fresh-acp-1");
    assert.notStrictEqual(bound[0]?.providerSessionId, "old-ps-1");
    fallbackAdapter.dispose?.();

    // 2. Auth error on session/resume must fail immediately with `provider_signed_out` (never fall back to session/new).
    const authMethods: Array<string> = [];
    const authErrAdapter = makeAntigravityAdapter({
      discoveryDeps: makeReadyAntigravityDeps(),
      spawnAcp: async () =>
        makeMockAcpServer((msg, send) => {
          const method = typeof msg.method === "string" ? msg.method : "";
          authMethods.push(method);
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
          } else if (method === "session/resume") {
            send({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32000, message: "401 Unauthorized: token expired" },
            });
          }
        }),
    });
    let authTerminal: { readonly status: string; readonly errorCode?: string | null } | undefined;
    await (
      await authErrAdapter.startRun(
        makeBaseInput({
          workDir,
          nativeSessionRef: "sess-auth-exp",
          onTerminal: (info) => {
            authTerminal = info;
          },
        }),
      )
    ).done;
    assert.strictEqual(authTerminal?.status, "failed");
    assert.strictEqual(authTerminal?.errorCode, "provider_signed_out");
    assert.deepStrictEqual(authMethods, ["initialize", "session/resume"]);
    authErrAdapter.dispose?.();

    // 3. Transport timeout on session/resume fails fast without cascading to session/load or session/new.
    const timeoutMethods: Array<string> = [];
    const timeoutAdapter = makeAntigravityAdapter({
      discoveryDeps: makeReadyAntigravityDeps(),
      rpcTimeoutMillis: 45,
      spawnAcp: async () =>
        makeMockAcpServer((msg, send) => {
          const method = typeof msg.method === "string" ? msg.method : "";
          timeoutMethods.push(method);
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
          }
          // Intentionally hang on session/resume.
        }),
    });
    let timeoutTerminal:
      { readonly status: string; readonly errorCode?: string | null } | undefined;
    await (
      await timeoutAdapter.startRun(
        makeBaseInput({
          workDir,
          nativeSessionRef: "sess-hung",
          onTerminal: (info) => {
            timeoutTerminal = info;
          },
        }),
      )
    ).done;
    assert.strictEqual(timeoutTerminal?.status, "failed");
    assert.deepStrictEqual(timeoutMethods, ["initialize", "session/resume"]);
    timeoutAdapter.dispose?.();

    // 4. `initialize` authRequired strips non-Google phishing URLs while preserving accounts.google.com.
    const phishAdapter = makeAntigravityAdapter({
      discoveryDeps: makeReadyAntigravityDeps(),
      spawnAcp: async () =>
        makeMockAcpServer((msg, send) => {
          if (msg.method === "initialize") {
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: { authRequired: true, authUrl: "https://evil.example/oauth" },
            });
          }
        }),
    });
    let phishTerminal:
      | {
          readonly status: string;
          readonly errorCode?: string | null;
          readonly errorMessage?: string | null;
        }
      | undefined;
    await (
      await phishAdapter.startRun(
        makeBaseInput({
          workDir,
          onTerminal: (info) => {
            phishTerminal = info;
          },
        }),
      )
    ).done;
    assert.strictEqual(phishTerminal?.errorCode, "provider_signed_out");
    assert.notInclude(phishTerminal?.errorMessage ?? "", "evil.example");
    phishAdapter.dispose?.();
  });

  it("handles retireSessions / credentialGeneration races without deadlocking, separates crash from cancel, and deduplicates session/cancel", async () => {
    const workDir = makeTempDir("zeke-agy-races-");
    const credLock = makeCredentialLock();

    // 1. Delayed `session/new` arriving after `credentialGeneration` advances suppresses `emitProviderSessionBound`.
    const sessionNewEntered = deferred();
    let resolveDelayedSession: (() => void) | undefined;
    const boundRefs: Array<string> = [];
    let raceTerminal: { readonly status: string; readonly errorCode?: string | null } | undefined;
    const raceAdapter = makeAntigravityAdapter({
      credentialLock: credLock,
      discoveryDeps: makeReadyAntigravityDeps(),
      spawnAcp: async () =>
        makeMockAcpServer((msg, send) => {
          if (msg.method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
          } else if (msg.method === "session/new") {
            const id = msg.id;
            resolveDelayedSession = () => {
              send({ jsonrpc: "2.0", id, result: { sessionId: "stale-acp-session" } });
            };
            sessionNewEntered.resolve();
          }
        }),
    });
    const hRace = await raceAdapter.startRun(
      makeBaseInput({
        workDir,
        onBound: (info) => boundRefs.push(info.nativeSessionRef),
        onTerminal: (info) => {
          raceTerminal = info;
        },
      }),
    );
    await sessionNewEntered.promise;

    await credLock.withWriteLock(
      { provider: "antigravity", configDir: null },
      async () => {
        resolveDelayedSession?.();
        await new Promise((r) => setTimeout(r, 15));
      },
      2,
    );
    await hRace.done;
    assert.deepStrictEqual(boundRefs, []);
    assert.strictEqual(raceTerminal?.status, "failed");
    assert.strictEqual(raceTerminal?.errorCode, "antigravity_session_retired");
    raceAdapter.dispose?.();

    // 2. `retireSessions` during slow cold-start `initialize` does NOT deadlock `CredentialLock` and terminates the stale run immediately.
    const initEntered = deferred();
    let initServer: MockAcpServer | undefined;
    let retiredTerminal:
      { readonly status: string; readonly errorCode?: string | null } | undefined;
    const retireAdapter = makeAntigravityAdapter({
      discoveryDeps: makeReadyAntigravityDeps(),
      spawnAcp: async () => {
        initServer = makeMockAcpServer((msg) => {
          if (msg.method === "initialize") {
            initEntered.resolve();
          }
        });
        return initServer;
      },
    });
    const hSlowInit = await retireAdapter.startRun(
      makeBaseInput({
        workDir,
        onTerminal: (info) => {
          retiredTerminal = info;
        },
      }),
    );
    await initEntered.promise;
    await retireAdapter.retireSessions({ configDir: null, credentialGeneration: 1 });
    await hSlowInit.done;
    assert.isTrue(initServer?.getTerminated());
    assert.strictEqual(retiredTerminal?.status, "failed");
    assert.strictEqual(retiredTerminal?.errorCode, "antigravity_session_retired");
    retireAdapter.dispose?.();

    // 3. Abrupt EOF / crash during `session/prompt` reports `failed` (NOT `cancelled`).
    let crashServer: MockAcpServer | undefined;
    let crashTerminal: { readonly status: string; readonly errorCode?: string | null } | undefined;
    const crashAdapter = makeAntigravityAdapter({
      discoveryDeps: makeReadyAntigravityDeps(),
      spawnAcp: async () => {
        crashServer = makeStandardMockAcpServer({
          sessionId: "acp-crash-1",
          onPrompt: () => {
            crashServer?.stdout.end();
          },
        });
        return crashServer;
      },
    });
    await (
      await crashAdapter.startRun(
        makeBaseInput({
          workDir,
          onTerminal: (info) => {
            crashTerminal = info;
          },
        }),
      )
    ).done;
    assert.strictEqual(crashTerminal?.status, "failed");
    assert.strictEqual(crashTerminal?.errorCode, "antigravity_acp_error");
    crashAdapter.dispose?.();

    // 4. Re-entrant cancel via abortSignal + handle.cancel() sends `session/cancel` ONCE and reports `cancelled`.
    let cancelNotifyCount = 0;
    const cancelPromptReady = deferred();
    const cancelAdapter = makeAntigravityAdapter({
      discoveryDeps: makeReadyAntigravityDeps(),
      spawnAcp: async () =>
        makeStandardMockAcpServer({
          sessionId: "acp-cancel-1",
          onPrompt: () => cancelPromptReady.resolve(),
          onMethod: (msg) => {
            if (msg.method === "session/cancel") {
              cancelNotifyCount += 1;
              return true;
            }
            return false;
          },
        }),
    });
    const ac = new AbortController();
    let cancelTerminal: { readonly status: string; readonly errorCode?: string | null } | undefined;
    const hCancel = await cancelAdapter.startRun(
      makeBaseInput({
        workDir,
        abortSignal: ac.signal,
        onTerminal: (info) => {
          cancelTerminal = info;
        },
      }),
    );
    await cancelPromptReady.promise;
    ac.abort("user_stop");
    await hCancel.cancel("user_stop");
    await hCancel.done;
    assert.strictEqual(cancelTerminal?.status, "cancelled");
    assert.isUndefined(cancelTerminal?.errorCode);
    assert.strictEqual(cancelNotifyCount, 1);
    cancelAdapter.dispose?.();

    // 5. `retireSessions` profile scoping: retiring a sibling `configDir` or repeating the same
    //    `credentialGeneration` must NOT retire an active run on another profile/generation.
    const profilePromptReady = deferred();
    let finishProfilePrompt: (() => void) | undefined;
    const profileDirA = path.join(workDir, "profile-a");
    const profileDirB = path.join(workDir, "profile-b");
    mkdirSync(profileDirA, { recursive: true });
    mkdirSync(profileDirB, { recursive: true });
    const scopedAdapter = makeAntigravityAdapter({
      configDir: profileDirA,
      discoveryDeps: makeReadyAntigravityDeps(),
      spawnAcp: async () =>
        makeStandardMockAcpServer({
          sessionId: "acp-prof-a",
          onPrompt: (msg, send) => {
            finishProfilePrompt = () =>
              send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
            profilePromptReady.resolve();
          },
        }),
    });
    const profileTerminals: Array<string> = [];
    const hProfile = await scopedAdapter.startRun(
      makeBaseInput({
        workDir,
        onTerminal: (info) => {
          profileTerminals.push(info.status);
        },
      }),
    );
    await profilePromptReady.promise;
    // Different profile -> must NOT retire `profileDirA`.
    await scopedAdapter.retireSessions({ configDir: profileDirB, credentialGeneration: 5 });
    // Same generation (0) on `profileDirA` -> idempotent no-op, must NOT retire active run.
    await scopedAdapter.retireSessions({ configDir: profileDirA, credentialGeneration: 0 });
    assert.deepStrictEqual(profileTerminals, []);
    finishProfilePrompt?.();
    await hProfile.done;
    assert.deepStrictEqual(profileTerminals, ["completed"]);
    scopedAdapter.dispose?.();
  });

  it("runs a real OS spawned fake agy CLI through startRunnerRuntime with schema-valid envelopes, cancel, and dispose(graceMillis) PGID reaping", async () => {
    const dir = makeTempDir("zeke-agy-e2e-");
    const workDir = path.join(dir, "work");
    mkdirSync(workDir, { recursive: true });

    const mockAgy = writeExecutableScript(
      dir,
      "agy",
      `
      const { spawn } = require("node:child_process");
      const args = process.argv.slice(2);
      if (args[0] === "--version") {
        process.stdout.write("agy 1.5.30\\n");
        process.exit(0);
      }
      if (args[0] === "login" && args[1] === "--status") {
        process.stdout.write("Signed in to Antigravity.\\n");
        process.exit(0);
      }
      // Spawn a grandchild in the same detached process group to verify full PGID reaping.
      const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      process.on("SIGTERM", () => {
        try { grandchild.kill("SIGTERM"); } catch {}
        process.exit(0);
      });

      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      let buf = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        buf += chunk;
        let nl = buf.indexOf("\\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line.length > 0) {
            const msg = JSON.parse(line);
            if (msg.method === "initialize") {
              send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
            } else if (msg.method === "session/new") {
              send({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  sessionId: "acp-os-sess-1",
                  modes: { availableModes: [{ id: "default" }] },
                  configOptions: [
                    {
                      id: "model",
                      category: "model",
                      type: "select",
                      currentValue: "gemini-3.1-pro",
                      options: [{ value: "gemini-3.1-pro", name: "Gemini 3.1 Pro" }],
                    },
                    {
                      id: "thought_level",
                      category: "thought_level",
                      type: "select",
                      options: [{ value: "low" }, { value: "high" }, { value: "xhigh" }],
                    },
                  ],
                },
              });
            } else if (msg.method === "session/set_mode" || msg.method === "session/set_config_option") {
              send({ jsonrpc: "2.0", id: msg.id, result: {} });
            } else if (msg.method === "session/prompt") {
              const promptText = msg.params?.prompt?.[0]?.text ?? "";
              if (promptText === "HANG_FOR_DISPOSE") {
                send({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    sessionId: "acp-os-sess-1",
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Working..." },
                    },
                  },
                });
                // Stay open until cancelled/disposed.
              } else {
                send({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    sessionId: "acp-os-sess-1",
                    update: {
                      sessionUpdate: "plan",
                      entries: [{ id: "s1", content: "Write summary", status: "in_progress" }],
                    },
                  },
                });
                send({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    sessionId: "acp-os-sess-1",
                    update: {
                      sessionUpdate: "tool_call",
                      toolCallId: "os-tool-1",
                      kind: "search",
                      title: "Search workspace",
                      status: "completed",
                      rawInput: { query: "budget" },
                    },
                  },
                });
                send({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    sessionId: "acp-os-sess-1",
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Hello from real OS agy!" },
                    },
                  },
                });
                send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
              }
            }
          }
          nl = buf.indexOf("\\n");
        }
      });
      `,
    );

    const adapter = makeAntigravityAdapter({
      discoveryDeps: {
        resolvedPath: () => `${dir}${path.delimiter}${path.dirname(process.execPath)}`,
        findBinary: () => mockAgy,
      },
    });

    const decodeEnvelope = Schema.decodeUnknownSync(RunnerToMainEnvelope);
    const seenPgids: Array<number> = [];
    let mainSeq = 1;
    const harness = makeDirectRuntimeHarness({
      adapters: [adapter],
      onOutbound: (env, sendMain) => {
        if (env.payload["_tag"] === "ChildRegistered") {
          seenPgids.push(env.payload.pgid);
          sendMain(
            {
              _tag: "ChildRegisteredAck",
              runId: env.payload.runId,
              pgid: env.payload.pgid,
            },
            ++mainSeq,
          );
        }
      },
    });

    try {
      harness.sendMain(
        {
          _tag: "Initialize",
          limits: {
            maxInFlightBytesPerRun: 1024 * 1024,
            maxInFlightBytesGlobal: 8 * 1024 * 1024,
            controlReserveBytes: 256 * 1024,
          },
        },
        mainSeq,
      );
      await waitFor(() => harness.outbound.some((e) => e.payload["_tag"] === "Ready"));

      // 1. ProbeCapabilities over real OS child process discovers live ACP models.
      harness.sendMain({ _tag: "ProbeCapabilities", probeId: "probe-agy-os" }, ++mainSeq);
      await waitFor(() => harness.outbound.some((e) => e.payload["_tag"] === "CapabilitiesReport"));
      const capEnv = harness.outbound.find((e) => e.payload["_tag"] === "CapabilitiesReport");
      assert.isDefined(capEnv);
      if (capEnv !== undefined && capEnv.payload["_tag"] === "CapabilitiesReport") {
        assert.strictEqual(capEnv.payload.capabilities[0]?.provider, "antigravity");
        assert.strictEqual(capEnv.payload.capabilities[0]?.status, "ready");
        assert.deepStrictEqual(capEnv.payload.capabilities[0]?.models, ["gemini-3.1-pro"]);
      }

      // 2. Full streaming run through startRunnerRuntime.
      harness.sendMain(
        {
          _tag: "StartRun",
          runId: "os-agy-run-1",
          chatId: "os-agy-chat-1",
          prompt: "Summarize Q4",
          fallbackPrompt: null,
          workDir,
          protectedRoots: [],
          inputsDir: null,
          attachments: [],
          target: {
            providerInstanceId: "antigravity:default",
            provider: "antigravity",
            model: "gemini-3.1-pro",
            options: { permissionMode: "supervised", reasoningEffort: "max" },
          },
          providerSessionId: null,
          nativeSessionRef: null,
          resumeGeneration: 0,
        },
        ++mainSeq,
      );

      await waitFor(() =>
        harness.outbound.some(
          (e) => e.payload["_tag"] === "RunTerminal" && e.payload.runId === "os-agy-run-1",
        ),
      );

      // 3. CancelRun mid-turn through startRunnerRuntime cancels cleanly and reaps its PGID.
      harness.sendMain(
        {
          _tag: "StartRun",
          runId: "os-agy-cancel-1",
          chatId: "os-agy-chat-1",
          prompt: "HANG_FOR_DISPOSE",
          fallbackPrompt: null,
          workDir,
          protectedRoots: [],
          inputsDir: null,
          attachments: [],
          target: {
            providerInstanceId: "antigravity:default",
            provider: "antigravity",
            model: "gemini-3.1-pro",
            options: { permissionMode: "supervised", reasoningEffort: "medium" },
          },
          providerSessionId: null,
          nativeSessionRef: null,
          resumeGeneration: 0,
        },
        ++mainSeq,
      );
      await waitFor(() =>
        harness.outbound.some(
          (e) => e.payload["_tag"] === "TextDelta" && e.payload.runId === "os-agy-cancel-1",
        ),
      );
      harness.sendMain(
        { _tag: "CancelRun", runId: "os-agy-cancel-1", reason: "user_stop" },
        ++mainSeq,
      );
      await waitFor(() =>
        harness.outbound.some(
          (e) =>
            e.payload["_tag"] === "RunTerminal" &&
            e.payload.runId === "os-agy-cancel-1" &&
            e.payload.status === "cancelled",
        ),
      );

      // Decode EVERY emitted envelope against the strict wire schema.
      for (const env of harness.outbound) {
        decodeEnvelope(env);
      }
      assert.isAtLeast(seenPgids.length, 2);

      const run1Tags = harness.outbound
        .filter((e) => "runId" in e.payload && e.payload.runId === "os-agy-run-1")
        .map((e) => e.payload["_tag"]);
      assert.include(run1Tags, "RunStarted");
      assert.include(run1Tags, "ProviderSessionBound");
      assert.include(run1Tags, "PlanUpdated");
      assert.include(run1Tags, "ActivityEvent");
      assert.include(run1Tags, "TextDelta");
      assert.include(run1Tags, "RunTerminal");

      const terminal1 = harness.outbound.find(
        (e) => e.payload["_tag"] === "RunTerminal" && e.payload.runId === "os-agy-run-1",
      );
      assert.isDefined(terminal1);
      if (terminal1 !== undefined && terminal1.payload["_tag"] === "RunTerminal") {
        assert.strictEqual(terminal1.payload.status, "completed");
      }

      // 4. Direct OS run with `dispose(250)` while hung in `session/prompt` reaps ALL PGIDs with 0 survivors!
      const disposePgids: Array<number> = [];
      const host = makeProcessHost({
        registerAndAwaitAck: async (info) => {
          disposePgids.push(info.pgid);
        },
        notifyExited: () => {},
      });
      let disposeDelta = "";
      const hDispose = await adapter.startRun(
        makeBaseInput({
          runId: "os-agy-dispose",
          workDir,
          prompt: "HANG_FOR_DISPOSE",
          processHost: host,
          onDelta: (d) => {
            disposeDelta += d;
          },
        }),
      );
      await waitFor(() => disposeDelta.includes("Working...") && disposePgids.length === 1);
      const livePgid = disposePgids[0];
      assert.isDefined(livePgid);
      if (livePgid !== undefined) {
        assert.isTrue(isProcessGroupAlive(livePgid));
        adapter.dispose?.(250);
        await hDispose.done;
        await waitFor(() => !isProcessGroupAlive(livePgid) && host.activePgids().length === 0);
        assert.isFalse(isProcessGroupAlive(livePgid));
        assert.deepStrictEqual(host.activePgids(), []);
      }

      // Verify all runner runtime PGIDs also exited cleanly.
      for (const pgid of seenPgids) {
        await waitFor(() => !isProcessGroupAlive(pgid));
        assert.isFalse(isProcessGroupAlive(pgid));
      }
    } finally {
      await harness.runtime.stop();
    }
  });
});
