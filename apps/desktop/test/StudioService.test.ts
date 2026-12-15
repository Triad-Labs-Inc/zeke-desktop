import type {
  RunnerProviderCapability,
  RunTarget,
  StudioApproval,
  StudioScope,
} from "@zeke/shared";
import { Deferred, Effect, Layer } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Accounts, SystemBrowser } from "../src/main/accounts/Accounts.ts";
import { Clipboard } from "../src/main/members/Members.ts";
import {
  RunnerSupervisor,
  type RunnerSupervisorService,
  type RunnerSupervisorState,
  type StartRunPayload,
  type SupervisedStudioEvent,
} from "../src/main/studio/RunnerSupervisor.ts";
import { Studio, StudioConfig, StudioListener } from "../src/main/studio/Studio.ts";
import {
  StudioDirectories,
  StudioDirectoriesConfig,
  StudioFileShell,
} from "../src/main/studio/StudioDirectories.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import type { StudioChangedEvent, StudioInvalidatedEvent } from "../src/studioIpc.ts";

const scopeA: StudioScope = { accountId: "acct-a", workspaceId: "ws-a" };
const scopeB: StudioScope = { accountId: "acct-b", workspaceId: "ws-b" };

const defaultTarget: RunTarget = {
  provider: "claude-code",
  providerInstanceId: "default",
  model: "claude-sonnet-4-6",
  options: {
    reasoningEffort: "medium",
    permissionMode: "supervised",
  },
};

const fakeCapabilities: ReadonlyArray<RunnerProviderCapability> = [
  {
    provider: "claude-code",
    status: "ready",
    binaryPath: "/usr/local/bin/claude",
    version: "2.1.346",
    minimumVersion: "2.0.0",
    configDir: null,
    models: ["claude-sonnet-4-6"],
    installCommand: "curl -fsSL https://claude.ai/install.sh | bash",
    authCommand: "claude auth login",
    detail: null,
  },
  {
    provider: "antigravity",
    status: "signed_out",
    binaryPath: "/usr/local/bin/agy",
    version: "1.6.0",
    minimumVersion: "1.5.1",
    configDir: null,
    models: ["gemini-4-neon"],
    installCommand: "Download Antigravity",
    authCommand: "agy login",
    detail: "Sign in required",
  },
];

interface HarnessState {
  selectedScope: StudioScope | null;
  memberships: Map<string, "confirmed" | "unknown" | "revoked">;
  accountListeners: Array<Effect.Effect<void>>;
  workspaceListeners: Array<Effect.Effect<void>>;
  beforeSignOutHooks: Array<
    (session: { readonly accountId: string; readonly token: string }) => Effect.Effect<void>
  >;
  supervisorListeners: Set<(event: SupervisedStudioEvent) => void>;
  dispatched: Array<{ readonly scope: StudioScope; readonly input: StartRunPayload }>;
  cancelled: Array<{ readonly runId: string; readonly reason: string }>;
  forgotten: Array<{ readonly runId: string; readonly reason: string }>;
  retired: Array<{ readonly provider: string; readonly credentialGeneration: number }>;
  changedEvents: Array<StudioChangedEvent>;
  invalidatedEvents: Array<StudioInvalidatedEvent>;
  openedUrls: Array<string>;
  copiedTexts: Array<string>;
  waitGate: Deferred.Deferred<boolean> | null;
  decidedApprovals: Array<{
    readonly runId: string;
    readonly approvalId: string;
    readonly decision: string;
  }>;
}

const mKey = (accountId: string, workspaceId: string) => `${accountId}:${workspaceId}`;

function createHarness(dir: string, options?: { readonly enabled?: boolean }) {
  const state: HarnessState = {
    selectedScope: scopeA,
    memberships: new Map([
      [mKey(scopeA.accountId, scopeA.workspaceId), "confirmed"],
      [mKey(scopeB.accountId, scopeB.workspaceId), "confirmed"],
    ]),
    accountListeners: [],
    workspaceListeners: [],
    beforeSignOutHooks: [],
    supervisorListeners: new Set(),
    dispatched: [],
    cancelled: [],
    forgotten: [],
    retired: [],
    changedEvents: [],
    invalidatedEvents: [],
    openedUrls: [],
    copiedTexts: [],
    waitGate: null,
    decidedApprovals: [],
  };

  const accountsLayer = Layer.mock(Accounts)({
    noServerNotice: "",
    follow: (onChange: Effect.Effect<void>) =>
      Effect.sync(() => {
        state.accountListeners.push(onChange);
      }),
    beforeSignOut: (hook) =>
      Effect.sync(() => {
        state.beforeSignOutHooks.push(hook);
      }),
  });

  const workspacesLayer = Layer.mock(Workspaces)({
    view: Effect.sync(() => ({
      _tag: "WorkspacesView" as const,
      selected: state.selectedScope,
      accounts: [],
      notice: null,
    })),
    membershipOf: (accountId: string, workspaceId: string) =>
      Effect.sync(() => state.memberships.get(mKey(accountId, workspaceId)) ?? "unknown"),
    follow: (onChange: Effect.Effect<void>) =>
      Effect.sync(() => {
        state.workspaceListeners.push(onChange);
      }),
  });

  const supervisorState: RunnerSupervisorState = {
    phase: "ready",
    epoch: 1,
    suspended: false,
    activeRunCount: 0,
    trackedPgidCount: 0,
  };

  const supervisorService: RunnerSupervisorService = {
    state: () => supervisorState,
    start: Effect.void,
    waitUntilReady: () =>
      state.waitGate !== null ? Deferred.await(state.waitGate) : Effect.succeed(true),
    dispatchRun: (scope: StudioScope, input: StartRunPayload) =>
      Effect.sync(() => {
        state.dispatched.push({ scope, input });
        return true;
      }),
    cancelRun: (runId: string, reason: string) =>
      Effect.sync(() => {
        state.cancelled.push({ runId, reason });
      }),
    forgetRun: (runId: string, reason: string) =>
      Effect.sync(() => {
        state.forgotten.push({ runId, reason });
      }),
    decideApproval: (scope, input) =>
      Effect.sync(() => {
        state.decidedApprovals.push({
          runId: input.runId,
          approvalId: input.approvalId,
          decision: input.decision,
        });
        const approval: StudioApproval = {
          approvalId: input.approvalId,
          runId: input.runId,
          chatId: "chat-1",
          kind: "command",
          title: "Run command",
          plainSummary: "Run ls",
          technicalDetails: { cmd: "ls" },
          targetPath: null,
          status: "decided",
          decision: input.decision,
          decisionNote: input.decisionNote ?? null,
          requestedAt: "2026-01-01T00:00:00.000Z",
          decidedAt: "2026-01-01T00:00:01.000Z",
          settledAt: null,
        };
        void scope;
        return approval;
      }),
    probeCapabilities: () => Effect.succeed(fakeCapabilities),
    retireSessions: (input) =>
      Effect.sync(() => {
        state.retired.push({
          provider: input.provider,
          credentialGeneration: input.credentialGeneration,
        });
      }),
    subscribe: (listener: (event: SupervisedStudioEvent) => void) => {
      state.supervisorListeners.add(listener);
      return () => {
        state.supervisorListeners.delete(listener);
      };
    },
    shutdown: () => Effect.void,
    onSuspend: Effect.void,
    onResume: Effect.void,
    activeRunCount: () => 0,
    resetCircuitBreaker: Effect.void,
  };
  const supervisorLayer = Layer.succeed(RunnerSupervisor, supervisorService);

  const listenerLayer = Layer.succeed(StudioListener, {
    changed: (event) =>
      Effect.sync(() => {
        state.changedEvents.push(event);
      }),
    invalidated: (event) =>
      Effect.sync(() => {
        state.invalidatedEvents.push(event);
      }),
  });

  const browserLayer = Layer.succeed(SystemBrowser, {
    open: (url: string) =>
      Effect.sync(() => {
        state.openedUrls.push(url);
      }),
  });

  const clipboardLayer = Layer.succeed(Clipboard, {
    writeText: (text) =>
      Effect.sync(() => {
        state.copiedTexts.push(text);
      }),
  });

  const configLayer = Layer.succeed(StudioConfig, {
    enabled: options?.enabled ?? true,
  });

  const fileShellLayer = Layer.succeed(StudioFileShell, {
    trashItem: (filePath) =>
      Effect.sync(() => {
        rmSync(filePath, { recursive: true, force: true });
      }),
    showItemInFolder: () => Effect.void,
    openPath: () => Effect.succeed(""),
    pickFiles: () => Effect.succeed([]),
    pickSavePath: () => Effect.succeed(null),
  });

  const directoriesLayer = StudioDirectories.layer.pipe(
    Layer.provide([
      fileShellLayer,
      Layer.succeed(StudioDirectoriesConfig, {
        studioRoot: path.join(dir, "studio-home"),
        buildServerKey: "so.zeke.desktop:test",
      }),
    ]),
  );

  const storeLayer = StudioStore.layer({ storageRoot: path.join(dir, "store") });
  const deps = Layer.mergeAll(
    accountsLayer,
    workspacesLayer,
    storeLayer,
    directoriesLayer,
    fileShellLayer,
    supervisorLayer,
    listenerLayer,
    browserLayer,
    clipboardLayer,
    configLayer,
  );
  const fullLayer = Layer.merge(deps, Studio.layer.pipe(Layer.provide(deps)));

  const notifyWorkspaceChange = Effect.gen(function* () {
    for (const fn of state.workspaceListeners) {
      yield* fn;
    }
  });

  const triggerSignOut = (accountId: string) =>
    Effect.gen(function* () {
      for (const hook of state.beforeSignOutHooks) {
        yield* hook({ accountId, token: "test-token" });
      }
    });

  const emitSupervisor = (event: SupervisedStudioEvent) => {
    for (const listener of state.supervisorListeners) {
      listener(event);
    }
  };

  return { state, fullLayer, notifyWorkspaceChange, triggerSignOut, emitSupervisor };
}

describe("Studio main-process orchestrator", () => {
  const tempDirs: Array<string> = [];
  const makeDir = () => {
    const dir = mkdtempSync(path.join(tmpdir(), "zeke-studio-svc-"));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces cross-account isolation, swaps projections on switch, and cancels on sign-out or revocation", async () => {
    const h = createHarness(makeDir());

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;

          // Cross-account call is rejected with scope_mismatch.
          const wrongCreate = yield* studio.createChat({
            accountId: scopeB.accountId,
            workspaceId: scopeB.workspaceId,
          });
          expect(wrongCreate).toMatchObject({ ok: false, error: "scope_mismatch" });

          // Create chat and start run in Scope A.
          const chatA = yield* studio.createChat({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
          });
          expect(chatA.ok).toBe(true);
          if (!chatA.ok) return;

          const runA = yield* studio.startRun({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            chatId: chatA.data.chatId,
            clientRequestId: "req-a-1",
            prompt: "Summarize quarterly plan",
            target: defaultTarget,
          });
          expect(runA.ok).toBe(true);
          // Also queue a 2nd run in chatA (FIFO queued) to verify cross-scope cancelRun cannot evict it.
          const queuedA = yield* studio.startRun({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            chatId: chatA.data.chatId,
            clientRequestId: "req-a-2",
            prompt: "Follow-up queued prompt",
            target: defaultTarget,
          });
          expect(queuedA.ok).toBe(true);
          if (!queuedA.ok) return;
          yield* Effect.sleep("20 millis");
          expect(h.state.dispatched).toHaveLength(1);

          // Switch to Scope B: projection resets, Scope B sees 0 chats,
          // and Scope A's healthy background run is NOT cancelled.
          h.state.selectedScope = scopeB;
          yield* h.notifyWorkspaceChange;

          const snapB = yield* studio.getSnapshot;
          expect(snapB.scope).toEqual(scopeB);
          expect(snapB.chats).toHaveLength(0);
          expect(h.state.cancelled).toHaveLength(0);
          expect(h.state.forgotten).toHaveLength(0);
          expect(h.state.invalidatedEvents.some((e) => e.reason === "scope_changed")).toBe(true);

          // Scope B MUST NOT be able to evict Scope A's queued run!
          const crossCancel = yield* studio.cancelRun({
            accountId: scopeB.accountId,
            workspaceId: scopeB.workspaceId,
            runId: queuedA.data.run.runId,
          });
          expect(crossCancel).toEqual({ ok: true, data: { cancelled: false } });

          // Calling Scope A's chat while Scope B is active is refused.
          const staleRead = yield* studio.getChatPage(scopeA, chatA.data.chatId);
          expect(staleRead).toMatchObject({ ok: false, error: "scope_mismatch" });

          // Transient offline (`unknown`) does NOT cancel Scope A's run.
          h.state.memberships.set(mKey(scopeA.accountId, scopeA.workspaceId), "unknown");
          yield* h.notifyWorkspaceChange;
          expect(h.state.forgotten).toHaveLength(0);

          // Workspace revocation DOES forget & cancel Scope A's active + queued runs and closes its DB.
          h.state.memberships.set(mKey(scopeA.accountId, scopeA.workspaceId), "revoked");
          yield* h.notifyWorkspaceChange;
          expect(h.state.forgotten).toHaveLength(1);
          expect(h.state.forgotten[0]?.reason).toBe("workspace_revoked");

          // Start a run in Scope B, then sign out of Account B -> forgotten, finalized, & closed.
          const chatB = yield* studio.createChat({
            accountId: scopeB.accountId,
            workspaceId: scopeB.workspaceId,
          });
          expect(chatB.ok).toBe(true);
          if (!chatB.ok) return;

          const runB = yield* studio.startRun({
            accountId: scopeB.accountId,
            workspaceId: scopeB.workspaceId,
            chatId: chatB.data.chatId,
            clientRequestId: "req-b-1",
            prompt: "Draft memo",
            target: defaultTarget,
          });
          expect(runB.ok).toBe(true);
          if (!runB.ok) return;
          yield* Effect.sleep("20 millis");

          yield* h.triggerSignOut(scopeB.accountId);
          expect(h.state.forgotten.some((c) => c.reason === "account_signed_out")).toBe(true);
          expect(h.state.invalidatedEvents.some((e) => e.reason === "account_signed_out")).toBe(
            true,
          );
          const persisted = yield* store.getRun(scopeB, runB.data.run.runId);
          expect(persisted?.status).toBe("cancelled");
        }).pipe(Effect.provide(h.fullLayer)),
      ),
    );
  });

  it("enforces 1 active run per chat FIFO and 3 active runs globally", async () => {
    const h = createHarness(makeDir());

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;

          // Create 4 distinct chats.
          const chatIds: Array<string> = [];
          for (let i = 0; i < 4; i += 1) {
            const c = yield* studio.createChat({
              accountId: scopeA.accountId,
              workspaceId: scopeA.workspaceId,
            });
            expect(c.ok).toBe(true);
            if (c.ok) chatIds.push(c.data.chatId);
          }

          // Queue 2 runs in chat 0 (same chat -> FIFO) + 1 run each in chats 1, 2, 3.
          const r0a = yield* studio.startRun({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            chatId: chatIds[0]!,
            clientRequestId: "c0-r1",
            prompt: "Run 0A",
            target: defaultTarget,
          });
          const r0b = yield* studio.startRun({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            chatId: chatIds[0]!,
            clientRequestId: "c0-r2",
            prompt: "Run 0B",
            target: defaultTarget,
          });
          const r1 = yield* studio.startRun({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            chatId: chatIds[1]!,
            clientRequestId: "c1-r1",
            prompt: "Run 1",
            target: defaultTarget,
          });
          const r2 = yield* studio.startRun({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            chatId: chatIds[2]!,
            clientRequestId: "c2-r1",
            prompt: "Run 2",
            target: defaultTarget,
          });
          const r3 = yield* studio.startRun({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            chatId: chatIds[3]!,
            clientRequestId: "c3-r1",
            prompt: "Run 3",
            target: defaultTarget,
          });

          expect(r0a.ok && r0b.ok && r1.ok && r2.ok && r3.ok).toBe(true);
          if (!r0a.ok || !r0b.ok || !r1.ok || !r2.ok || !r3.ok) return;
          yield* Effect.sleep("25 millis");

          // Global cap = 3, per-chat cap = 1: only r0a, r1, r2 dispatched!
          expect(h.state.dispatched.map((d) => d.input.runId)).toEqual([
            r0a.data.run.runId,
            r1.data.run.runId,
            r2.data.run.runId,
          ]);

          // Finish r0a (following valid state transitions queued -> starting -> running -> completed)
          // -> r0b (earlier FIFO in chat 0, now unblocked!) dispatches next.
          yield* store.transitionRun(scopeA, { runId: r0a.data.run.runId, to: "starting" });
          yield* store.transitionRun(scopeA, { runId: r0a.data.run.runId, to: "running" });
          yield* store.transitionRun(scopeA, { runId: r0a.data.run.runId, to: "completed" });
          h.emitSupervisor({ kind: "committed", scope: scopeA, runId: r0a.data.run.runId });
          yield* Effect.sleep("30 millis");

          expect(h.state.dispatched.map((d) => d.input.runId)).toEqual([
            r0a.data.run.runId,
            r1.data.run.runId,
            r2.data.run.runId,
            r0b.data.run.runId,
          ]);

          // Archiving chat 1 cancels r1, frees the slot for r3, AND prevents new runs on archived chat 1!
          const archived = yield* studio.archiveChat(scopeA, chatIds[1]!);
          expect(archived.ok).toBe(true);
          yield* Effect.sleep("25 millis");
          expect(h.state.forgotten.some((c) => c.runId === r1.data.run.runId)).toBe(true);
          expect(h.state.dispatched.map((d) => d.input.runId)).toEqual([
            r0a.data.run.runId,
            r1.data.run.runId,
            r2.data.run.runId,
            r0b.data.run.runId,
            r3.data.run.runId,
          ]);

          const blockedArchivedRun = yield* studio.startRun({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            chatId: chatIds[1]!,
            clientRequestId: "archived-run-attempt",
            prompt: "Should be rejected",
            target: defaultTarget,
          });
          expect(blockedArchivedRun).toMatchObject({ ok: false, error: "invalid_state" });
        }).pipe(Effect.provide(h.fullLayer)),
      ),
    );
  });

  it("emits compact patches for the visible chat and coarse invalidations for background chats", async () => {
    const h = createHarness(makeDir());

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const studio = yield* Studio;
          const chat1 = yield* studio.createChat({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
          });
          const chat2 = yield* studio.createChat({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
          });
          expect(chat1.ok && chat2.ok).toBe(true);
          if (!chat1.ok || !chat2.ok) return;

          // Make chat1 visible.
          yield* studio.setVisibleChat(scopeA, chat1.data.chatId);
          h.state.changedEvents.length = 0;
          h.state.invalidatedEvents.length = 0;

          // Start run in visible chat1 -> emits onStudioChanged with chatPage.
          yield* studio.startRun({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            chatId: chat1.data.chatId,
            clientRequestId: "vis-1",
            prompt: "Visible chat prompt",
            target: defaultTarget,
          });
          expect(h.state.changedEvents.length).toBeGreaterThanOrEqual(1);
          expect(h.state.changedEvents.at(-1)?.chatPage?.chat.chatId).toBe(chat1.data.chatId);

          // Start run in background chat2 -> emits onStudioInvalidated (never full chatPage).
          const changedBefore = h.state.changedEvents.length;
          yield* studio.startRun({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            chatId: chat2.data.chatId,
            clientRequestId: "bg-1",
            prompt: "Background chat prompt",
            target: defaultTarget,
          });
          expect(h.state.changedEvents.length).toBe(changedBefore);
          expect(
            h.state.invalidatedEvents.some(
              (e) => e.chatId === chat2.data.chatId && e.reason === "background_chat_updated",
            ),
          ).toBe(true);
        }).pipe(Effect.provide(h.fullLayer)),
      ),
    );
  });

  it("supports explicit interrupted-run recovery (retry + continue) and refuses non-interrupted runs", async () => {
    const h = createHarness(makeDir());

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;

          const chat = yield* studio.createChat({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
          });
          expect(chat.ok).toBe(true);
          if (!chat.ok) return;

          const started = yield* studio.startRun({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            chatId: chat.data.chatId,
            clientRequestId: "orig-1",
            prompt: "Build Q4 deck",
            target: defaultTarget,
          });
          expect(started.ok).toBe(true);
          if (!started.ok) return;

          // Running run cannot be recovered yet.
          const badRecover = yield* studio.recoverRun({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            chatId: chat.data.chatId,
            runId: started.data.run.runId,
            clientRequestId: "rec-bad",
            mode: "retry",
          });
          expect(badRecover).toMatchObject({ ok: false, error: "invalid_state" });

          // Mark run interrupted and preserve a draft.
          yield* studio.updateDraft({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            chatId: chat.data.chatId,
            draftText: "Unsent follow-up draft",
          });
          yield* store.transitionRun(scopeA, {
            runId: started.data.run.runId,
            to: "interrupted",
          });
          h.emitSupervisor({ kind: "committed", scope: scopeA, runId: started.data.run.runId });
          yield* Effect.sleep("20 millis");

          // Explicit retry creates linked recovery run and preserves composer draft.
          const recovered = yield* studio.recoverRun({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            chatId: chat.data.chatId,
            runId: started.data.run.runId,
            clientRequestId: "rec-retry-1",
            mode: "retry",
          });
          expect(recovered.ok).toBe(true);
          if (!recovered.ok) return;
          expect(recovered.data.run.recoveryOfRunId).toBe(started.data.run.runId);
          const chatAfter = yield* store.getChat(scopeA, chat.data.chatId);
          expect(chatAfter?.draftText).toBe("Unsent follow-up draft");
        }).pipe(Effect.provide(h.fullLayer)),
      ),
    );
  });

  it("validates provider setup actions strictly (allowlisted URLs, Google-only auth URL, retire on recheck)", async () => {
    const h = createHarness(makeDir());

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const studio = yield* Studio;
          yield* studio.getCapabilities(true);

          const copyInstall = yield* studio.triggerProviderAction({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            provider: "claude-code",
            action: "copy_install",
          });
          expect(copyInstall.ok).toBe(true);
          expect(h.state.copiedTexts.at(-1)).toContain("claude.ai/install.sh");

          const openVendor = yield* studio.triggerProviderAction({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            provider: "codex",
            action: "open_install_url",
          });
          expect(openVendor.ok).toBe(true);
          expect(h.state.openedUrls.at(-1)).toBe("https://developers.openai.com/codex");

          // Reject spoofed auth URL.
          const spoofed = yield* studio.triggerProviderAction({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            provider: "antigravity",
            action: "open_auth_url",
            authUrl: "https://accounts.google.com.evil.example/oauth",
          });
          expect(spoofed.ok).toBe(false);

          // Reject non-antigravity provider even with real Google URL.
          const wrongProvider = yield* studio.triggerProviderAction({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            provider: "claude-code",
            action: "open_auth_url",
            authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
          });
          expect(wrongProvider.ok).toBe(false);

          // Accept genuine Google auth URL for Antigravity.
          const validAuth = yield* studio.triggerProviderAction({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            provider: "antigravity",
            action: "open_auth_url",
            authUrl: "https://accounts.google.com/o/oauth2/v2/auth?client_id=test",
          });
          expect(validAuth.ok).toBe(true);
          expect(h.state.openedUrls.at(-1)).toBe(
            "https://accounts.google.com/o/oauth2/v2/auth?client_id=test",
          );

          // Recheck retires both persisted SQLite provider sessions and pooled runner sessions.
          const store = yield* StudioStore;
          const chat = yield* studio.createChat({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
          });
          expect(chat.ok).toBe(true);
          if (!chat.ok) return;
          yield* store.upsertProviderSession(scopeA, {
            chatId: chat.data.chatId,
            provider: "antigravity",
            providerInstanceId: "antigravity:default",
            nativeSessionRef: "stale-session-ref",
            configDir: null,
            credentialGeneration: 2,
            status: "idle",
          });

          const recheck = yield* studio.triggerProviderAction({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            provider: "antigravity",
            action: "recheck",
          });
          expect(recheck.ok).toBe(true);
          expect(h.state.retired).toEqual([{ provider: "antigravity", credentialGeneration: 3 }]);
          const sessionsAfter = yield* store.listProviderSessionsForChat(scopeA, chat.data.chatId);
          expect(sessionsAfter.every((s) => s.status === "retired")).toBe(true);
        }).pipe(Effect.provide(h.fullLayer)),
      ),
    );
  });

  it("aborts dispatch if cancelled while waiting for runner startup", async () => {
    const h = createHarness(makeDir());

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const studio = yield* Studio;
          // Prime capabilities before gating waitUntilReady for run dispatch.
          yield* studio.getCapabilities(true);
          h.state.waitGate = Deferred.makeUnsafe<boolean>();

          const chat = yield* studio.createChat({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
          });
          expect(chat.ok).toBe(true);
          if (!chat.ok) return;

          // Fork startRun; dispatchSingleQueued runs in a scoped background fiber blocked on waitGate.
          const started = yield* studio.startRun({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            chatId: chat.data.chatId,
            clientRequestId: "cancel-during-start",
            prompt: "Will be cancelled",
            target: defaultTarget,
          });
          expect(started.ok).toBe(true);
          if (!started.ok) return;
          yield* Effect.sleep("20 millis");

          const snap = yield* studio.getSnapshot;
          expect(snap.activeRunIds).toEqual([started.data.run.runId]);

          const cancelAns = yield* studio.cancelRun({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            runId: started.data.run.runId,
          });
          expect(cancelAns.ok).toBe(true);

          // Release waitGate; supervisor.dispatchRun must NOT be called!
          yield* Deferred.succeed(h.state.waitGate, true);
          yield* Effect.sleep("20 millis");
          expect(h.state.dispatched).toHaveLength(0);
        }).pipe(Effect.provide(h.fullLayer)),
      ),
    );
  });

  it("releases the scheduler slot when runner startup fails so later runs can dispatch", async () => {
    const h = createHarness(makeDir());

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          yield* studio.getCapabilities(true);

          const chat = yield* studio.createChat({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
          });
          expect(chat.ok).toBe(true);
          if (!chat.ok) return;

          h.state.waitGate = Deferred.makeUnsafe<boolean>();
          const first = yield* studio.startRun({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            chatId: chat.data.chatId,
            clientRequestId: "startup-fail-1",
            prompt: "Run while runner fails to start",
            target: defaultTarget,
          });
          expect(first.ok).toBe(true);
          if (!first.ok) return;

          yield* Deferred.succeed(h.state.waitGate, false);
          yield* Effect.sleep("25 millis");

          const failedRun = yield* store.getRun(scopeA, first.data.run.runId);
          expect(failedRun?.status).toBe("failed");
          const snapAfterFail = yield* studio.getSnapshot;
          expect(snapAfterFail.activeRunIds).toEqual([]);

          // Subsequent run on the same chat dispatches normally because the slot was freed.
          h.state.waitGate = null;
          const second = yield* studio.startRun({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            chatId: chat.data.chatId,
            clientRequestId: "startup-recover-2",
            prompt: "Run after runner recovers",
            target: defaultTarget,
          });
          expect(second.ok).toBe(true);
          if (!second.ok) return;
          yield* Effect.sleep("25 millis");
          expect(h.state.dispatched.map((d) => d.input.runId)).toEqual([second.data.run.runId]);
        }).pipe(Effect.provide(h.fullLayer)),
      ),
    );
  });

  it("allows unmount draft flush for a previously opened authorized workspace after switch, but rejects revoked or unopened scopes", async () => {
    const h = createHarness(makeDir());

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const chatA = yield* studio.createChat({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
          });
          expect(chatA.ok).toBe(true);
          if (!chatA.ok) return;

          // Confirmed but never-opened scopeB is still rejected before switching to it.
          const confirmedUnopened = yield* studio.updateDraft({
            accountId: scopeB.accountId,
            workspaceId: scopeB.workspaceId,
            chatId: chatA.data.chatId,
            draftText: "should be rejected before opening scopeB",
          });
          expect(confirmedUnopened).toMatchObject({ ok: false, error: "scope_mismatch" });

          // Switch active workspace from scopeA to scopeB before composer unmount flushes draft.
          h.state.selectedScope = scopeB;
          yield* h.notifyWorkspaceChange;

          // Draft flush for still-authorized previously opened scopeA succeeds.
          const savedA = yield* studio.updateDraft({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            chatId: chatA.data.chatId,
            draftText: "saved across workspace switch",
          });
          expect(savedA.ok).toBe(true);
          const loadedA = yield* store.getChat(scopeA, chatA.data.chatId);
          expect(loadedA?.draftText).toBe("saved across workspace switch");

          // Never-opened unknown scope is rejected.
          const unopened = yield* studio.updateDraft({
            accountId: "acct-other",
            workspaceId: "ws-other",
            chatId: chatA.data.chatId,
            draftText: "should be rejected",
          });
          expect(unopened).toMatchObject({ ok: false, error: "scope_mismatch" });

          // Signing out scopeA's account rejects draft writes even before membership status changes.
          yield* h.triggerSignOut(scopeA.accountId);
          const afterSignOut = yield* studio.updateDraft({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            chatId: chatA.data.chatId,
            draftText: "should be rejected after sign-out",
          });
          expect(afterSignOut).toMatchObject({ ok: false, error: "scope_mismatch" });

          // Revoking active scopeB rejects subsequent draft writes.
          h.state.memberships.set(mKey(scopeB.accountId, scopeB.workspaceId), "revoked");
          yield* h.notifyWorkspaceChange;
          const afterRevoke = yield* studio.updateDraft({
            accountId: scopeB.accountId,
            workspaceId: scopeB.workspaceId,
            chatId: chatA.data.chatId,
            draftText: "should be rejected after revoke",
          });
          expect(afterRevoke).toMatchObject({ ok: false, error: "scope_mismatch" });
        }).pipe(Effect.provide(h.fullLayer)),
      ),
    );
  });
});
