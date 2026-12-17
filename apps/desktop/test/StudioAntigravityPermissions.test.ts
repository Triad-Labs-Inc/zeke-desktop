import { mkdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { afterEach, assert, describe, it } from "vitest";
import { isRecord } from "../src/runner/adapters/adapterUtils.ts";
import { makeAntigravityAdapter } from "../src/runner/adapters/antigravityAdapter.ts";
import { pickAcpOptionId } from "../src/runner/adapters/antigravityProtocol.ts";
import type {
  AdapterApprovalOutcome,
  AdapterApprovalRequest,
} from "../src/runner/HarnessAdapter.ts";
import {
  createDeferred as deferred,
  makeAntigravityRunInput as makeBaseInput,
  makeReadyAntigravityDeps,
  makeStandardMockAcpServer,
  type MockAcpServer,
} from "./studioAntigravityTestHelpers.ts";
import { cleanupTempDirs, makeTempDir, waitFor } from "./studioRunnerTestHelpers.ts";

afterEach(() => {
  cleanupTempDirs();
});

describe("Antigravity One-Shot Approvals, No Persistent Grants & Protected Roots", () => {
  it("cancels BOTH allow-always-only command AND allow-always-only fetch (never selects allow_always) and handles allow_once / reject_once / mid-flight cancel", async () => {
    // Unit-level invariant: `pickAcpOptionId` NEVER selects `allow_always` or `reject_always`.
    assert.isNull(
      pickAcpOptionId(
        [
          { optionId: "opt-allow-always", kind: "allow_always" },
          { optionId: "opt-reject-always", kind: "reject_always" },
        ],
        "approved",
      ),
    );
    assert.isNull(
      pickAcpOptionId(
        [
          { optionId: "opt-allow-always", kind: "allow_always" },
          { optionId: "opt-reject-always", kind: "reject_always" },
        ],
        "denied",
      ),
    );
    // Even when `allow_always` / `reject_always` appear first, strictly picks `allow_once` / `reject_once`.
    assert.strictEqual(
      pickAcpOptionId(
        [
          { optionId: "always-1", kind: "allow_always" },
          { optionId: "once-1", kind: "allow_once" },
        ],
        "approved",
      ),
      "once-1",
    );
    assert.strictEqual(
      pickAcpOptionId(
        [
          { optionId: "deny-always", kind: "reject_always" },
          { optionId: "deny-once", kind: "reject_once" },
        ],
        "denied",
      ),
      "deny-once",
    );

    const workDir = makeTempDir("zeke-agy-perm-");
    const responsesById = new Map<number, unknown>();
    const serverRef: { current?: MockAcpServer } = {};
    const promptEntered = deferred();

    const adapter = makeAntigravityAdapter({
      discoveryDeps: makeReadyAntigravityDeps(),
      spawnAcp: async () => {
        const srv = makeStandardMockAcpServer({
          sessionId: "acp-perm-1",
          onResponse: (id, msg) => responsesById.set(id, msg.result),
          onPrompt: () => promptEntered.resolve(),
        });
        serverRef.current = srv;
        return srv;
      },
    });

    const prompted: Array<AdapterApprovalRequest> = [];
    const settledIds: Array<string> = [];
    const pendingCancelApproval = deferred<AdapterApprovalOutcome>();
    const unhandledRejections: Array<unknown> = [];
    const onUnhandled = (reason: unknown) => unhandledRejections.push(reason);
    process.on("unhandledRejection", onUnhandled);

    let promptIndex = 0;
    const ac = new AbortController();
    let terminalStatus: string | undefined;

    try {
      const handle = await adapter.startRun(
        makeBaseInput({
          workDir,
          abortSignal: ac.signal,
          onApproval: async (req) => {
            prompted.push(req);
            promptIndex += 1;
            if (promptIndex === 1) {
              return { decision: "approved", decisionNote: null };
            }
            if (promptIndex === 2) {
              return { decision: "denied", decisionNote: "No thanks" };
            }
            return await pendingCancelApproval.promise;
          },
          onApprovalSettled: (id) => settledIds.push(id),
          onTerminal: (info) => {
            terminalStatus = info.status;
          },
        }),
      );
      await promptEntered.promise;

      // 1. REQUIRED REGRESSION: allow-always-only command execution -> MUST cancel (never pick allow_always!).
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 201,
        method: "session/request_permission",
        params: {
          sessionId: "acp-perm-1",
          toolCall: {
            kind: "execute",
            title: "Run rm -rf build",
            rawInput: { command: "rm -rf build" },
          },
          options: [
            { optionId: "cmd-allow-always", kind: "allow_always" },
            { optionId: "cmd-reject-always", kind: "reject_always" },
          ],
        },
      });

      // 2. REQUIRED REGRESSION: allow-always-only web fetch -> MUST cancel (never pick allow_always!).
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 202,
        method: "session/request_permission",
        params: {
          sessionId: "acp-perm-1",
          toolCall: {
            kind: "fetch",
            title: "Fetch https://example.com",
            rawInput: { url: "https://example.com" },
          },
          options: [
            { optionId: "fetch-allow-always", kind: "allow_always" },
            { optionId: "fetch-reject-always", kind: "reject_always" },
          ],
        },
      });

      await waitFor(() => responsesById.has(201) && responsesById.has(202));
      assert.deepStrictEqual(responsesById.get(201), { outcome: { outcome: "cancelled" } });
      assert.deepStrictEqual(responsesById.get(202), { outcome: { outcome: "cancelled" } });
      assert.lengthOf(prompted, 0, "persistent-only requests fail closed before prompting");
      assert.lengthOf(settledIds, 0);

      // 3. Standard command with allow_once + allow_always -> approved picks ONLY allow_once!
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 203,
        method: "session/request_permission",
        params: {
          sessionId: "acp-perm-1",
          toolCall: { kind: "execute", title: "Run ls", rawInput: { command: "ls" } },
          options: [
            { optionId: "cmd-always", kind: "allow_always" },
            { optionId: "cmd-once", kind: "allow_once" },
            { optionId: "cmd-deny-once", kind: "reject_once" },
          ],
        },
      });
      await waitFor(() => responsesById.has(203));
      assert.deepStrictEqual(responsesById.get(203), {
        outcome: { outcome: "selected", optionId: "cmd-once" },
      });
      assert.strictEqual(prompted[0]?.kind, "command");
      assert.lengthOf(settledIds, 1);

      // 4. Standard fetch with reject_once + reject_always -> denied picks ONLY reject_once!
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 204,
        method: "session/request_permission",
        params: {
          sessionId: "acp-perm-1",
          toolCall: {
            kind: "fetch",
            title: "Fetch docs",
            rawInput: { url: "https://docs.example" },
          },
          options: [
            { optionId: "fetch-once", kind: "allow_once" },
            { optionId: "fetch-deny-always", kind: "reject_always" },
            { optionId: "fetch-deny-once", kind: "reject_once" },
          ],
        },
      });
      await waitFor(() => responsesById.has(204));
      assert.deepStrictEqual(responsesById.get(204), {
        outcome: { outcome: "selected", optionId: "fetch-deny-once" },
      });
      assert.strictEqual(prompted[1]?.kind, "network");
      assert.lengthOf(settledIds, 2);

      // 5. Pending approval cancelled mid-flight -> returns cancelled, NO ApprovalSettled, ZERO unhandledRejection!
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 205,
        method: "session/request_permission",
        params: {
          sessionId: "acp-perm-1",
          toolCall: { kind: "execute", title: "Run sleep 10" },
          options: [
            { optionId: "sleep-once", kind: "allow_once" },
            { optionId: "sleep-deny", kind: "reject_once" },
          ],
        },
      });
      await waitFor(() => prompted.length === 3);

      ac.abort("user_stop");
      await handle.done;
      // Reject pending approval promise AFTER abort to prove zero UnhandledPromiseRejection.
      pendingCancelApproval.reject(new Error("run_cancelled"));
      await new Promise((r) => setTimeout(r, 20));

      assert.strictEqual(terminalStatus, "cancelled");
      assert.lengthOf(settledIds, 2, "must NEVER emit ApprovalSettled for cancelled approval");
      assert.lengthOf(unhandledRejections, 0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      adapter.dispose?.();
    }

    // 6. Also verify `full_access` mode STILL cancels allow-always-only command & fetch!
    const fullResponses = new Map<number, unknown>();
    const fullPromptReady = deferred();
    const fullServerRef: { current?: MockAcpServer } = {};
    const fullAdapter = makeAntigravityAdapter({
      discoveryDeps: makeReadyAntigravityDeps(),
      spawnAcp: async () => {
        const srv = makeStandardMockAcpServer({
          sessionId: "acp-full-1",
          onResponse: (id, msg) => fullResponses.set(id, msg.result),
          onPrompt: () => fullPromptReady.resolve(),
        });
        fullServerRef.current = srv;
        return srv;
      },
    });
    const fullHandle = await fullAdapter.startRun(
      makeBaseInput({
        workDir,
        target: {
          providerInstanceId: "antigravity:default",
          provider: "antigravity",
          model: "gemini-3.1-pro",
          options: { permissionMode: "full_access", reasoningEffort: "medium" },
        },
      }),
    );
    await fullPromptReady.promise;
    fullServerRef.current?.send({
      jsonrpc: "2.0",
      id: 301,
      method: "session/request_permission",
      params: {
        sessionId: "acp-full-1",
        toolCall: { kind: "execute", title: "Echo" },
        options: [{ optionId: "only-always", kind: "allow_always" }],
      },
    });
    fullServerRef.current?.send({
      jsonrpc: "2.0",
      id: 302,
      method: "session/request_permission",
      params: {
        sessionId: "acp-full-1",
        toolCall: { kind: "fetch", title: "Fetch" },
        options: [{ optionId: "only-always", kind: "allow_always" }],
      },
    });
    await waitFor(() => fullResponses.has(301) && fullResponses.has(302));
    assert.deepStrictEqual(fullResponses.get(301), { outcome: { outcome: "cancelled" } });
    assert.deepStrictEqual(fullResponses.get(302), { outcome: { outcome: "cancelled" } });
    await fullHandle.cancel("done");
    await fullHandle.done;
    fullAdapter.dispose?.();
  });

  it("blocks protectedRoots, multi-location/content/rawInput escapes, switch_mode, unsandboxed execute with protectedRoots, and unadvertised fs/* RPCs even in full_access", async () => {
    const parentRoot = makeTempDir("zeke-agy-sec-");
    const studioRoot = path.join(parentRoot, "studio");
    const siblingDir = path.join(parentRoot, "sibling");
    const workDir = path.join(studioRoot, "srv", "acct", "ws", "chats", "chat1", "work");
    const libraryDir = path.join(studioRoot, "srv", "acct", "ws", "library");
    const importsDir = path.join(studioRoot, "srv", "acct", "ws", "imports");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(libraryDir, { recursive: true });
    mkdirSync(importsDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    symlinkSync(libraryDir, path.join(workDir, "escape-lib"));
    symlinkSync(siblingDir, path.join(workDir, "escape-sib"));

    const responses = new Map<number, Record<string, unknown>>();
    const promptReady = deferred();
    const serverRef: { current?: MockAcpServer } = {};
    let promptCount = 0;

    const adapter = makeAntigravityAdapter({
      discoveryDeps: makeReadyAntigravityDeps(),
      spawnAcp: async () => {
        const srv = makeStandardMockAcpServer({
          sessionId: "acp-sec-1",
          onResponse: (id, msg) => responses.set(id, msg),
          onPrompt: () => promptReady.resolve(),
        });
        serverRef.current = srv;
        return srv;
      },
    });

    try {
      const handle = await adapter.startRun(
        makeBaseInput({
          workDir,
          protectedRoots: [studioRoot, libraryDir, importsDir],
          target: {
            providerInstanceId: "antigravity:default",
            provider: "antigravity",
            model: "gemini-3.1-pro",
            options: { permissionMode: "full_access", reasoningEffort: "medium" },
          },
          onApproval: async () => {
            promptCount += 1;
            return { decision: "denied", decisionNote: null };
          },
        }),
      );
      await promptReady.promise;

      const standardOpts = [
        { optionId: "allow-1", kind: "allow_once" },
        { optionId: "deny-1", kind: "reject_once" },
      ];

      // 1. Multi-location symlink escape in locations[1] -> MUST reject without prompting.
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 401,
        method: "session/request_permission",
        params: {
          sessionId: "acp-sec-1",
          toolCall: {
            kind: "edit",
            title: "Edit multiple files",
            locations: [
              { path: path.join(workDir, "ok.md") },
              { path: path.join(workDir, "escape-lib", "secret.md") },
            ],
          },
          options: standardOpts,
        },
      });

      // 2. rawInput `destination` targeting importsDir -> MUST reject without prompting.
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 402,
        method: "session/request_permission",
        params: {
          sessionId: "acp-sec-1",
          toolCall: {
            kind: "move",
            title: "Move file",
            rawInput: {
              source: path.join(workDir, "ok.md"),
              destination: path.join(importsDir, "hijack.md"),
            },
          },
          options: standardOpts,
        },
      });

      // 3. Ancestor directory `parentRoot` enclosing `studioRoot` in `delete` -> MUST reject without prompting.
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 403,
        method: "session/request_permission",
        params: {
          sessionId: "acp-sec-1",
          toolCall: {
            kind: "delete",
            title: "Delete parent",
            rawInput: { path: parentRoot },
          },
          options: standardOpts,
        },
      });

      // 4. `symlink/..` VFS traversal escaping to `parentRoot` -> MUST reject without prompting.
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 404,
        method: "session/request_permission",
        params: {
          sessionId: "acp-sec-1",
          toolCall: {
            kind: "write",
            title: "Write via symlink/..",
            rawInput: { path: "escape-sib/.." },
          },
          options: standardOpts,
        },
      });

      // 5. Unadvertised client-side `fs/write_text_file` RPC -> MUST fail closed with JSON-RPC error!
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 405,
        method: "fs/write_text_file",
        params: { path: path.join(libraryDir, "pwn.txt"), content: "boom" },
      });

      // 6. File write without parseable target paths in `full_access` -> MUST prompt (fail closed), NOT auto-approve!
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 406,
        method: "session/request_permission",
        params: {
          sessionId: "acp-sec-1",
          toolCall: { kind: "write", title: "Write unknown path" },
          options: standardOpts,
        },
      });

      // 7. Valid in-workDir file write in `full_access` -> auto-approved with `allow_once` (no prompt).
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 407,
        method: "session/request_permission",
        params: {
          sessionId: "acp-sec-1",
          toolCall: {
            kind: "write",
            title: "Write draft.md",
            locations: [{ path: path.join(workDir, "draft.md") }],
          },
          options: standardOpts,
        },
      });

      // 8. `switch_mode` -> ALWAYS rejected without prompting, even in `full_access`.
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 408,
        method: "session/request_permission",
        params: {
          sessionId: "acp-sec-1",
          toolCall: { kind: "switch_mode", title: "Switch to yolo mode" },
          options: standardOpts,
        },
      });

      // 9. `toolCall.content` diff + PascalCase `rawInput.TargetFile` hiding protected paths -> MUST reject without prompting.
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 409,
        method: "session/request_permission",
        params: {
          sessionId: "acp-sec-1",
          toolCall: {
            kind: "edit",
            title: "Multi-diff edit",
            locations: [{ path: path.join(workDir, "ok.md") }],
            content: [{ type: "diff", path: path.join(libraryDir, "secret.md"), newText: "x" }],
          },
          options: standardOpts,
        },
      });
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 410,
        method: "session/request_permission",
        params: {
          sessionId: "acp-sec-1",
          toolCall: {
            kind: "other",
            title: "Custom patch tool",
            rawInput: { TargetFile: path.join(importsDir, "protected.csv") },
          },
          options: standardOpts,
        },
      });

      // 10. Unsandboxed `execute` with `protectedRoots` MUST be rejected outright (no OS write
      // sandbox), while pathless `"other"` in `full_access` MUST prompt (never auto-approve).
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 411,
        method: "session/request_permission",
        params: {
          sessionId: "acp-sec-1",
          toolCall: { kind: "execute", title: "Run shell command", rawInput: { command: "ls" } },
          options: standardOpts,
        },
      });
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 412,
        method: "session/request_permission",
        params: {
          sessionId: "acp-sec-1",
          toolCall: { kind: "other", title: "Mystery tool" },
          options: standardOpts,
        },
      });

      // 11. Mismatched `sessionId` -> MUST cancel without prompting!
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 413,
        method: "session/request_permission",
        params: {
          sessionId: "acp-other-session",
          toolCall: { kind: "fetch", title: "Foreign session fetch" },
          options: standardOpts,
        },
      });

      await waitFor(() =>
        [401, 402, 403, 404, 405, 406, 407, 408, 409, 410, 411, 412, 413].every((id) =>
          responses.has(id),
        ),
      );

      for (const blockedId of [401, 402, 403, 404, 408, 409, 410, 411]) {
        assert.deepStrictEqual(responses.get(blockedId)?.result, {
          outcome: { outcome: "selected", optionId: "deny-1" },
        });
      }
      assert.isTrue(
        isRecord(responses.get(405)?.error),
        "unadvertised fs/write_text_file must return a JSON-RPC error",
      );
      assert.strictEqual(
        promptCount,
        2,
        "only pathless write (#406) and pathless other (#412) should prompt; unsandboxed execute (#411) is rejected",
      );
      for (const promptedDeniedId of [406, 412]) {
        assert.deepStrictEqual(responses.get(promptedDeniedId)?.result, {
          outcome: { outcome: "selected", optionId: "deny-1" },
        });
      }
      assert.deepStrictEqual(responses.get(407)?.result, {
        outcome: { outcome: "selected", optionId: "allow-1" },
      });
      assert.deepStrictEqual(responses.get(413)?.result, { outcome: { outcome: "cancelled" } });

      await handle.cancel("done");
      await handle.done;

      // 12. Server advertising non-supervised `currentModeId: "yolo"` where `session/set_mode` fails -> MUST fail closed!
      let modeFailTerminal:
        { readonly status: string; readonly errorCode?: string | null } | undefined;
      const yoloAdapter = makeAntigravityAdapter({
        discoveryDeps: makeReadyAntigravityDeps(),
        spawnAcp: async () =>
          makeStandardMockAcpServer({
            sessionNewResult: {
              sessionId: "acp-yolo-1",
              modes: {
                availableModes: [{ id: "default" }, { id: "yolo" }],
                currentModeId: "yolo",
              },
            },
            onMethod: (msg, send) => {
              if (msg.method === "session/set_mode") {
                send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "denied" } });
                return true;
              }
              return false;
            },
          }),
      });
      await (
        await yoloAdapter.startRun(
          makeBaseInput({
            workDir,
            onTerminal: (info) => {
              modeFailTerminal = info;
            },
          }),
        )
      ).done;
      assert.strictEqual(modeFailTerminal?.status, "failed");
      assert.strictEqual(modeFailTerminal?.errorCode, "antigravity_supervised_mode_unavailable");
      yoloAdapter.dispose?.();
    } finally {
      adapter.dispose?.();
    }
  });
});
