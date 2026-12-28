import type {
  RunnerModelInfo,
  RunnerProviderCapability,
  RunTarget,
  StudioPermissionMode,
  StudioProvider,
} from "@zeke/shared";
import { Effect } from "effect";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeFileStudioModelCache } from "../src/main/studio/studioCapabilityCache.ts";
import { computeStudioHandoffPreview } from "../src/main/studio/studioContextHandoff.ts";
import { makeDisconnectedCapability } from "../src/main/studio/studioProviderActions.ts";
import {
  antigravityDescriptor,
  makeAntigravityAdapter,
} from "../src/runner/adapters/antigravityAdapter.ts";
import { handleAcpPermissionRequest } from "../src/runner/adapters/antigravityPermissions.ts";
import { claudeCodeDescriptor } from "../src/runner/adapters/claudeCodeAdapter.ts";
import { opencodeDescriptor } from "../src/runner/adapters/opencodeAdapter.ts";
import { codexDescriptor, mapCodexPermissionPolicy } from "../src/runner/adapters/codexProtocol.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import {
  type AdapterApprovalRequest,
  clampRunTargetToDescriptor,
  makeHarnessRegistry,
} from "../src/runner/HarnessAdapter.ts";
import {
  type ActiveTurnController,
  createCodexTurnRouter,
} from "../src/runner/adapters/codexRouting.ts";
import { piDescriptor } from "../src/runner/adapters/piAdapter.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { evaluateStudioFileWritePolicy } from "../src/studio/fileWritePolicy.ts";
import {
  makeAntigravityRunInput,
  makeReadyAntigravityDeps,
  makeStandardMockAcpServer,
} from "./studioAntigravityTestHelpers.ts";
import { isRecord } from "../src/runner/adapters/adapterUtils.ts";
import { cleanupTempDirs, makeTempDir, waitForEffect } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

afterEach(() => {
  cleanupTempDirs();
});

const targetFor = (provider: StudioProvider, permissionMode: StudioPermissionMode): RunTarget => ({
  providerInstanceId: `${provider}:default`,
  provider,
  model: "model-1",
  options: { permissionMode },
});

const makeWorkspace = () => {
  const outer = makeTempDir("zeke-perm-tiers-");
  const workDir = path.join(outer, "chats", "c1", "work");
  const libraryDir = path.join(outer, "library");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(libraryDir, { recursive: true });
  writeFileSync(path.join(workDir, "existing.md"), "hi");
  return { workDir, libraryDir, readOnlyRoots: [libraryDir] };
};

describe("Studio file write policy in Auto", () => {
  it("edits inside the chat folder like Allow edits and still denies read-only folders", () => {
    const { workDir, libraryDir, readOnlyRoots } = makeWorkspace();
    const edit = evaluateStudioFileWritePolicy({
      workDir,
      targetPath: "existing.md",
      mode: "auto",
      readOnlyRoots,
      allowCreateInSupervised: false,
      canEnforceNewFileOnly: false,
    });
    expect(edit.decision).toBe("allow");

    for (const mode of ["auto", "full_access"] as const) {
      const denied = evaluateStudioFileWritePolicy({
        workDir,
        targetPath: path.join(libraryDir, "pwn.md"),
        mode,
        readOnlyRoots,
        allowCreateInSupervised: false,
        canEnforceNewFileOnly: false,
      });
      expect(denied.decision).toBe("deny");
    }

    // Outside the chat folder, Auto asks where Full access goes ahead.
    const outside = evaluateStudioFileWritePolicy({
      workDir,
      targetPath: path.join(makeTempDir("zeke-perm-outside-"), "x.md"),
      mode: "auto",
      readOnlyRoots,
      allowCreateInSupervised: false,
      canEnforceNewFileOnly: false,
    });
    expect(outside.decision).toBe("prompt");
  });
});

describe("Per-harness supported permission modes", () => {
  it("declares Auto only where the agent has one", () => {
    expect(codexDescriptor.supportedPermissionModes).toContain("auto");
    expect(claudeCodeDescriptor.supportedPermissionModes).toContain("auto");
    expect(opencodeDescriptor.supportedPermissionModes).not.toContain("auto");
    expect(antigravityDescriptor.supportedPermissionModes).toContain("auto");
    expect(piDescriptor.supportedPermissionModes).not.toContain("auto");
  });

  it("maps Codex Auto to its sandboxed on-request preset with its own reviewer", () => {
    const { workDir, readOnlyRoots } = makeWorkspace();
    const policy = mapCodexPermissionPolicy("auto", workDir, { readOnlyRoots });
    expect(policy.approvalPolicy).toBe("on-request");
    expect(policy.approvalsReviewer).toBe("auto_review");
    expect(policy.sandbox).toBe("workspace-write");
    expect(policy.sandboxPolicy).toMatchObject({
      type: "workspaceWrite",
      writableRoots: [realpathSync.native(workDir)],
      networkAccess: false,
    });
  });

  it("narrows a run target the harness cannot enforce before it reaches the adapter", () => {
    const piAuto = clampRunTargetToDescriptor(targetFor("pi", "auto"), piDescriptor);
    expect(piAuto.options.permissionMode).toBe("allow_edits");
    const codexAuto = targetFor("codex", "auto");
    expect(clampRunTargetToDescriptor(codexAuto, codexDescriptor)).toBe(codexAuto);
    const agyFull = targetFor("antigravity", "full_access");
    expect(clampRunTargetToDescriptor(agyFull, antigravityDescriptor)).toBe(agyFull);
  });

  it("stamps each probed capability with its adapter's modes", async () => {
    const registry = makeHarnessRegistry([
      makeFakeAdapter({ provider: "codex" }),
      makeFakeAdapter({
        provider: "antigravity",
        descriptorOverrides: { supportedPermissionModes: ["supervised"] },
      }),
    ]);
    const capabilities = await registry.probeAll();
    const byProvider = new Map(capabilities.map((cap) => [cap.provider, cap]));
    expect(byProvider.get("codex")?.supportedPermissionModes).toContain("auto");
    expect(byProvider.get("antigravity")?.supportedPermissionModes).toEqual(["supervised"]);
    expect(makeDisconnectedCapability("pi").supportedPermissionModes).not.toContain("auto");
  });
});

describe("What Antigravity asks in Auto", () => {
  it("puts it to the person, as agy has already decided the rest by itself", async () => {
    const { workDir } = makeWorkspace();
    const prompted: Array<AdapterApprovalRequest> = [];
    const input = makeAntigravityRunInput({
      workDir,
      target: targetFor("antigravity", "auto"),
      onApproval: async (req) => {
        prompted.push(req);
        return { decision: "denied", decisionNote: null };
      },
    });
    const options = [
      { optionId: "once", kind: "allow_once" },
      { optionId: "deny", kind: "reject_once" },
    ];
    const signal = new AbortController().signal;

    const edit = await handleAcpPermissionRequest(input, signal, {
      id: 1,
      method: "session/request_permission",
      params: {
        toolCall: { kind: "edit", title: "Edit", locations: [{ path: "existing.md" }] },
        options,
      },
    });
    expect(edit).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    expect(prompted).toHaveLength(1);

    const command = await handleAcpPermissionRequest(input, signal, {
      id: 2,
      method: "session/request_permission",
      params: {
        toolCall: { kind: "execute", title: "Run ls", rawInput: { command: "ls" } },
        options,
      },
    });
    expect(command).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    expect(prompted).toHaveLength(2);

    const read = await handleAcpPermissionRequest(input, signal, {
      id: 3,
      method: "session/request_permission",
      params: {
        toolCall: { kind: "read", title: "Read", locations: [{ path: "existing.md" }] },
        options,
      },
    });
    expect(read).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    expect(prompted).toHaveLength(3);
  });
});

const modesSetIn = async (permissionMode: StudioPermissionMode, offered: ReadonlyArray<string>) => {
  const set: Array<unknown> = [];
  const notes: Array<string> = [];
  const adapter = makeAntigravityAdapter({
    discoveryDeps: makeReadyAntigravityDeps(),
    spawnAcp: async () =>
      makeStandardMockAcpServer({
        sessionNewResult: {
          sessionId: "s",
          modes: { availableModes: offered.map((id) => ({ id })), currentModeId: "plan" },
        },
        onMethod: ({ method, params }) => {
          if (method === "session/set_mode") {
            set.push(isRecord(params) ? params.modeId : null);
          }
          return false;
        },
      }),
  });
  const run = await adapter.startRun(
    makeAntigravityRunInput({
      workDir: makeTempDir("zeke-agy-mode-"),
      target: targetFor("antigravity", permissionMode),
      onActivity: ({ title }) => notes.push(title),
    }),
  );
  await run.done;
  adapter.dispose?.();
  return { set, notes: notes.filter((title) => title.includes("asks more")) };
};

describe("Starting Antigravity in a mode", () => {
  it("uses agy's own Auto where it is offered, and says so where it isn't", async () => {
    const modes = ["default", "accept-edits", "auto", "plan"];
    expect(await modesSetIn("auto", modes)).toEqual({ set: ["auto"], notes: [] });
    expect(await modesSetIn("full_access", modes)).toEqual({ set: ["default"], notes: [] });
    expect(await modesSetIn("auto", ["auto", "plan"])).toEqual({ set: ["auto"], notes: [] });
    expect(await modesSetIn("auto", ["default", "plan"])).toEqual({
      set: ["default"],
      notes: ["Antigravity asks more than this mode does"],
    });
  });

  it("keeps Auto on resumed turns that omit modes, reads mode configOptions, and reports unconfirmed Auto distinctly", async () => {
    const workDir = makeTempDir("zeke-agy-resume-mode-");
    const modesSet: Array<unknown> = [];
    const notes: Array<{ readonly title: string; readonly detail: string | null | undefined }> = [];
    let turn = 0;
    const adapter = makeAntigravityAdapter({
      discoveryDeps: makeReadyAntigravityDeps(),
      spawnAcp: async () => {
        turn += 1;
        const currentTurn = turn;
        return makeStandardMockAcpServer({
          sessionNewResult: {
            sessionId: "acp-auto-resume",
            modes: {
              availableModes: [{ id: "default" }, { id: "auto" }],
              currentModeId: "default",
            },
          },
          onMethod: (msg, send) => {
            if (msg.method === "session/resume") {
              // ACP allows `session/resume` to omit `modes` entirely.
              send({
                jsonrpc: "2.0",
                id: msg.id,
                result: { sessionId: currentTurn === 2 ? "acp-auto-resume" : "acp-unseen" },
              });
              return true;
            }
            if (msg.method === "session/set_mode") {
              modesSet.push(isRecord(msg.params) ? msg.params.modeId : null);
            }
            return false;
          },
        });
      },
    });
    try {
      // Turn 1 (`session/new`) advertises Auto.
      await (
        await adapter.startRun(
          makeAntigravityRunInput({
            workDir,
            target: targetFor("antigravity", "auto"),
            onActivity: ({ title, detail }) => {
              if (title.includes("asks more")) {
                notes.push({ title, detail });
              }
            },
          }),
        )
      ).done;
      // Turn 2 (`session/resume`) omits `modes` -> reuses cached Auto capability.
      await (
        await adapter.startRun(
          makeAntigravityRunInput({
            workDir,
            nativeSessionRef: "acp-auto-resume",
            target: targetFor("antigravity", "auto"),
            onActivity: ({ title, detail }) => {
              if (title.includes("asks more")) {
                notes.push({ title, detail });
              }
            },
          }),
        )
      ).done;
      // Turn 3 (`session/resume` for an uncached session) omits `modes` -> falls back to
      // Supervised with an "unconfirmed" message instead of claiming the account lacks Auto.
      await (
        await adapter.startRun(
          makeAntigravityRunInput({
            workDir,
            nativeSessionRef: "acp-unseen",
            target: targetFor("antigravity", "auto"),
            onActivity: ({ title, detail }) => {
              if (title.includes("asks more")) {
                notes.push({ title, detail });
              }
            },
          }),
        )
      ).done;
      expect(modesSet).toEqual(["auto", "auto", "default"]);
      expect(notes).toEqual([
        {
          title: "Antigravity asks more than this mode does",
          detail:
            "Antigravity couldn't confirm whether Auto is available for this session, so it asks as in Supervised.",
        },
      ]);
    } finally {
      adapter.dispose?.();
    }

    // Mode advertisement via ACP `configOptions` (without top-level `modes`) uses
    // `session/set_config_option` with the advertised `configId` (even if the server rejects
    // legacy `session/set_mode`), and preserves that `configId` across resumes that omit it.
    const configSet: Array<{ readonly configId: unknown; readonly value: unknown }> = [];
    const configNotes: Array<string> = [];
    const configAdapter = makeAntigravityAdapter({
      discoveryDeps: makeReadyAntigravityDeps(),
      spawnAcp: async () =>
        makeStandardMockAcpServer({
          sessionNewResult: {
            sessionId: "acp-config-mode",
            configOptions: [
              {
                id: "session_mode",
                category: "mode",
                type: "select",
                currentValue: "auto",
                options: [{ value: "default" }, { value: "auto" }],
              },
            ],
          },
          onMethod: (msg, send) => {
            if (msg.method === "session/set_mode") {
              send({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32601, message: "session/set_mode not supported" },
              });
              return true;
            }
            if (msg.method === "session/resume") {
              send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-config-mode" } });
              return true;
            }
            if (msg.method === "session/set_config_option" && isRecord(msg.params)) {
              configSet.push({ configId: msg.params.configId, value: msg.params.value });
            }
            return false;
          },
        }),
    });
    try {
      // Turn 1 (`session/new`): Auto via `session/set_config_option`.
      await (
        await configAdapter.startRun(
          makeAntigravityRunInput({
            workDir,
            target: targetFor("antigravity", "auto"),
            onActivity: ({ title }) => {
              if (title.includes("asks more")) {
                configNotes.push(title);
              }
            },
          }),
        )
      ).done;
      // Turn 2 (`session/resume` omitting `configOptions`): Auto still uses `session/set_config_option`.
      await (
        await configAdapter.startRun(
          makeAntigravityRunInput({
            workDir,
            nativeSessionRef: "acp-config-mode",
            target: targetFor("antigravity", "auto"),
            onActivity: ({ title }) => {
              if (title.includes("asks more")) {
                configNotes.push(title);
              }
            },
          }),
        )
      ).done;
      // Turn 3 (`session/resume` switching back to Supervised): resets to `default` via `session/set_config_option`.
      await (
        await configAdapter.startRun(
          makeAntigravityRunInput({
            workDir,
            nativeSessionRef: "acp-config-mode",
            target: targetFor("antigravity", "supervised"),
            onActivity: ({ title }) => {
              if (title.includes("asks more")) {
                configNotes.push(title);
              }
            },
          }),
        )
      ).done;
      expect(configSet).toEqual([
        { configId: "session_mode", value: "auto" },
        { configId: "session_mode", value: "auto" },
        { configId: "session_mode", value: "default" },
      ]);
      expect(configNotes).toEqual([]);
    } finally {
      configAdapter.dispose?.();
    }
  });
});

describe("Main-side clamping and the capability cache", () => {
  it("previews the mode the target harness will actually run in", () => {
    const toPi = computeStudioHandoffPreview({
      target: targetFor("pi", "auto"),
      runs: [],
      messages: [],
    });
    expect(toPi.requestedPermissionMode).toBe("auto");
    expect(toPi.effectivePermissionMode).toBe("allow_edits");

    const toCodex = computeStudioHandoffPreview({
      target: targetFor("codex", "auto"),
      runs: [],
      messages: [],
    });
    expect(toCodex.effectivePermissionMode).toBe("auto");
  });

  it("persists supportedPermissionModes and still loads cache entries written before it", async () => {
    const dir = makeTempDir("zeke-perm-cache-");
    const cachePath = path.join(dir, "studio-model-cache.json");
    const model: RunnerModelInfo = {
      id: "gpt-6",
      label: "GPT-6",
      description: null,
      isDefault: true,
    };
    const cap: RunnerProviderCapability = {
      provider: "codex",
      status: "ready",
      binaryPath: "/usr/local/bin/codex",
      version: "1.0.0",
      minimumVersion: null,
      configDir: null,
      models: ["gpt-6"],
      modelInfos: [model],
      supportedPermissionModes: ["supervised", "auto"],
      authCommand: null,
      installCommand: null,
      detail: "Ready.",
    };
    const cache = makeFileStudioModelCache(cachePath);
    await Effect.runPromise(cache.save(() => ({ capabilities: [cap], disconnectedByScope: {} })));
    expect(cache.load().capabilities[0]?.supportedPermissionModes).toEqual(["supervised", "auto"]);

    // A file from before the field existed loads with the provider's static modes.
    const raw: unknown = JSON.parse(readFileSync(cachePath, "utf8"));
    const legacy = JSON.stringify(raw, (key, value: unknown) =>
      key === "supportedPermissionModes" ? undefined : value,
    );
    expect(legacy).not.toContain("supportedPermissionModes");
    writeFileSync(cachePath, legacy, "utf8");
    const reloaded = makeFileStudioModelCache(cachePath).load();
    expect(reloaded.capabilities[0]?.supportedPermissionModes).toEqual([
      "supervised",
      "allow_edits",
      "auto",
      "full_access",
    ]);

    // A tampered cache listing `"auto"` under OpenCode or Pi is intersected with
    // `studioProviderPermissionModes` so disk data can never widen a provider's supported modes.
    const openCodeCap: RunnerProviderCapability = {
      ...cap,
      provider: "opencode",
      supportedPermissionModes: ["supervised", "allow_edits", "auto", "full_access"],
    };
    const tamperedCachePath = path.join(dir, "tampered-cache.json");
    const tamperedCache = makeFileStudioModelCache(tamperedCachePath);
    await Effect.runPromise(
      tamperedCache.save(() => ({ capabilities: [openCodeCap], disconnectedByScope: {} })),
    );
    expect(tamperedCache.load().capabilities[0]?.supportedPermissionModes).toEqual([
      "supervised",
      "allow_edits",
      "full_access",
    ]);
    // Also verify reading a directly hand-edited file strips `"auto"` on load.
    const diskText = readFileSync(tamperedCachePath, "utf8").replace(
      `"allow_edits","full_access"`,
      `"allow_edits","auto","full_access"`,
    );
    writeFileSync(tamperedCachePath, diskText, "utf8");
    expect(
      makeFileStudioModelCache(tamperedCachePath).load().capabilities[0]?.supportedPermissionModes,
    ).toEqual(["supervised", "allow_edits", "full_access"]);
  });

  it("Codex turn router in Auto auto-approves in-workDir edits, denies read-only folders, and mediates commands", async () => {
    const { workDir, libraryDir, readOnlyRoots } = makeWorkspace();
    const prompted: Array<AdapterApprovalRequest> = [];
    const input = makeAntigravityRunInput({
      workDir,
      readOnlyRoots,
      target: targetFor("codex", "auto"),
      onApproval: async (req) => {
        prompted.push(req);
        return { decision: "denied", decisionNote: null };
      },
    });
    const router = createCodexTurnRouter();
    const cancelController = new AbortController();
    const controller: ActiveTurnController = {
      input,
      threadId: "thread-auto",
      cancelController,
      isUserCancelled: () => false,
      fileChangePathsByItemId: new Map(),
      streamedAgentMessageIds: new Set(),
      hasUnkeyedAgentDelta: false,
      turnId: undefined,
      settle: () => {},
      settled: false,
    };
    const release = await router.beginTurnStart("thread-auto", controller, cancelController.signal);
    expect(release).not.toBeNull();
    router.confirmTurnId("thread-auto", controller, "turn-auto");
    release?.();

    // 1. In-workDir file change auto-approves without prompting.
    const inWork = await router.handleServerRequest({
      id: 1,
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thread-auto",
        turnId: "turn-auto",
        changes: [{ path: path.join(workDir, "existing.md") }],
      },
    });
    expect(inWork).toEqual({ decision: "accept" });
    expect(prompted).toHaveLength(0);

    // 2. Read-only folder file change is hard-declined without prompting.
    const readOnlyChange = await router.handleServerRequest({
      id: 2,
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thread-auto",
        turnId: "turn-auto",
        changes: [{ path: path.join(libraryDir, "secret.md") }],
      },
    });
    expect(readOnlyChange).toEqual({ decision: "decline" });
    expect(prompted).toHaveLength(0);

    // 3. A grant of a folder outside the chat folder is never given unasked.
    const wideGrant = await router.handleServerRequest({
      id: 3,
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thread-auto",
        turnId: "turn-auto",
        grantRoot: path.dirname(workDir),
        changes: [{ path: path.join(workDir, "existing.md") }],
      },
    });
    expect(wideGrant).toEqual({ decision: "decline" });
    prompted.length = 0;

    // 4. Escalated command / network permission request mediates to user approval.
    const cmd = await router.handleServerRequest({
      id: 5,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-auto",
        turnId: "turn-auto",
        command: "curl https://example.com",
        cwd: workDir,
      },
    });
    expect(cmd).toEqual({ decision: "decline" });
    expect(prompted.length).toBeGreaterThanOrEqual(1);
    router.unregisterTurn(controller);

    // 5. Nested readOnlyRoot inside workDir: `handleCommandApproval` still accepts benign `ls` in workDir
    //    instead of silently declining every command because `workDir` encloses the nested readOnlyRoot.
    const nestedReadOnly = path.join(workDir, "vendor-ro");
    mkdirSync(nestedReadOnly, { recursive: true });
    const nestedPrompted: Array<AdapterApprovalRequest> = [];
    const nestedController: ActiveTurnController = {
      input: {
        ...makeAntigravityRunInput({
          workDir,
          target: targetFor("codex", "full_access"),
          onApproval: async (req) => {
            nestedPrompted.push(req);
            return { decision: "approved", decisionNote: null };
          },
        }),
        readOnlyRoots: [nestedReadOnly],
      },
      threadId: "thread-nested",
      cancelController: new AbortController(),
      isUserCancelled: () => false,
      fileChangePathsByItemId: new Map(),
      streamedAgentMessageIds: new Set(),
      hasUnkeyedAgentDelta: false,
      turnId: undefined,
      settle: () => {},
      settled: false,
    };
    const releaseNested = await router.beginTurnStart(
      "thread-nested",
      nestedController,
      nestedController.cancelController.signal,
    );
    router.confirmTurnId("thread-nested", nestedController, "turn-nested");
    releaseNested?.();
    const nestedLs = await router.handleServerRequest({
      id: 6,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-nested",
        turnId: "turn-nested",
        command: "ls",
        cwd: workDir,
      },
    });
    expect(nestedLs).toEqual({ decision: "accept" });
    expect(nestedPrompted).toHaveLength(0);
    router.unregisterTurn(nestedController);

    // 6. Codex `full_access` with a read-only folder: runs every command, refuses edits there,
    //    and never asks.
    const fullPrompted: Array<AdapterApprovalRequest> = [];
    const fullController: ActiveTurnController = {
      input: makeAntigravityRunInput({
        workDir,
        readOnlyRoots,
        target: targetFor("codex", "full_access"),
        onApproval: async (req) => {
          fullPrompted.push(req);
          return { decision: "denied", decisionNote: null };
        },
      }),
      threadId: "thread-full",
      cancelController: new AbortController(),
      isUserCancelled: () => false,
      fileChangePathsByItemId: new Map(),
      streamedAgentMessageIds: new Set(),
      hasUnkeyedAgentDelta: false,
      turnId: undefined,
      settle: () => {},
      settled: false,
    };
    const releaseFull = await router.beginTurnStart(
      "thread-full",
      fullController,
      fullController.cancelController.signal,
    );
    router.confirmTurnId("thread-full", fullController, "turn-full");
    releaseFull?.();

    const safeCmd = await router.handleServerRequest({
      id: 7,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-full",
        turnId: "turn-full",
        command: "git clone https://github.com/org/repo.git",
        cwd: workDir,
      },
    });
    expect(safeCmd).toEqual({ decision: "accept" });

    const safeWrite = await router.handleServerRequest({
      id: 9,
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thread-full",
        turnId: "turn-full",
        changes: [{ path: path.join(makeTempDir("zeke-codex-ext-"), "ok.txt") }],
      },
    });
    expect(safeWrite).toEqual({ decision: "accept" });

    const readOnlyWrite = await router.handleServerRequest({
      id: 10,
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thread-full",
        turnId: "turn-full",
        changes: [{ path: path.join(libraryDir, "secret.md") }],
      },
    });
    expect(readOnlyWrite).toEqual({ decision: "decline" });
    expect(fullPrompted).toHaveLength(0);

    router.unregisterTurn(fullController);
  });

  it("Main admission and cross-provider handoff clamp unsupported Auto to Allow edits on OpenCode", async () => {
    const dispatchedTargets: Array<RunTarget> = [];
    const baseCodex = makeFakeAdapter({ provider: "codex", models: ["gpt-5.4"] });
    const baseOpenCode = makeFakeAdapter({ provider: "opencode", models: ["opencode/big"] });
    const harness = makeStudioHarness({
      adapters: () => [
        {
          ...baseCodex,
          startRun: (input) => {
            dispatchedTargets.push(input.target);
            return baseCodex.startRun(input);
          },
        },
        {
          ...baseOpenCode,
          startRun: (input) => {
            dispatchedTargets.push(input.target);
            return baseOpenCode.startRun(input);
          },
        },
      ],
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;

        // 1. Direct OpenCode run requesting `"auto"` clamps at admission & dispatch to `"allow_edits"`.
        const created1 = yield* studio.createChat({ title: "OpenCode auto clamp" });
        expect(created1.ok).toBe(true);
        if (!created1.ok) return;
        const chat1Id = created1.data.chatId;
        yield* studio.startRun({
          chatId: chat1Id,
          clientRequestId: "req-opencode-auto",
          prompt: "First OpenCode turn",
          target: {
            providerInstanceId: "opencode:default",
            provider: "opencode",
            model: "opencode/big",
            options: { permissionMode: "auto" },
          },
        });
        yield* waitForEffect(() =>
          store
            .listRuns(scopeA, chat1Id)
            .pipe(Effect.map((runs) => runs.some((r) => r.status === "completed"))),
        );
        const runs1 = yield* store.listRuns(scopeA, chat1Id);
        expect(runs1[0]?.target.options.permissionMode).toBe("allow_edits");
        expect(dispatchedTargets[0]?.options.permissionMode).toBe("allow_edits");

        // 2. Cross-provider handoff: Codex `"auto"` -> OpenCode `"full_access"` caps to `"auto"`,
        //    then clamps to `"allow_edits"` because OpenCode does not support `"auto"`.
        const created2 = yield* studio.createChat({ title: "Codex to OpenCode handoff" });
        expect(created2.ok).toBe(true);
        if (!created2.ok) return;
        const chat2Id = created2.data.chatId;
        yield* studio.startRun({
          chatId: chat2Id,
          clientRequestId: "req-codex-auto",
          prompt: "Codex auto turn",
          target: {
            providerInstanceId: "codex:default",
            provider: "codex",
            model: "gpt-5.4",
            options: { permissionMode: "auto" },
          },
        });
        yield* waitForEffect(() =>
          store
            .listRuns(scopeA, chat2Id)
            .pipe(Effect.map((runs) => runs.some((r) => r.status === "completed"))),
        );
        yield* studio.startRun({
          chatId: chat2Id,
          clientRequestId: "req-handoff-opencode",
          prompt: "Handoff to OpenCode",
          target: {
            providerInstanceId: "opencode:default",
            provider: "opencode",
            model: "opencode/big",
            options: { permissionMode: "full_access" },
          },
        });
        yield* waitForEffect(() =>
          store
            .listRuns(scopeA, chat2Id)
            .pipe(Effect.map((runs) => runs.filter((r) => r.status === "completed").length === 2)),
        );
        const runs2 = yield* store.listRuns(scopeA, chat2Id);
        expect(runs2[0]?.target.options.permissionMode).toBe("auto");
        expect(runs2[1]?.target.options.permissionMode).toBe("allow_edits");
        expect(dispatchedTargets.at(-1)?.options.permissionMode).toBe("allow_edits");
      }).pipe(Effect.provide(harness.layer)),
    );
  });
});
