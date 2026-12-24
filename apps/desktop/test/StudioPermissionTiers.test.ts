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
import { antigravityDescriptor } from "../src/runner/adapters/antigravityAdapter.ts";
import { handleAcpPermissionRequest } from "../src/runner/adapters/antigravityPermissions.ts";
import { claudeCodeDescriptor } from "../src/runner/adapters/claudeCodeAdapter.ts";
import { evaluateClaudeToolPermission } from "../src/runner/adapters/claudePermissionMediator.ts";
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
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { evaluateStudioFileWritePolicy } from "../src/studio/fileWritePolicy.ts";
import { makeAntigravityRunInput } from "./studioAntigravityTestHelpers.ts";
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
  return { workDir, libraryDir, protectedRoots: [libraryDir] };
};

describe("Studio file write policy in Auto", () => {
  it("edits inside the chat folder like Allow edits and still denies protected roots", () => {
    const { workDir, libraryDir, protectedRoots } = makeWorkspace();
    const edit = evaluateStudioFileWritePolicy({
      workDir,
      targetPath: "existing.md",
      mode: "auto",
      protectedRoots,
      allowCreateInSupervised: false,
      canEnforceNewFileOnly: false,
    });
    expect(edit.decision).toBe("allow");

    for (const mode of ["auto", "full_access"] as const) {
      const denied = evaluateStudioFileWritePolicy({
        workDir,
        targetPath: path.join(libraryDir, "pwn.md"),
        mode,
        protectedRoots,
        allowCreateInSupervised: false,
        canEnforceNewFileOnly: false,
      });
      expect(denied.decision).toBe("deny");
    }

    // Outside the chat folder, Auto still refuses where Full access would allow.
    const outside = evaluateStudioFileWritePolicy({
      workDir,
      targetPath: path.join(makeTempDir("zeke-perm-outside-"), "x.md"),
      mode: "auto",
      protectedRoots,
      allowCreateInSupervised: false,
      canEnforceNewFileOnly: false,
    });
    expect(outside.decision).toBe("deny");
  });
});

describe("Per-harness supported permission modes", () => {
  it("declares Auto only where the harness can enforce it", () => {
    expect(codexDescriptor.supportedPermissionModes).toContain("auto");
    expect(claudeCodeDescriptor.supportedPermissionModes).not.toContain("auto");
    expect(antigravityDescriptor.supportedPermissionModes).toEqual([
      "supervised",
      "allow_edits",
      "full_access",
    ]);
  });

  it("maps Codex Auto to its sandboxed on-request preset with Studio as the reviewer", () => {
    const { workDir, protectedRoots } = makeWorkspace();
    const policy = mapCodexPermissionPolicy("auto", workDir, protectedRoots);
    expect(policy.approvalPolicy).toBe("on-request");
    expect(policy.approvalsReviewer).toBe("user");
    expect(policy.sandbox).toBe("workspace-write");
    expect(policy.sandboxPolicy).toMatchObject({
      type: "workspaceWrite",
      writableRoots: [realpathSync.native(workDir)],
      networkAccess: false,
    });
  });

  it("narrows a run target the harness cannot enforce before it reaches the adapter", () => {
    const agyAuto = clampRunTargetToDescriptor(
      targetFor("antigravity", "auto"),
      antigravityDescriptor,
    );
    expect(agyAuto.options.permissionMode).toBe("allow_edits");
    const claudeAuto = clampRunTargetToDescriptor(
      targetFor("claude-code", "auto"),
      claudeCodeDescriptor,
    );
    expect(claudeAuto.options.permissionMode).toBe("allow_edits");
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
    expect(makeDisconnectedCapability("antigravity").supportedPermissionModes).not.toContain(
      "auto",
    );
  });
});

describe("Fail-closed Auto on harnesses without it", () => {
  it("Claude Code treats a stray Auto as Allow edits: edits pass, commands still ask, protected roots deny", async () => {
    const { workDir, libraryDir, protectedRoots } = makeWorkspace();
    const prompted: Array<AdapterApprovalRequest> = [];
    const input = makeAntigravityRunInput({
      workDir,
      protectedRoots,
      target: targetFor("claude-code", "auto"),
      onApproval: async (req) => {
        prompted.push(req);
        return { decision: "denied", decisionNote: null };
      },
    });
    const signal = new AbortController().signal;

    const write = await evaluateClaudeToolPermission(
      input,
      "Write",
      { file_path: "./notes.md", content: "ok" },
      signal,
    );
    expect(write.behavior).toBe("allow");

    const protectedWrite = await evaluateClaudeToolPermission(
      input,
      "Write",
      { file_path: path.join(libraryDir, "pwn.md"), content: "no" },
      signal,
    );
    expect(protectedWrite.behavior).toBe("deny");

    // In Full access this Bash call would be allowed without asking; Auto must ask.
    const bash = await evaluateClaudeToolPermission(input, "Bash", { command: "ls" }, signal);
    expect(bash.behavior).toBe("deny");
    expect(prompted).toHaveLength(1);
  });

  it("Antigravity treats a stray Auto as Allow edits and never auto-runs unsandboxed commands", async () => {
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
    expect(edit).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
    expect(prompted).toHaveLength(0);

    // With no protected roots, Full access would auto-approve this; Auto must ask the user.
    const command = await handleAcpPermissionRequest(input, signal, {
      id: 2,
      method: "session/request_permission",
      params: {
        toolCall: { kind: "execute", title: "Run ls", rawInput: { command: "ls" } },
        options,
      },
    });
    expect(command).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    expect(prompted).toHaveLength(1);
  });
});

describe("Main-side clamping and the capability cache", () => {
  it("previews the mode the target harness will actually run in", () => {
    const toAntigravity = computeStudioHandoffPreview({
      target: targetFor("antigravity", "auto"),
      runs: [],
      messages: [],
    });
    expect(toAntigravity.requestedPermissionMode).toBe("auto");
    expect(toAntigravity.effectivePermissionMode).toBe("allow_edits");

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

    // A tampered cache listing `"auto"` under Claude Code or Antigravity is intersected with
    // `studioProviderPermissionModes` so disk data can never widen a provider's supported modes.
    const claudeCap: RunnerProviderCapability = {
      ...cap,
      provider: "claude-code",
      supportedPermissionModes: ["supervised", "allow_edits", "auto", "full_access"],
    };
    const tamperedCachePath = path.join(dir, "tampered-cache.json");
    const tamperedCache = makeFileStudioModelCache(tamperedCachePath);
    await Effect.runPromise(
      tamperedCache.save(() => ({ capabilities: [claudeCap], disconnectedByScope: {} })),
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

  it("Codex turn router in Auto auto-approves in-workDir edits, denies protected roots/unsafe grantRoot, and mediates commands", async () => {
    const { workDir, libraryDir, protectedRoots } = makeWorkspace();
    const prompted: Array<AdapterApprovalRequest> = [];
    const input = makeAntigravityRunInput({
      workDir,
      protectedRoots,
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

    // 2. Protected root file change is hard-declined without prompting.
    const protectedChange = await router.handleServerRequest({
      id: 2,
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thread-auto",
        turnId: "turn-auto",
        changes: [{ path: path.join(libraryDir, "secret.md") }],
      },
    });
    expect(protectedChange).toEqual({ decision: "decline" });
    expect(prompted).toHaveLength(0);

    // 3. Unsafe grantRoot outside workDir is NOT auto-approved (declined or mediated, never silent accept).
    const unsafeGrant = await router.handleServerRequest({
      id: 3,
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thread-auto",
        turnId: "turn-auto",
        grantRoot: path.dirname(workDir),
        changes: [{ path: path.join(workDir, "existing.md") }],
      },
    });
    expect(unsafeGrant).toEqual({ decision: "decline" });

    // 4. Escalated command touching a protected root is hard-declined without prompting.
    const protectedCmd = await router.handleServerRequest({
      id: 4,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-auto",
        turnId: "turn-auto",
        command: `rm -rf "${path.join(libraryDir, "secret.md")}"`,
        cwd: workDir,
      },
    });
    expect(protectedCmd).toEqual({ decision: "decline" });
    expect(prompted).toHaveLength(0);

    // 5. Escalated command / network permission request mediates to user approval.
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

    // 6. Nested readOnlyRoot inside workDir: `handleCommandApproval` still mediates benign `ls` in workDir
    //    instead of silently declining every command because `workDir` encloses the nested readOnlyRoot.
    const nestedReadOnly = path.join(workDir, "vendor-ro");
    mkdirSync(nestedReadOnly, { recursive: true });
    const nestedPrompted: Array<AdapterApprovalRequest> = [];
    const nestedController: ActiveTurnController = {
      input: {
        ...makeAntigravityRunInput({
          workDir,
          protectedRoots,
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
    expect(nestedPrompted).toHaveLength(1);
    router.unregisterTurn(nestedController);

    // 7. Codex `full_access` with `protectedRoots` (no `readOnlyRoots`): pre-execution gate auto-accepts
    //    safe inspectable commands and non-protected writes, hard-declines protectedRoots, and prompts on evasions.
    const fullPrompted: Array<AdapterApprovalRequest> = [];
    const fullController: ActiveTurnController = {
      input: makeAntigravityRunInput({
        workDir,
        protectedRoots,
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

    const protectedFullCmd = await router.handleServerRequest({
      id: 8,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-full",
        turnId: "turn-full",
        command: `rm -rf "${path.join(libraryDir, "secret.md")}"`,
        cwd: workDir,
      },
    });
    expect(protectedFullCmd).toEqual({ decision: "decline" });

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

    const protectedWrite = await router.handleServerRequest({
      id: 10,
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thread-full",
        turnId: "turn-full",
        changes: [{ path: path.join(libraryDir, "secret.md") }],
      },
    });
    expect(protectedWrite).toEqual({ decision: "decline" });
    expect(fullPrompted).toHaveLength(0);

    const evasionCmd = await router.handleServerRequest({
      id: 11,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-full",
        turnId: "turn-full",
        command: `rm -rf ${path.dirname(libraryDir)}/libr*`,
        cwd: workDir,
      },
    });
    expect(evasionCmd).toEqual({ decision: "decline" });
    expect(fullPrompted).toHaveLength(1);
    router.unregisterTurn(fullController);
  });

  it("Main admission and cross-provider handoff clamp unsupported Auto to Allow edits on Claude Code", async () => {
    const dispatchedTargets: Array<RunTarget> = [];
    const baseCodex = makeFakeAdapter({ provider: "codex", models: ["gpt-5.4"] });
    const baseClaude = makeFakeAdapter({ provider: "claude-code", models: ["claude-sonnet-4-6"] });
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
          ...baseClaude,
          startRun: (input) => {
            dispatchedTargets.push(input.target);
            return baseClaude.startRun(input);
          },
        },
      ],
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;

        // 1. Direct Claude Code run requesting `"auto"` clamps at admission & dispatch to `"allow_edits"`.
        const created1 = yield* studio.createChat({ title: "Claude auto clamp" });
        expect(created1.ok).toBe(true);
        if (!created1.ok) return;
        const chat1Id = created1.data.chatId;
        yield* studio.startRun({
          chatId: chat1Id,
          clientRequestId: "req-claude-auto",
          prompt: "First Claude turn",
          target: {
            providerInstanceId: "claude-code:default",
            provider: "claude-code",
            model: "claude-sonnet-4-6",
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

        // 2. Cross-provider handoff: Codex `"auto"` -> Claude `"full_access"` caps to `"auto"`,
        //    then clamps to `"allow_edits"` because Claude does not support `"auto"`.
        const created2 = yield* studio.createChat({ title: "Codex to Claude handoff" });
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
          clientRequestId: "req-handoff-claude",
          prompt: "Handoff to Claude",
          target: {
            providerInstanceId: "claude-code:default",
            provider: "claude-code",
            model: "claude-sonnet-4-6",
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
