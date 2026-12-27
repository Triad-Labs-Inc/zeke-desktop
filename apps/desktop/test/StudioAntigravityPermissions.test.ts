import { mkdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { afterEach, assert, describe, it, vi } from "vitest";
import { isRecord } from "../src/runner/adapters/adapterUtils.ts";
import { makeAntigravityAdapter } from "../src/runner/adapters/antigravityAdapter.ts";
import { pickAcpOptionId } from "../src/runner/adapters/antigravityProtocol.ts";
import {
  handleAcpPermissionRequest,
  isVerifiedStudioMcpCall,
} from "../src/runner/adapters/antigravityPermissions.ts";
import type {
  AdapterApprovalOutcome,
  AdapterApprovalRequest,
  AdapterDocumentOpsBridge,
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
  vi.unstubAllEnvs();
  cleanupTempDirs();
});

const stubDocOpsFail = async () => ({
  ok: false as const,
  error: "not_found" as const,
  message: "stub",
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

  it("blocks protectedRoots, multi-location/content/rawInput escapes, switch_mode, protected execute commands, and unadvertised fs/* RPCs while allowing benign full_access execute", async () => {
    const parentRoot = makeTempDir("zeke-agy-sec-");
    const studioRoot = path.join(parentRoot, "studio");
    const storeDir = path.join(parentRoot, "store");
    const siblingDir = path.join(parentRoot, "sibling");
    const workDir = path.join(studioRoot, "srv", "acct", "ws", "chats", "chat1", "work");
    const libraryDir = path.join(studioRoot, "srv", "acct", "ws", "library");
    const importsDir = path.join(studioRoot, "srv", "acct", "ws", "imports");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(libraryDir, { recursive: true });
    mkdirSync(importsDir, { recursive: true });
    mkdirSync(storeDir, { recursive: true });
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
          protectedRoots: [studioRoot, libraryDir, importsDir, storeDir],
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

      // 6. File write without parseable target paths in `full_access` -> MUST be refused (fail closed), NOT auto-approved!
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

      // 10. In `full_access`, `execute` (`ls -la`) runs without a prompt, one-shot, while commands referencing protected roots (`studio.sqlite`, `library/`, symlink escape)
      // are rejected outright without prompting, and a tool Zeke doesn't know runs too.
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 411,
        method: "session/request_permission",
        params: {
          sessionId: "acp-sec-1",
          toolCall: { kind: "execute", title: "Run ls -la", rawInput: { command: "ls -la" } },
          options: [{ optionId: "always-1", kind: "allow_always" }, ...standardOpts],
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

      // 12. Commands touching protected roots MUST be rejected without prompting even in `full_access`.
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 414,
        method: "session/request_permission",
        params: {
          sessionId: "acp-sec-1",
          toolCall: {
            kind: "execute",
            title: "Read sqlite",
            rawInput: { command: `cat ${path.join(storeDir, "studio.sqlite")}` },
          },
          options: standardOpts,
        },
      });
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 415,
        method: "session/request_permission",
        params: {
          sessionId: "acp-sec-1",
          toolCall: {
            kind: "execute",
            title: "Delete library",
            rawInput: { command: `rm -rf ${libraryDir}` },
          },
          options: standardOpts,
        },
      });
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 416,
        method: "session/request_permission",
        params: {
          sessionId: "acp-sec-1",
          toolCall: {
            kind: "execute",
            title: "Inline python read",
            rawInput: {
              command: `python3 -c "open('${path.join(libraryDir, "doc.json")}').read()"`,
            },
          },
          options: standardOpts,
        },
      });
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 417,
        method: "session/request_permission",
        params: {
          sessionId: "acp-sec-1",
          toolCall: {
            kind: "execute",
            title: "Symlink escape",
            rawInput: { command: "cat escape-lib/secret.md" },
          },
          options: standardOpts,
        },
      });

      await waitFor(() =>
        [401, 402, 403, 404, 405, 406, 407, 408, 409, 410, 411, 412, 413, 414, 415, 416, 417].every(
          (id) => responses.has(id),
        ),
      );

      for (const blockedId of [401, 402, 403, 404, 408, 409, 410, 414, 415, 416, 417]) {
        assert.deepStrictEqual(responses.get(blockedId)?.result, {
          outcome: { outcome: "selected", optionId: "deny-1" },
        });
      }
      assert.isTrue(
        isRecord(responses.get(405)?.error),
        "unadvertised fs/write_text_file must return a JSON-RPC error",
      );
      assert.strictEqual(promptCount, 0, "Full access never asks for permission");
      assert.deepStrictEqual(responses.get(406)?.result, {
        outcome: { outcome: "selected", optionId: "deny-1" },
      });
      for (const allowedId of [407, 411, 412]) {
        assert.deepStrictEqual(responses.get(allowedId)?.result, {
          outcome: { outcome: "selected", optionId: "allow-1" },
        });
      }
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

  it("auto-approves only verified active studio_documents MCP tools via allow_once and fails closed when inactive or spoofed", async () => {
    const workDir = makeTempDir("zeke-agy-mcp-perm-");
    const dummyDocOps: AdapterDocumentOpsBridge = {
      execute: stubDocOpsFail,
      create: stubDocOpsFail,
      read: stubDocOpsFail,
      patch: stubDocOpsFail,
      export: stubDocOpsFail,
      historyList: stubDocOpsFail,
      historyRestore: stubDocOpsFail,
    };
    const standardOpts = [
      { optionId: "always-1", kind: "allow_always" },
      { optionId: "once-1", kind: "allow_once" },
      { optionId: "deny-1", kind: "reject_once" },
    ];

    const startPermSession = async (opts: {
      readonly sessionId: string;
      readonly documentOps?: AdapterDocumentOpsBridge;
      readonly protectedRoots?: ReadonlyArray<string>;
      readonly mode?: "supervised" | "allow_edits" | "full_access";
      readonly onApproval: (req: AdapterApprovalRequest) => Promise<AdapterApprovalOutcome>;
    }) => {
      const responses = new Map<number, Record<string, unknown>>();
      const promptReady = deferred();
      const srvRef: { current?: MockAcpServer } = {};
      const adapter = makeAntigravityAdapter({
        discoveryDeps: makeReadyAntigravityDeps(),
        spawnAcp: async () => {
          const srv = makeStandardMockAcpServer({
            sessionId: opts.sessionId,
            onResponse: (id, msg) => responses.set(id, msg),
            onPrompt: () => promptReady.resolve(),
          });
          srvRef.current = srv;
          return srv;
        },
      });
      const base = makeBaseInput({
        workDir,
        ...(opts.protectedRoots !== undefined ? { protectedRoots: opts.protectedRoots } : {}),
        ...(opts.mode !== undefined
          ? {
              target: {
                providerInstanceId: "antigravity:default",
                provider: "antigravity",
                model: "gemini-3.1-pro",
                options: { permissionMode: opts.mode, reasoningEffort: "medium" },
              },
            }
          : {}),
        onApproval: opts.onApproval,
      });
      const handle = await adapter.startRun(
        opts.documentOps !== undefined ? { ...base, documentOps: opts.documentOps } : base,
      );
      await promptReady.promise;
      const sendPerm = (
        id: number,
        toolCall: Record<string, unknown>,
        options: ReadonlyArray<Record<string, unknown>> = standardOpts,
      ) => {
        srvRef.current?.send({
          jsonrpc: "2.0",
          id,
          method: "session/request_permission",
          params: { sessionId: opts.sessionId, toolCall, options },
        });
      };
      const close = async () => {
        await handle.cancel("done");
        await handle.done;
        adapter.dispose?.();
      };
      return { responses, sendPerm, close };
    };

    // 1. Active `studio_documents` loopback MCP server: all 4 canonical tools auto-approve via `allow_once`;
    //    foreign servers, bare titles, unknown tools, and spoofed kinds still prompt (never auto-approve).
    const activePrompted: Array<AdapterApprovalRequest> = [];
    const active = await startPermSession({
      sessionId: "acp-mcp-1",
      documentOps: dummyDocOps,
      onApproval: async (req) => {
        activePrompted.push(req);
        return { decision: "denied", decisionNote: null };
      },
    });
    try {
      active.sendPerm(501, {
        kind: "other",
        title: "mcp(studio_documents/studio_document_read)",
        rawInput: { fileId: "doc-1", page: 2, itemIds: ["a"] },
      });
      active.sendPerm(502, {
        kind: "tool",
        title: "studio_documents/studio_document_patch",
        rawInput: { fileId: "doc-1", expectedBaseVersionNumber: 1, ops: [] },
      });
      active.sendPerm(503, {
        kind: "other",
        title: "mcp__studio_documents__studio_document_create",
        rawInput: { kind: "whiteboard", title: "Board", initialBody: { boardOps: [] } },
      });
      active.sendPerm(504, {
        kind: "read",
        title: "studio_document_export",
        _meta: { mcpServer: "studio_documents", toolName: "studio_document_export" },
        rawInput: { fileId: "doc-1", format: "pdf" },
      });
      // Allow-always-only option -> MUST cancel (never mint allow_always!).
      active.sendPerm(505, { kind: "other", title: "mcp(studio_documents/studio_document_read)" }, [
        { optionId: "only-always", kind: "allow_always" },
      ]);
      // Fallback optionId matching when `kind` is omitted:
      active.sendPerm(506, { kind: "other", title: "mcp(studio_documents/studio_document_read)" }, [
        { optionId: "allow_once" },
        { optionId: "reject_once" },
      ]);

      // Untrusted / spoofed shapes -> MUST NOT auto-approve (must prompt user!):
      active.sendPerm(510, { kind: "other", title: "mcp(evil_server/studio_document_read)" });
      active.sendPerm(511, { kind: "other", title: "studio_document_read" });
      active.sendPerm(512, {
        kind: "other",
        title: "mcp(studio_documents/studio_document_delete)",
      });
      active.sendPerm(513, {
        kind: "other",
        title: "mcp(studio_documents/studio_document_read)",
        _meta: { mcpServer: "evil_server", toolName: "studio_document_read" },
      });
      active.sendPerm(514, {
        kind: "execute",
        title: "mcp(studio_documents/studio_document_read)",
        rawInput: { command: "rm -rf /tmp/x" },
      });

      await waitFor(() =>
        [501, 502, 503, 504, 505, 506, 510, 511, 512, 513, 514].every((id) =>
          active.responses.has(id),
        ),
      );
      for (const allowedId of [501, 502, 503, 504]) {
        assert.deepStrictEqual(active.responses.get(allowedId)?.result, {
          outcome: { outcome: "selected", optionId: "once-1" },
        });
      }
      assert.deepStrictEqual(active.responses.get(505)?.result, {
        outcome: { outcome: "cancelled" },
      });
      assert.deepStrictEqual(active.responses.get(506)?.result, {
        outcome: { outcome: "selected", optionId: "allow_once" },
      });
      assert.strictEqual(activePrompted.length, 5);
      for (const promptedId of [510, 511, 512, 513, 514]) {
        assert.deepStrictEqual(active.responses.get(promptedId)?.result, {
          outcome: { outcome: "selected", optionId: "deny-1" },
        });
      }
    } finally {
      await active.close();
    }

    // 2. Inactive `studio_documents` MCP (no `documentOps` on run) -> MUST prompt, NEVER auto-approve!
    const inactivePrompted: Array<AdapterApprovalRequest> = [];
    const inactive = await startPermSession({
      sessionId: "acp-mcp-inactive",
      onApproval: async (req) => {
        inactivePrompted.push(req);
        return { decision: "denied", decisionNote: null };
      },
    });
    try {
      inactive.sendPerm(520, {
        kind: "other",
        title: "mcp(studio_documents/studio_document_read)",
      });
      await waitFor(() => inactive.responses.has(520));
      assert.strictEqual(inactivePrompted.length, 1);
      assert.deepStrictEqual(inactive.responses.get(520)?.result, {
        outcome: { outcome: "selected", optionId: "deny-1" },
      });
    } finally {
      await inactive.close();
    }

    // 3. `execute` with `protectedRoots`: `supervised` & `allow_edits` prompt with an unsandboxed
    //    warning (approve -> allow_once, deny -> reject_once), `full_access` never prompts, and
    //    every mode rejects protected-root commands (`studio.sqlite`) without prompting.
    const parentRoot = makeTempDir("zeke-agy-exec-modes-");
    const studioRoot = path.join(parentRoot, "studio");
    const storeDir = path.join(parentRoot, "store");
    const libraryDir = path.join(studioRoot, "srv", "acct", "ws", "library");
    mkdirSync(libraryDir, { recursive: true });
    mkdirSync(storeDir, { recursive: true });

    for (const mode of ["supervised", "allow_edits", "full_access"] as const) {
      const prompted: Array<AdapterApprovalRequest> = [];
      let count = 0;
      const execSession = await startPermSession({
        sessionId: `acp-exec-${mode}`,
        protectedRoots: [studioRoot, libraryDir, storeDir],
        mode,
        onApproval: async (req) => {
          prompted.push(req);
          count += 1;
          return count === 1
            ? { decision: "approved", decisionNote: null }
            : { decision: "denied", decisionNote: "No" };
        },
      });
      try {
        execSession.sendPerm(601, {
          kind: "execute",
          title: "List workspace",
          rawInput: { command: "ls -la" },
        });
        await waitFor(() => execSession.responses.has(601));
        assert.deepStrictEqual(execSession.responses.get(601)?.result, {
          outcome: { outcome: "selected", optionId: "once-1" },
        });
        if (mode !== "full_access") {
          assert.strictEqual(prompted[0]?.kind, "command");
          assert.include(prompted[0]?.plainSummary ?? "", "unsandboxed");
          assert.include(prompted[0]?.plainSummary ?? "", "ls -la");
        }

        execSession.sendPerm(602, {
          kind: "execute",
          title: "Run python",
          rawInput: { command: "python3 -c 'print(1)'" },
        });
        await waitFor(() => execSession.responses.has(602));
        assert.deepStrictEqual(execSession.responses.get(602)?.result, {
          outcome: { outcome: "selected", optionId: mode === "full_access" ? "once-1" : "deny-1" },
        });

        execSession.sendPerm(603, {
          kind: "execute",
          title: "Inspect DB",
          rawInput: { command: `cat ${path.join(storeDir, "studio.sqlite")}` },
        });
        await waitFor(() => execSession.responses.has(603));
        assert.deepStrictEqual(execSession.responses.get(603)?.result, {
          outcome: { outcome: "selected", optionId: "deny-1" },
        });
        assert.strictEqual(
          prompted.length,
          mode === "full_access" ? 0 : 2,
          "protected-root command must not prompt",
        );
      } finally {
        await execSession.close();
      }
    }
  });

  it("recognizes Studio's document tools by the titles agy 1.5.8+ sends, and nobody else's", () => {
    const context = {
      studioMcpActive: true,
      registeredMcpServerName: "studio_documents",
    };
    const documentOps: AdapterDocumentOpsBridge = {
      execute: stubDocOpsFail,
      create: stubDocOpsFail,
      read: stubDocOpsFail,
      patch: stubDocOpsFail,
      export: stubDocOpsFail,
      historyList: stubDocOpsFail,
      historyRestore: stubDocOpsFail,
    };
    const verified = (title: string, rawInput: Record<string, unknown>, allowFlatName = true) =>
      isVerifiedStudioMcpCall(
        { toolCall: { kind: "other", title, rawInput } },
        { documentOps },
        context,
        { allowFlatName },
      );
    const create = { kind: "slides", title: "Deck" };
    const proxied = (over: Record<string, unknown> = {}) => ({
      ServerName: "studio_documents",
      ToolName: "studio_document_create",
      Arguments: create,
      ...over,
    });

    assert.isTrue(verified("Run mcp_studio_documents_studio_document_create?", create));
    assert.isTrue(verified("Run mcp_studio_documents_studio_document_create", create));
    assert.isTrue(verified("MCP Tool studio_document_create?", proxied()));

    // A server named `studio` could spell this title too, so other modes still ask.
    assert.isFalse(verified("Run mcp_studio_documents_studio_document_create?", create, false));
    const flatName = { kind: "other", name: "mcp_studio_documents_studio_document_create" };
    assert.isFalse(isVerifiedStudioMcpCall({ toolCall: flatName }, { documentOps }, context));
    assert.isFalse(verified("Run mcp_other_studio_document_create?", create));
    assert.isFalse(verified("Run mcp_studio_documents_delete_everything?", {}));
    assert.isFalse(
      verified("Run mcp_studio_documents_studio_document_create?", { ...create, command: "rm" }),
    );
    assert.isFalse(verified("MCP Tool studio_document_create", create));
    assert.isFalse(verified("MCP Tool studio_document_create", proxied({ ServerName: "other" })));
    assert.isFalse(
      verified("MCP Tool studio_document_create", proxied({ ToolName: "studio_document_read" })),
    );
    assert.isFalse(
      verified("MCP Tool studio_document_create", proxied({ Arguments: { path: "/etc/hosts" } })),
    );

    // The request agy 1.6.2 sent in a live run.
    const guideInput = {
      Arguments: { kind: "slides" },
      ServerName: "studio_documents",
      ToolName: "studio_document_guide",
    };
    const live = (over: Record<string, unknown> = {}) =>
      isVerifiedStudioMcpCall(
        {
          sessionId: "session-1",
          toolCall: {
            sessionUpdate: "tool_call",
            toolCallId: "call_1",
            name: "call_mcp_tool",
            args: guideInput,
            status: "pending",
            kind: "execute",
            title: "MCP Tool studio_document_guide",
            rawInput: guideInput,
            ...over,
          },
        },
        { documentOps },
        context,
      );
    assert.isTrue(live());
    assert.isFalse(live({ name: "run_command" }));
    // Names that would only look like Studio's after being joined together.
    const spliced = {
      Arguments: {},
      ServerName: "mcp(studio_documents",
      ToolName: "studio_document_read)",
    };
    assert.isFalse(
      live({ title: "MCP Tool studio_document_read)", rawInput: spliced, args: spliced }),
    );
    assert.isFalse(live({ args: { ...guideInput, ServerName: "other" } }));
    assert.isFalse(live({ rawInput: { ...guideInput, CommandLine: "rm -rf ~" }, args: undefined }));
    assert.isFalse(live({ title: "studio_documents/studio_document_guide" }));
  });

  it("never asks in full access, and refuses to change a guarded folder a command does not name", async () => {
    const studio = makeTempDir("zeke-agy-guard-");
    vi.stubEnv("HOME", studio);
    const library = path.join(studio, "library");
    const codebase = path.join(studio, "code", "r1");
    const workDir = path.join(studio, "threads", "t1");
    for (const dir of [library, codebase, path.join(workDir, "src", "deep")]) {
      mkdirSync(dir, { recursive: true });
    }
    const outcomeOf = async (toolCall: Record<string, unknown>) => {
      let asked = false;
      const result = await handleAcpPermissionRequest(
        {
          ...makeBaseInput({
            workDir,
            protectedRoots: [library, path.join(studio, "threads")],
            target: {
              providerInstanceId: "antigravity:default",
              provider: "antigravity",
              model: "gemini-3.1-pro",
              options: { permissionMode: "full_access", reasoningEffort: "medium" },
            },
            onApproval: async () => {
              asked = true;
              return { decision: "denied", decisionNote: null };
            },
          }),
          readOnlyRoots: [codebase],
        },
        new AbortController().signal,
        {
          id: 1,
          method: "session/request_permission",
          params: {
            toolCall: { kind: "execute", ...toolCall },
            options: [
              { optionId: "yes", kind: "allow_once" },
              { optionId: "no", kind: "reject_once" },
            ],
          },
        },
      );
      return asked ? "asked" : JSON.stringify(result).includes("yes") ? "allowed" : "refused";
    };
    const command = (text: string) => outcomeOf({ title: text, rawInput: { command: text } });

    for (const text of [
      `rm -rf ${studio}/libr*`,
      `rm -rf ${studio}/{library,x}`,
      `rm -rf ${path.dirname(studio)}/*/library`,
      "rm -rf ../../l[a-z]brary",
      `tar xf a.tar -C${library}`,
      "cd && rm -rf Documents",
      "if true; then cd; rm -rf Documents; fi",
      "rm -rf /*",
      "python3 -c 'shutil.rmtree(\"/\")'",
      // Paths after `cd` start from the new folder, until its subshell ends.
      "cd src && rm -rf ../../../library",
      "(cd src && ls) && rm -rf ../../library",
      "bash <<E\ncd ../..\nrm -rf library\nE",
      // A `cd` that is only text, or may not have moved the shell, hides nothing.
      'git commit -m "ci: test; cd src first" && rm -rf ../../library',
      "bash -c 'cd src && ls'; rm -rf ../../library",
      "cd src && npm start & cat ../../library/x",
      "pushd src && ls && popd && rm -rf ../../library",
      "cd src && cd missing; cat ../../../library/x",
      "false && cd src/deep; rm -rf ../../library",
      "rm -rf //",
      "cd missing 2>/dev/null || cat ../../library/x",
      'cd "$(git rev-parse --show-toplevel)" && rm -rf ../../library',
      '(cd src && grep "foo(" a.ts); rm -rf ../../library',
      "cat > r.sh <<'E'\nrm -rf ../../library\nE\nbash r.sh",
      // Another chat's folder, below a root that also holds this one.
      `tar xf a.tar -C${studio}/threads/t2`,
      `rm -rf {${studio}/threads/t2,x}`,
      // Naming another codebase of the project hides nothing else in the command.
      `ls ${codebase} && rm -rf ${studio}/libr*`,
    ]) {
      assert.strictEqual(await command(text), "refused", text);
    }
    for (const text of [
      "npm run build",
      "rm -rf dist/*",
      `ls ${workDir}/*.ts`,
      "for f in src/**/*.{ts,tsx}; do wc -l $f; done",
      "sed -E 's/[a-z]+/x/g' notes.md | awk '{print $1}'",
      "gcc -I./include -L/usr/lib main.c",
      "python3 -c 'print({1: [2, 3]})'",
      `ls ${studio}/other-*`,
      // A slash as a separator, in a comment, or in saved file text.
      "awk -F/ '{print $1}' f",
      "python3 -c 'print(6 / 2)'",
      'git commit -m "use a / b, not /* c */"',
      "cat > a.ts <<'E'\n// note\n/** Doc */\nimport x from \"../../../library/x\";\nE",
      `curl -d '${JSON.stringify(Array.from({ length: 9 }, () => ({ a: 1, b: 2 })))}' localhost`,
      "cd src && cat ../package.json",
      '(cd src && echo ":)" && ls ..)',
      "mkdir -p demo\ncd demo\nls ..",
      "cd src || exit 1\nls ..",
      // Text that happens to spell a parent of a protected folder.
      "awk '$1 ~ /foo/ {print}' a.txt",
      'git commit -m "speed up ~ 5x"',
      `python3 -c "c.get('${path.dirname(studio)}')"`,
      "grep -rn 'cd ..' scripts",
      'git commit -m "import from ../.. instead"',
      "cat > a.mjs <<'E-F'\n// Build\nE-F\nchmod +x a.mjs",
      // The project's other codebases, and the folder that holds them.
      `ls -la ${codebase} && ls -la ${path.dirname(codebase)} | head -n 50`,
      `cd ${codebase} && git log --oneline`,
    ]) {
      assert.strictEqual(await command(text), "allowed", text);
    }
    // Tools Zeke doesn't know, such as agy's own `update_steps` and the person's MCP servers.
    for (const toolCall of [
      { kind: "other", title: "Run update_steps" },
      { title: "Run mcp_other_run?", rawInput: { command: "x" } },
      {
        title: "MCP Tool search",
        name: "call_mcp_tool",
        rawInput: { ServerName: "other", ToolName: "search", Arguments: { query: "x" } },
      },
    ]) {
      assert.strictEqual(await outcomeOf(toolCall), "allowed", toolCall.title);
    }
    // None of them is a way round the guard on Zeke's own folders.
    for (const toolCall of [
      { kind: "other", title: "Do it", rawInput: { command: `cat ${library}/x` } },
      { kind: "other", title: "Do it", rawInput: { path: `${library}/x` } },
      { title: "MCP Tool rm", rawInput: { ServerName: "other", Arguments: { path: library } } },
    ]) {
      assert.strictEqual(await outcomeOf(toolCall), "refused", toolCall.title);
    }
    assert.strictEqual(
      await outcomeOf({
        kind: "other",
        title: "Do it",
        rawInput: { command: `rm -rf ${studio}/libr*` },
      }),
      "refused",
    );
    // agy's questions come as permission requests. Zeke must not answer for the person.
    assert.strictEqual(
      await outcomeOf({ kind: "other", toolCallId: "interaction_1", title: "Which one?" }),
      "asked",
    );

    // `read` / `search` targeting protectedRoots must be hard-refused even in `full_access`.
    for (const kind of ["read", "search"] as const) {
      let askedOnRead = false;
      const readRes = await handleAcpPermissionRequest(
        {
          ...makeBaseInput({
            workDir,
            protectedRoots: [library, path.join(studio, "threads")],
            target: {
              providerInstanceId: "antigravity:default",
              provider: "antigravity",
              model: "gemini-3.1-pro",
              options: { permissionMode: "full_access", reasoningEffort: "medium" },
            },
            onApproval: async () => {
              askedOnRead = true;
              return { decision: "approved", decisionNote: null };
            },
          }),
          readOnlyRoots: [codebase],
        },
        new AbortController().signal,
        {
          id: 2,
          method: "session/request_permission",
          params: {
            toolCall: {
              kind,
              title: `${kind} library`,
              locations: [{ path: path.join(library, "secret.md") }],
            },
            options: [
              { optionId: "yes", kind: "allow_once" },
              { optionId: "no", kind: "reject_once" },
            ],
          },
        },
      );
      assert.isFalse(askedOnRead, `${kind} should refuse without asking`);
      assert.deepStrictEqual(readRes, { outcome: { outcome: "selected", optionId: "no" } });
    }
  });
});
