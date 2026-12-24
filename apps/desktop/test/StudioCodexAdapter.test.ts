import type { RunnerProviderCapability, StudioActivityItem } from "@zeke/shared";
import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, assert, describe, it } from "vitest";
import { isRecord } from "../src/runner/adapters/adapterUtils.ts";
import { makeCodexCliSpec, probeProviderCapability } from "../src/runner/adapters/cliDiscovery.ts";
import { parseCodexAccount, probeCodexAccount } from "../src/runner/adapters/codexAccount.ts";
import { codexDescriptor, makeCodexAdapter } from "../src/runner/adapters/codexAdapter.ts";
import {
  mapCodexPermissionPolicy,
  resolveCodexTurnEffort,
} from "../src/runner/adapters/codexProtocol.ts";
import {
  createProbeTracker,
  parseCodexModelCatalog,
} from "../src/runner/adapters/modelDiscovery.ts";
import type {
  AdapterApprovalOutcome,
  AdapterApprovalRequest,
} from "../src/runner/HarnessAdapter.ts";
import {
  chatgptAccount,
  codexAccountDeps,
  codexExecOk as ok,
  codexSignedOutAccount,
  createDeferred as deferred,
  makeCodexRunInput as makeBaseInput,
  makeMockCodexRpcServer as makeMockRpcServer,
  makeReadyCodexDeps,
  type MockCodexRpcServer,
  writeExecutableNodeScript as writeExecutableScript,
} from "./studioCodexTestHelpers.ts";
import { cleanupTempDirs, makeTempDir, waitFor } from "./studioRunnerTestHelpers.ts";

const probeTracker = createProbeTracker();

afterEach(() => {
  probeTracker.terminateAll();
  cleanupTempDirs();
});

describe("Codex Adapter Contract, Discovery & Effort Mapping", () => {
  it("exposes accurate HarnessAdapterDescriptor and 4-state CLI discovery without leaking emails", async () => {
    const spec = makeCodexCliSpec(probeTracker);

    const notInstalled = await probeProviderCapability(spec, {
      deps: { resolvedPath: () => "/nonexistent", findBinary: () => null },
    });
    assert.strictEqual(notInstalled.status, "not_installed");
    assert.strictEqual(notInstalled.authCommand, "codex login");
    assert.include(notInstalled.installCommand ?? "", "chatgpt.com/codex/install.sh");

    const oldVersion = await probeProviderCapability(spec, {
      deps: {
        resolvedPath: () => "/opt/homebrew/bin",
        findBinary: () => "/opt/homebrew/bin/codex",
        execProbe: async () => ok("codex-cli 0.99.0"),
      },
    });
    assert.strictEqual(oldVersion.status, "unsupported_version");
    assert.strictEqual(oldVersion.minimumVersion, "0.100.0");

    let capturedCodexHome: string | undefined;
    const signedOut = await probeProviderCapability(spec, {
      configDir: "/tmp/custom-codex-home",
      deps: {
        resolvedPath: () => "/opt/homebrew/bin",
        findBinary: () => "/opt/homebrew/bin/codex",
        execProbe: async (_bin, _args, opts) => {
          capturedCodexHome = opts.env.CODEX_HOME;
          return ok("codex-cli 0.177.4");
        },
        probeAuth: async ({ env }) => {
          assert.strictEqual(env.CODEX_HOME, "/tmp/custom-codex-home");
          return parseCodexAccount(codexSignedOutAccount);
        },
      },
    });
    assert.strictEqual(signedOut.status, "signed_out");
    assert.strictEqual(capturedCodexHome, "/tmp/custom-codex-home");

    const ready = await probeProviderCapability(spec, {
      deps: {
        resolvedPath: () => "/opt/homebrew/bin",
        findBinary: () => "/opt/homebrew/bin/codex",
        ...codexAccountDeps(() => chatgptAccount("private-user@example.com")),
      },
    });
    assert.strictEqual(ready.status, "ready");
    assert.notInclude(ready.detail ?? "", "private-user@example.com");

    const adapter = makeCodexAdapter({ discoveryDeps: makeReadyCodexDeps() });
    assert.deepStrictEqual(adapter.descriptor, codexDescriptor);
    assert.strictEqual(adapter.provider, "codex");
    assert.strictEqual(adapter.kind, "local_cli");
    const cap: RunnerProviderCapability = await adapter.probeCapability();
    assert.strictEqual(cap.status, "ready");
    assert.deepStrictEqual(cap.models, ["gpt-6.3-astra"]);
    adapter.dispose?.();
  });

  it("discovers live Codex models and reasoning efforts via model/list and cleans up timed-out probes", async () => {
    const parsed = parseCodexModelCatalog({
      data: [
        {
          id: "gpt-6.3-astra",
          displayName: "GPT-6.3-Astra",
          description: "Capable\nmodel",
          hidden: false,
          isDefault: true,
          supportedReasoningEfforts: [
            { reasoningEffort: "low" },
            { reasoningEffort: "medium" },
            { reasoningEffort: "high" },
            { reasoningEffort: "xhigh" },
            { reasoningEffort: "max" },
          ],
        },
        {
          id: "gpt-5.3-codex",
          displayName: "GPT-5.3 Codex",
          hidden: false,
          supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "xhigh" }],
        },
        {
          id: "hidden-internal",
          displayName: "Hidden",
          hidden: true,
          supportedReasoningEfforts: [],
        },
        {
          id: "gpt-no-effort",
          displayName: "No Effort",
          hidden: false,
          supportedReasoningEfforts: [],
        },
      ],
    });
    assert.deepStrictEqual(
      parsed.models.map((m) => m.id),
      ["gpt-6.3-astra", "gpt-5.3-codex", "gpt-no-effort"],
    );
    assert.strictEqual(parsed.models[0]?.description, "Capable model");
    assert.deepStrictEqual(parsed.models[0]?.supportedEfforts, ["low", "medium", "high", "max"]);
    assert.deepStrictEqual(parsed.models[1]?.supportedEfforts, ["low", "max"]);
    assert.strictEqual(parsed.models[2]?.supportsEffort, false);
    assert.deepStrictEqual(parsed.rawWireEffortsByModel.get("gpt-5.3-codex"), ["low", "xhigh"]);
    assert.deepStrictEqual(parsed.rawWireEffortsByModel.get("gpt-6.3-astra"), [
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);

    const dir = makeTempDir("zeke-codex-model-probe-");
    const mockCodex = writeExecutableScript(
      dir,
      "codex",
      `
      let buf = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        buf += chunk;
        for (const line of buf.split("\\n").slice(0, -1)) {
          const msg = JSON.parse(line);
          if (msg.method === "initialize") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
          } else if (msg.method === "account/read") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { account: { type: "apiKey" } } }) + "\\n");
          } else if (msg.method === "model/list") {
            if (!msg.params || !msg.params.cursor) {
              process.stdout.write(JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  data: [{
                    id: "gpt-live-1",
                    displayName: "GPT Live 1",
                    description: "Page 1",
                    isDefault: true,
                    hidden: false,
                    supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "xhigh" }],
                  }],
                  nextCursor: "page-2",
                },
              }) + "\\n");
            } else {
              process.stdout.write(JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  data: [{
                    id: "gpt-live-2",
                    displayName: "GPT Live 2",
                    description: "Page 2",
                    hidden: false,
                    supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
                  }],
                  nextCursor: null,
                },
              }) + "\\n");
            }
          }
        }
        buf = buf.slice(buf.lastIndexOf("\\n") + 1);
      });
      `,
    );

    const { catalog } = await probeCodexAccount(
      {
        binaryPath: mockCodex,
        env: process.env,
        timeoutMillis: 10_000,
        modelTimeoutMillis: 10_000,
      },
      probeTracker,
    );
    const discovered = catalog?.models;
    assert.deepStrictEqual(
      discovered?.map((m) => m.id),
      ["gpt-live-1", "gpt-live-2"],
    );
    assert.deepStrictEqual(discovered?.[0]?.supportedEfforts, ["low", "max"]);

    const hanging = writeExecutableScript(dir, "codex-hang", `setInterval(() => {}, 1000);`);
    const timedOut = await probeCodexAccount(
      { binaryPath: hanging, env: process.env, timeoutMillis: 100, modelTimeoutMillis: 50 },
      probeTracker,
    );
    assert.isFalse(timedOut.signedIn);
    assert.isNull(timedOut.catalog);
  });

  it("reverse-maps xhigh/max cleanly and visibly clamps or omits unsupported reasoning effort", async () => {
    const rawMap = new Map<string, ReadonlyArray<string>>([
      ["model-direct-max", ["low", "medium", "high", "xhigh", "max"]],
      ["model-xhigh-only", ["low", "medium", "high", "xhigh"]],
      ["model-high-cap", ["low", "medium", "high"]],
    ]);
    const infos = [
      {
        id: "model-direct-max",
        label: "Direct Max",
        description: null,
        supportsEffort: true,
        supportedEfforts: ["low", "medium", "high", "max"] as const,
      },
      {
        id: "model-xhigh-only",
        label: "XHigh Only",
        description: null,
        supportsEffort: true,
        supportedEfforts: ["low", "medium", "high", "max"] as const,
      },
      {
        id: "model-high-cap",
        label: "High Cap",
        description: null,
        supportsEffort: true,
        supportedEfforts: ["low", "medium", "high"] as const,
      },
      {
        id: "model-no-effort",
        label: "No Effort",
        description: null,
        supportsEffort: false,
      },
    ];

    const r1 = resolveCodexTurnEffort({
      modelId: "model-direct-max",
      requestedEffort: "max",
      modelInfos: infos,
      rawWireEffortsByModel: rawMap,
    });
    assert.strictEqual(r1.wireEffort, "max");
    assert.isNull(r1.note);

    const r2 = resolveCodexTurnEffort({
      modelId: "model-xhigh-only",
      requestedEffort: "max",
      modelInfos: infos,
      rawWireEffortsByModel: rawMap,
    });
    assert.strictEqual(r2.wireEffort, "xhigh");
    assert.isNull(r2.note);

    const r3 = resolveCodexTurnEffort({
      modelId: "model-high-cap",
      requestedEffort: "max",
      modelInfos: infos,
      rawWireEffortsByModel: rawMap,
    });
    assert.strictEqual(r3.wireEffort, "high");
    assert.strictEqual(r3.effectiveEffort, "high");
    assert.isNotNull(r3.note);
    assert.include(r3.note?.detail ?? "", "high");

    const r4 = resolveCodexTurnEffort({
      modelId: "model-no-effort",
      requestedEffort: "high",
      modelInfos: infos,
      rawWireEffortsByModel: rawMap,
    });
    assert.isUndefined(r4.wireEffort);
    assert.isNotNull(r4.note);

    // End-to-end turn emits a visible note activity and sends clamped effort to turn/start.
    const workDir = makeTempDir("zeke-codex-effort-");
    const sentTurnParams: Array<Record<string, unknown>> = [];
    let effortTurnSeq = 0;
    const adapter = makeCodexAdapter({
      discoveryDeps: makeReadyCodexDeps({
        models: [
          {
            id: "model-high-cap",
            supportsEffort: true,
            supportedEfforts: ["low", "medium", "high"],
          },
          { id: "model-no-effort", supportsEffort: false },
        ],
      }),
      spawnServer: async () =>
        makeMockRpcServer((msg, send) => {
          const method = typeof msg.method === "string" ? msg.method : "";
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (method === "thread/start") {
            send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-effort" } } });
          } else if (method === "turn/start") {
            effortTurnSeq += 1;
            const turnId = `turn-effort-${effortTurnSeq}`;
            if (isRecord(msg.params)) {
              sentTurnParams.push(msg.params);
            }
            send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } });
            send({
              jsonrpc: "2.0",
              method: "turn/completed",
              params: { threadId: "thr-effort", turn: { id: turnId, status: "completed" } },
            });
          }
        }),
    });

    await adapter.probeCapability();
    const activities: Array<StudioActivityItem> = [];
    const handle1 = await adapter.startRun(
      makeBaseInput({
        runId: "run-clamp",
        workDir,
        target: {
          providerInstanceId: "codex:default",
          provider: "codex",
          model: "model-high-cap",
          options: { permissionMode: "supervised", reasoningEffort: "max" },
        },
        onActivity: (item) => activities.push(item),
      }),
    );
    await handle1.done;

    assert.strictEqual(sentTurnParams[0]?.effort, "high");
    assert.isTrue(
      activities.some((a) => a.kind === "note" && a.title.includes("high")),
      "expected visible note activity when clamping effort",
    );

    const activities2: Array<StudioActivityItem> = [];
    const handle2 = await adapter.startRun(
      makeBaseInput({
        runId: "run-no-effort",
        workDir,
        target: {
          providerInstanceId: "codex:default",
          provider: "codex",
          model: "model-no-effort",
          options: { permissionMode: "supervised", reasoningEffort: "high" },
        },
        onActivity: (item) => activities2.push(item),
      }),
    );
    await handle2.done;

    assert.isUndefined(sentTurnParams[1]?.effort);
    assert.isTrue(activities2.some((a) => a.kind === "note"));
    adapter.dispose?.();
  });
});

describe("Codex Sandbox, Protected Roots & Approval Mediation", () => {
  it("maps full_access to danger-full-access with standard protectedRoots and keeps escalation enabled when readOnlyRoots require workspace-write", () => {
    const scopeDir = makeTempDir("zeke-codex-sandbox-");
    const workDir = path.join(scopeDir, "chats", "chat-1", "work");
    const libraryDir = path.join(scopeDir, "library");
    const readOnlyDir = path.join(makeTempDir("zeke-codex-readonly-"), "sibling-repo");
    const nestedReadOnlyDir = path.join(workDir, "nested-readonly");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(libraryDir, { recursive: true });
    mkdirSync(readOnlyDir, { recursive: true });
    mkdirSync(nestedReadOnlyDir, { recursive: true });
    const canonicalWork = realpathSync.native(workDir);

    const supervised = mapCodexPermissionPolicy("supervised", workDir, [scopeDir, libraryDir]);
    assert.strictEqual(supervised.approvalPolicy, "untrusted");
    assert.strictEqual(supervised.sandbox, "read-only");
    assert.deepStrictEqual(supervised.sandboxPolicy, { type: "readOnly", networkAccess: false });

    const allowEdits = mapCodexPermissionPolicy("allow_edits", workDir, [scopeDir, libraryDir]);
    assert.strictEqual(allowEdits.approvalPolicy, "untrusted");
    assert.strictEqual(allowEdits.sandbox, "workspace-write");
    assert.deepStrictEqual(allowEdits.sandboxPolicy.writableRoots, [canonicalWork]);
    assert.strictEqual(allowEdits.sandboxPolicy.networkAccess, false);
    assert.strictEqual(allowEdits.sandboxPolicy.excludeTmpdirEnvVar, true);

    const autoPolicy = mapCodexPermissionPolicy("auto", workDir, [scopeDir, libraryDir]);
    assert.strictEqual(autoPolicy.approvalPolicy, "on-request");
    assert.strictEqual(autoPolicy.approvalsReviewer, "user");
    assert.strictEqual(autoPolicy.sandbox, "workspace-write");

    // Standard `protectedRoots` keep `danger-full-access` paired with `approvalPolicy: "untrusted"`
    // so Studio's pre-execution handler gates every command and file write instead of bypassing protected roots.
    const fullWithProtectedRoots = mapCodexPermissionPolicy("full_access", workDir, [
      scopeDir,
      libraryDir,
    ]);
    assert.strictEqual(fullWithProtectedRoots.sandbox, "danger-full-access");
    assert.deepStrictEqual(fullWithProtectedRoots.sandboxPolicy, { type: "dangerFullAccess" });
    assert.strictEqual(fullWithProtectedRoots.approvalPolicy, "untrusted");
    assert.strictEqual(fullWithProtectedRoots.approvalsReviewer, "user");

    // When `readOnlyRoots` are active, `full_access` keeps `workspace-write` AND enables escalation approvals
    // so Codex can ask the user instead of failing silently.
    const fullWithReadOnly = mapCodexPermissionPolicy(
      "full_access",
      workDir,
      [scopeDir, libraryDir],
      { readOnlyRoots: [readOnlyDir] },
    );
    assert.strictEqual(fullWithReadOnly.sandbox, "workspace-write");
    assert.strictEqual(fullWithReadOnly.sandboxPolicy.type, "workspaceWrite");
    assert.deepStrictEqual(fullWithReadOnly.sandboxPolicy.writableRoots, [canonicalWork]);
    assert.strictEqual(fullWithReadOnly.sandboxPolicy.networkAccess, true);
    assert.strictEqual(fullWithReadOnly.sandboxPolicy.excludeTmpdirEnvVar, true);
    assert.deepStrictEqual(fullWithReadOnly.approvalPolicy, {
      granular: {
        sandbox_approval: true,
        rules: false,
        skill_approval: false,
        request_permissions: true,
        mcp_elicitations: true,
      },
    });

    // A read-only root nested strictly inside `workDir` still fails closed to `read-only` + `untrusted`.
    const fullWithNestedReadOnly = mapCodexPermissionPolicy(
      "full_access",
      workDir,
      [scopeDir, libraryDir],
      { readOnlyRoots: [nestedReadOnlyDir] },
    );
    assert.strictEqual(fullWithNestedReadOnly.sandbox, "read-only");
    assert.strictEqual(fullWithNestedReadOnly.approvalPolicy, "untrusted");

    const fullUnprotected = mapCodexPermissionPolicy("full_access", workDir, []);
    assert.strictEqual(fullUnprotected.sandbox, "danger-full-access");
    assert.deepStrictEqual(fullUnprotected.sandboxPolicy, { type: "dangerFullAccess" });
  });

  it("blocks protectedRoots & symlinks in fileChange/permissions approvals and mediates allow-once, deny, and cancel safely", async () => {
    const scopeDir = makeTempDir("zeke-codex-approvals-");
    const workDir = path.join(scopeDir, "chats", "chat-1", "work");
    const libraryDir = path.join(scopeDir, "library");
    const importsDir = path.join(scopeDir, "imports");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(libraryDir, { recursive: true });
    mkdirSync(importsDir, { recursive: true });
    const escapeLink = path.join(workDir, "escape-lib");
    symlinkSync(libraryDir, escapeLink);

    const responsesById = new Map<number, unknown>();
    const serverRef: { current?: MockCodexRpcServer } = {};
    const turnReady = deferred();

    const adapter = makeCodexAdapter({
      discoveryDeps: makeReadyCodexDeps(),
      spawnServer: async () => {
        const srv = makeMockRpcServer((msg, send) => {
          if (typeof msg.id === "number" && msg.method === undefined) {
            responsesById.set(msg.id, msg.result);
            return;
          }
          const method = typeof msg.method === "string" ? msg.method : "";
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (method === "thread/start") {
            send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-ap" } } });
          } else if (method === "turn/start") {
            send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-ap" } } });
            turnReady.resolve();
          } else if (method === "turn/interrupt") {
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          }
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

    let callIndex = 0;
    const ac = new AbortController();
    let terminalStatus: string | undefined;

    try {
      const handle = await adapter.startRun(
        makeBaseInput({
          runId: "run-ap",
          workDir,
          protectedRoots: [scopeDir, libraryDir, importsDir],
          abortSignal: ac.signal,
          onApproval: async (req) => {
            prompted.push(req);
            callIndex += 1;
            if (callIndex === 1) {
              return { decision: "approved", decisionNote: null };
            }
            if (callIndex === 2) {
              return { decision: "denied", decisionNote: "Not now" };
            }
            return await pendingCancelApproval.promise;
          },
          onApprovalSettled: (id) => settledIds.push(id),
          onTerminal: (info) => {
            terminalStatus = info.status;
          },
        }),
      );
      await turnReady.promise;

      // 1. item/started delivers fileChange path inside libraryDir; approval only carries itemId -> MUST decline without prompting!
      serverRef.current?.send({
        jsonrpc: "2.0",
        method: "item/started",
        params: {
          threadId: "thr-ap",
          turnId: "turn-ap",
          item: {
            type: "fileChange",
            id: "fc-protected",
            changes: [{ path: path.join(libraryDir, "secret.md"), kind: "update", diff: "" }],
          },
        },
      });
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 101,
        method: "item/fileChange/requestApproval",
        params: { threadId: "thr-ap", turnId: "turn-ap", itemId: "fc-protected" },
      });

      // 2. Symlink escape in grantRoot -> MUST decline without prompting!
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 102,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: "thr-ap",
          turnId: "turn-ap",
          itemId: "fc-sym",
          grantRoot: path.join(escapeLink, "evil.md"),
        },
      });

      // 3. item/permissions/requestApproval asking write to importsDir -> MUST return empty grant without prompting!
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 103,
        method: "item/permissions/requestApproval",
        params: {
          threadId: "thr-ap",
          turnId: "turn-ap",
          itemId: "perm-1",
          permissions: {
            network: null,
            fileSystem: { read: null, write: [importsDir] },
          },
        },
      });

      await waitFor(
        () => responsesById.has(101) && responsesById.has(102) && responsesById.has(103),
      );
      assert.deepStrictEqual(responsesById.get(101), { decision: "decline" });
      assert.deepStrictEqual(responsesById.get(102), { decision: "decline" });
      assert.deepStrictEqual(responsesById.get(103), { permissions: {}, scope: "turn" });
      assert.lengthOf(prompted, 0);
      assert.lengthOf(settledIds, 0);

      // 4. Command approval -> approved (allow once: "accept", NEVER "acceptForSession"), settled once.
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 104,
        method: "item/commandExecution/requestApproval",
        params: { threadId: "thr-ap", turnId: "turn-ap", command: "ls -la", cwd: workDir },
      });
      await waitFor(() => responsesById.has(104));
      assert.deepStrictEqual(responsesById.get(104), { decision: "accept" });
      assert.lengthOf(prompted, 1);
      assert.lengthOf(settledIds, 1);

      // 5. In-bounds file change approval -> denied -> "decline", settled once.
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 105,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: "thr-ap",
          turnId: "turn-ap",
          itemId: "fc-ok",
          changes: [{ path: path.join(workDir, "draft.md") }],
        },
      });
      await waitFor(() => responsesById.has(105));
      assert.deepStrictEqual(responsesById.get(105), { decision: "decline" });
      assert.lengthOf(prompted, 2);
      assert.lengthOf(settledIds, 2);

      // 6. Pending approval cancelled mid-flight -> returns "cancel", NO emitApprovalSettled, ZERO unhandledRejection!
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 106,
        method: "item/commandExecution/requestApproval",
        params: { threadId: "thr-ap", turnId: "turn-ap", command: "sleep 10", cwd: workDir },
      });
      await waitFor(() => prompted.length === 3);

      ac.abort("user_stop");
      await waitFor(() => responsesById.has(106));
      assert.deepStrictEqual(responsesById.get(106), { decision: "cancel" });
      // Reject the underlying requestApproval promise AFTER abort to prove zero UnhandledPromiseRejection.
      pendingCancelApproval.reject(new Error("run_cancelled"));
      await new Promise((r) => setTimeout(r, 20));
      await handle.done;

      assert.strictEqual(terminalStatus, "cancelled");
      assert.lengthOf(settledIds, 2, "must NEVER emit ApprovalSettled for cancelled approval");
      assert.lengthOf(unhandledRejections, 0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      adapter.dispose?.();
    }
  });

  it("blocks ancestor directory grants, malformed fileSystem permissions, and command additionalPermissions in full_access; spawns pooled daemon in tmpdir", async () => {
    const parentRoot = makeTempDir("zeke-codex-anc-");
    const studioRoot = path.join(parentRoot, "studio");
    const siblingDir = path.join(parentRoot, "sibling");
    const workDir = path.join(studioRoot, "srv", "acct", "ws", "chats", "chat1", "work");
    const libraryDir = path.join(studioRoot, "srv", "acct", "ws", "library");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(libraryDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    symlinkSync(siblingDir, path.join(workDir, "link"));

    const responsesById = new Map<unknown, unknown>();
    let spawnedCwd: string | undefined;
    let promptCount = 0;
    let turnStarted = false;
    const serverRef: { current: MockCodexRpcServer | undefined } = { current: undefined };

    const adapter = makeCodexAdapter({
      discoveryDeps: makeReadyCodexDeps(),
      spawnServer: async (opts) => {
        spawnedCwd = opts.cwd;
        const srv = makeMockRpcServer((msg, send) => {
          if (msg.method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (msg.method === "thread/start") {
            send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-sec" } } });
          } else if (msg.method === "turn/start") {
            turnStarted = true;
            send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-sec" } } });
          } else if (msg.id !== undefined && msg.method === undefined) {
            responsesById.set(msg.id, msg.result);
          }
        });
        serverRef.current = srv;
        return srv;
      },
    });

    try {
      const handle = await adapter.startRun(
        makeBaseInput({
          workDir,
          protectedRoots: [studioRoot, libraryDir],
          target: {
            providerInstanceId: "codex:default",
            provider: "codex",
            model: "gpt-6.3-astra",
            options: { permissionMode: "full_access", reasoningEffort: "medium" },
          },
          onApproval: async () => {
            promptCount += 1;
            return { decision: "approved", decisionNote: null };
          },
        }),
      );

      await waitFor(() => turnStarted);
      assert.strictEqual(spawnedCwd, tmpdir());

      // 1. Ancestor `grantRoot` enclosing `studioRoot` in `full_access` -> MUST decline without prompting.
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 201,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: "thr-sec",
          turnId: "turn-sec",
          itemId: "fc-anc",
          grantRoot: parentRoot,
        },
      });
      // 2. Ancestor `permissions.fileSystem.write` in `full_access` -> MUST return empty grant.
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 202,
        method: "item/permissions/requestApproval",
        params: {
          threadId: "thr-sec",
          turnId: "turn-sec",
          permissions: { fileSystem: { write: [parentRoot] } },
        },
      });
      // 3. Untrusted/non-string `permissions.fileSystem` shape -> MUST fail closed (never echo verbatim).
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 203,
        method: "item/permissions/requestApproval",
        params: {
          threadId: "thr-sec",
          turnId: "turn-sec",
          permissions: { fileSystem: { write: true, extraRoot: libraryDir } },
        },
      });
      // 4. `item/commandExecution/requestApproval` carrying `additionalPermissions` over `libraryDir` -> MUST decline.
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 204,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thr-sec",
          turnId: "turn-sec",
          command: "echo hi",
          cwd: workDir,
          additionalPermissions: { fileSystem: { write: [libraryDir] } },
        },
      });
      // 5. camelCase `movePath` targeting `libraryDir` -> MUST decline.
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 205,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: "thr-sec",
          turnId: "turn-sec",
          changes: [
            { path: path.join(workDir, "ok.txt"), movePath: path.join(libraryDir, "pwn.txt") },
          ],
        },
      });
      // 6. `symlink/..` VFS traversal escaping to `parentRoot` in `full_access` -> MUST decline/empty.
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 206,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: "thr-sec",
          turnId: "turn-sec",
          itemId: "fc-sym-dotdot",
          grantRoot: "link/..",
        },
      });
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 207,
        method: "item/permissions/requestApproval",
        params: {
          threadId: "thr-sec",
          turnId: "turn-sec",
          permissions: { fileSystem: { write: ["link/.."] } },
        },
      });
      // 7. Unknown `additionalPermissions` key & malformed `permissions.network` -> MUST fail closed.
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 208,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thr-sec",
          turnId: "turn-sec",
          command: "echo hi",
          cwd: workDir,
          additionalPermissions: { file_system: { write: [libraryDir] } },
        },
      });
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 209,
        method: "item/permissions/requestApproval",
        params: {
          threadId: "thr-sec",
          turnId: "turn-sec",
          permissions: { network: { enabled: true, extra: "nope" } },
        },
      });
      // 8. Valid `permissions.fileSystem` + `network` -> reconstructed cleanly with canonical path & `scope: "turn"`.
      serverRef.current?.send({
        jsonrpc: "2.0",
        id: 210,
        method: "item/permissions/requestApproval",
        params: {
          threadId: "thr-sec",
          turnId: "turn-sec",
          permissions: { fileSystem: { read: null, write: [workDir] }, network: { enabled: true } },
        },
      });

      await waitFor(
        () =>
          responsesById.has(201) &&
          responsesById.has(202) &&
          responsesById.has(203) &&
          responsesById.has(204) &&
          responsesById.has(205) &&
          responsesById.has(206) &&
          responsesById.has(207) &&
          responsesById.has(208) &&
          responsesById.has(209) &&
          responsesById.has(210),
      );
      assert.deepStrictEqual(responsesById.get(201), { decision: "decline" });
      assert.deepStrictEqual(responsesById.get(202), { permissions: {}, scope: "turn" });
      assert.deepStrictEqual(responsesById.get(203), { permissions: {}, scope: "turn" });
      assert.deepStrictEqual(responsesById.get(204), { decision: "decline" });
      assert.deepStrictEqual(responsesById.get(205), { decision: "decline" });
      assert.deepStrictEqual(responsesById.get(206), { decision: "decline" });
      assert.deepStrictEqual(responsesById.get(207), { permissions: {}, scope: "turn" });
      assert.deepStrictEqual(responsesById.get(208), { decision: "decline" });
      assert.deepStrictEqual(responsesById.get(209), { permissions: {}, scope: "turn" });
      assert.deepStrictEqual(responsesById.get(210), {
        permissions: {
          fileSystem: { write: [realpathSync.native(workDir)] },
          network: { enabled: true },
        },
        scope: "turn",
      });
      assert.strictEqual(promptCount, 1);

      serverRef.current?.send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId: "thr-sec", turn: { id: "turn-sec", status: "completed" } },
      });
      await handle.done;
    } finally {
      adapter.dispose?.();
    }
  });
});
