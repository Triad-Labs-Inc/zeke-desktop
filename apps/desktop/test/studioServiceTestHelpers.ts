import type { AccountsView, StudioScope, WorkspacesView } from "@zeke/shared";
import { Effect, Layer } from "effect";
import { rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { Accounts, type SignedInSession, SystemBrowser } from "../src/main/accounts/Accounts.ts";
import {
  type ConnectionPorts,
  StudioConnections,
} from "../src/main/connections/connectionPorts.ts";
import { ConnectionStore } from "../src/main/connections/ConnectionStore.ts";
import { nodeConnectionFiles } from "../src/main/connections/connectionVault.ts";
import { Clipboard } from "../src/main/members/Members.ts";
import { makeTestCipher } from "./accountsFakes.ts";
import { RunnerSupervisor } from "../src/main/studio/RunnerSupervisor.ts";
import { StudioStore, type StudioStoreService } from "../src/main/studio/store/StudioStore.ts";
import { Studio, StudioConfig, StudioListener } from "../src/main/studio/Studio.ts";
import type { FetchText } from "../src/main/studio/studioCliUpdates.ts";
import type { StudioMailboxDelays } from "../src/main/studio/studioMailbox.ts";
import type { ProviderLimitTiming } from "../src/main/studio/studioProviderLimits.ts";
import type { StudioModelCacheStore } from "../src/main/studio/studioCapabilityCache.ts";
import type { ExtractionWorkerFactory } from "../src/main/studio/studioLibraryIndexer.ts";
import type { SheetsWorkerFactory } from "../src/main/studio/studioSheetsEngine.ts";
import type { StudioSlidesPdfPrinter } from "../src/main/studio/studioSlidesPdfExport.ts";
import type { StudioBoardPreviewRenderer } from "../src/main/studio/studioBoardPreview.ts";
import type { StudioSlidesPreviewRenderer } from "../src/main/studio/studioSlidesPreview.ts";
import {
  StudioDirectories,
  StudioDirectoriesConfig,
  type StudioDirectoryError,
  StudioFileShell,
} from "../src/main/studio/StudioDirectories.ts";
import { StudioNotices, StudioSending } from "../src/main/studio/StudioSending.ts";
import { StudioSpaceWriting } from "../src/main/studio/StudioSpaceWriting.ts";
import {
  StudioWorkspace,
  type StudioWorkspaceService,
} from "../src/main/studio/StudioWorkspace.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import type { StudioChangedEvent, StudioInvalidatedEvent } from "../src/studioIpc.ts";
import { makePairedRunnerFactory, makeTempDir } from "./studioRunnerTestHelpers.ts";
import {
  noStudioNotices,
  noStudioSending,
  noStudioSpaceWriting,
  noStudioWorkspace,
} from "./studioStoreTestHelpers.ts";

export const wsAId = "00000000-0000-4000-8000-000000000001";
export const wsBId = "00000000-0000-4000-8000-000000000002";
export const wsOtherId = "00000000-0000-4000-8000-000000000003";

export const scopeA = { accountId: "acct-a", workspaceId: wsAId } as const;
export const scopeB = { accountId: "acct-a", workspaceId: wsBId } as const;
export const scopeOtherAccount = { accountId: "acct-b", workspaceId: wsOtherId } as const;

export interface StudioServiceHarness {
  readonly storageRoot: string;
  readonly studioRoot: string;
  readonly changed: Array<StudioChangedEvent>;
  readonly invalidated: Array<StudioInvalidatedEvent>;
  readonly trashedPaths: Array<string>;
  readonly revealedPaths: Array<string>;
  readonly openedPaths: Array<string>;
  readonly openedUrls: Array<string>;
  readonly copiedTexts: Array<string>;
  readonly storeReadCounts: {
    openScope: number;
    listChats: number;
    listMessages: number;
    listRunEvents: number;
    getChat: number;
  };
  readonly crashRunner: () => void;
  readonly selectWorkspace: (accountId: string, workspaceId: string) => Effect.Effect<void>;
  readonly beginSignOutAccount: (accountId: string) => Effect.Effect<void>;
  readonly finishSignOutAccount: (
    accountId: string,
    options?: { readonly removeEntry?: boolean },
  ) => Effect.Effect<void>;
  readonly signOutAccount: (
    accountId: string,
    options?: { readonly removeEntry?: boolean },
  ) => Effect.Effect<void>;
  readonly signInAccount: (accountId: string, workspaceId?: string) => Effect.Effect<void>;
  /** The workspace was deleted, or the person taken out of it. */
  readonly loseWorkspace: (accountId: string, workspaceId: string) => Effect.Effect<void>;
  readonly layer: Layer.Layer<
    | Studio
    | StudioStore
    | StudioDirectories
    | RunnerSupervisor
    | Accounts
    | Workspaces
    | ConnectionStore
  >;
}

export const makeStudioHarness = (options?: {
  readonly adapters?: (controls: {
    readonly crashCurrent: () => void;
  }) => ReadonlyArray<HarnessAdapter>;
  readonly enabled?: boolean;
  readonly modelCache?: StudioModelCacheStore;
  readonly indexWorkerFactory?: ExtractionWorkerFactory;
  readonly sheetsWorkerFactory?: SheetsWorkerFactory;
  readonly slidesPdfPrinter?: StudioSlidesPdfPrinter;
  readonly slidesPreviewRenderer?: StudioSlidesPreviewRenderer;
  readonly boardPreviewRenderer?: StudioBoardPreviewRenderer;
  readonly wrapStore?: (real: StudioStoreService) => Partial<StudioStoreService>;
  /** The `gh` Studio's PR loop runs; missing pins none, so tests never reach a real one. */
  readonly ghBinary?: string | null;
  readonly mailboxDelays?: StudioMailboxDelays;
  /** The vendors' version pages; missing answers none, so tests never reach the web. */
  readonly fetchText?: FetchText;
  readonly providerLimitTiming?: ProviderLimitTiming;
  readonly pickFiles?: () => Effect.Effect<ReadonlyArray<string>, StudioDirectoryError>;
  readonly pickFolder?: () => Effect.Effect<string | null, StudioDirectoryError>;
  readonly pickSavePath?: (
    defaultName: string,
  ) => Effect.Effect<string | null, StudioDirectoryError>;
  /** Where exports to Downloads go; none by default. */
  readonly downloadsFolder?: string;
  readonly storageRoot?: string;
  readonly studioRoot?: string;
  /** The channels and Spaces agents read; missing, their server can't be reached. */
  readonly workspace?: StudioWorkspaceService;
  readonly sending?: StudioSending["Service"];
  readonly notices?: StudioNotices["Service"];
  readonly spaceWriting?: StudioSpaceWriting["Service"];
  readonly connections?: ConnectionPorts;
  /** Connections as the app has them, over this harness's accounts, workspaces and stores. */
  readonly connectionsLayer?: Layer.Layer<
    StudioConnections,
    never,
    | Accounts
    | ConnectionStore
    | RunnerSupervisor
    | StudioDirectories
    | StudioFileShell
    | StudioStore
    | Workspaces
  >;
}): StudioServiceHarness => {
  const storageRoot = options?.storageRoot ?? makeTempDir("zeke-studio-svc-db-");
  const studioRoot = options?.studioRoot ?? makeTempDir("zeke-studio-svc-root-");
  const changed: Array<StudioChangedEvent> = [];
  const invalidated: Array<StudioInvalidatedEvent> = [];
  const trashedPaths: Array<string> = [];
  const revealedPaths: Array<string> = [];
  const openedPaths: Array<string> = [];
  const openedUrls: Array<string> = [];
  const copiedTexts: Array<string> = [];
  const storeReadCounts = {
    openScope: 0,
    listChats: 0,
    listMessages: 0,
    listRunEvents: 0,
    getChat: 0,
  };

  let accountsView: AccountsView = {
    _tag: "AccountsView",
    server: "configured",
    remembersAccounts: true,
    accounts: [
      { id: "acct-a", name: "Ada", email: "ada@test.invalid", status: "signed-in" },
      { id: "acct-b", name: "Grace", email: "grace@test.invalid", status: "signed-in" },
    ],
    signIn: "idle",
    notice: null,
  };
  let nextTokenSeq = 1;
  const accountTokens = new Map<string, string>([
    ["acct-a", "tok-a-0"],
    ["acct-b", "tok-b-0"],
  ]);

  let workspacesView: WorkspacesView = {
    _tag: "WorkspacesView",
    activeAccountId: "acct-a",
    accounts: [
      {
        accountId: "acct-a",
        status: "loaded",
        workspaces: [
          { id: wsAId, name: "Workspace A", role: "owner" },
          { id: wsBId, name: "Workspace B", role: "member" },
        ],
      },
      {
        accountId: "acct-b",
        status: "loaded",
        workspaces: [{ id: wsOtherId, name: "Other WS", role: "owner" }],
      },
    ],
    selected: { accountId: "acct-a", workspaceId: wsAId },
    notice: null,
  };

  const accountFollowers: Array<Effect.Effect<void>> = [];
  const signOutHooks: Array<(session: SignedInSession) => Effect.Effect<void>> = [];
  const workspaceFollowers: Array<Effect.Effect<void>> = [];

  const notifyAccounts = Effect.gen(function* () {
    for (const follower of accountFollowers) {
      yield* follower;
    }
  });
  const notifyWorkspaces = Effect.gen(function* () {
    for (const follower of workspaceFollowers) {
      yield* follower;
    }
  });

  const fakeAccountsLayer = Layer.succeed(
    Accounts,
    Accounts.of({
      view: Effect.sync(() => accountsView),
      startSignIn: Effect.sync(() => accountsView),
      cancelSignIn: Effect.sync(() => accountsView),
      completeSignIn: () => Effect.sync(() => accountsView),
      checkAccounts: Effect.sync(() => accountsView),
      checkUnreachableAccounts: Effect.void,
      signOut: () => Effect.sync(() => accountsView),
      showNotice: () => Effect.void,
      noServerNotice: "",
      signedInSessions: Effect.succeed([]),
      liveSessions: Effect.succeed([]),
      holdsToken: (session) =>
        Effect.sync(() =>
          accountsView.accounts.some(
            (a) =>
              a.id === session.accountId &&
              a.status !== "signed-out" &&
              accountTokens.get(session.accountId) === session.token,
          ),
        ),
      follow: (follower) =>
        Effect.sync(() => {
          accountFollowers.push(follower);
        }),
      beforeSignOut: (hook) =>
        Effect.sync(() => {
          signOutHooks.push(hook);
        }),
    }),
  );

  const fakeWorkspacesLayer = Layer.succeed(
    Workspaces,
    Workspaces.of({
      view: Effect.sync(() => workspacesView),
      listsOfAllAccounts: Effect.sync(() => workspacesView.accounts),
      refresh: Effect.sync(() => workspacesView),
      reload: () => Effect.void,
      create: () => Effect.sync(() => workspacesView),
      rename: () => Effect.sync(() => workspacesView),
      delete: () => Effect.sync(() => workspacesView),
      setLinkPreviews: () => Effect.sync(() => workspacesView),
      setIcon: () => Effect.sync(() => workspacesView),
      removeIcon: () => Effect.sync(() => workspacesView),
      setMessageRetention: () =>
        Effect.die(new Error("setMessageRetention unused in StudioService test")),
      estimateMessageRetention: () => Effect.undefined,
      select: (accountId, workspaceId) =>
        Effect.gen(function* () {
          workspacesView = {
            ...workspacesView,
            activeAccountId: accountId,
            selected: { accountId, workspaceId },
          };
          yield* notifyWorkspaces;
        }),
      selectAccount: () => Effect.void,
      showNotice: () => Effect.void,
      joined: () => Effect.void,
      workspaceGone: () => Effect.void,
      left: () => Effect.void,
      follow: (follower) =>
        Effect.sync(() => {
          workspaceFollowers.push(follower);
        }),
    }),
  );

  const fakeShellLayer = Layer.succeed(
    StudioFileShell,
    StudioFileShell.of({
      trashItem: (filePath) =>
        Effect.sync(() => {
          trashedPaths.push(filePath);
          rmSync(filePath, { recursive: true, force: true });
        }),
      showItemInFolder: (filePath) =>
        Effect.sync(() => {
          revealedPaths.push(filePath);
        }),
      openPath: (filePath) =>
        Effect.sync(() => {
          openedPaths.push(filePath);
          return "";
        }),
      pickFiles: Effect.suspend(() => options?.pickFiles?.() ?? Effect.succeed([])),
      pickFolder: Effect.suspend(() => options?.pickFolder?.() ?? Effect.succeed(null)),
      pickSavePath: (defaultName) =>
        Effect.suspend(() => options?.pickSavePath?.(defaultName) ?? Effect.succeed(null)),
      downloadsFolder: Effect.sync(() => options?.downloadsFolder),
      openInTerminal: (folder) =>
        Effect.sync(() => {
          openedPaths.push(`terminal:${folder}`);
        }),
      openInEditor: (folder) =>
        Effect.sync(() => {
          openedPaths.push(`editor:${folder}`);
          return "editor" as const;
        }),
    }),
  );

  const paired = makePairedRunnerFactory({
    coalesceMillis: 2,
    ...(options?.adapters !== undefined ? { adapters: options.adapters } : {}),
  });

  const baseStoreLayer = StudioStore.layer({ storageRoot, synchronous: "OFF" });
  const instrumentedStoreLayer = Layer.effect(
    StudioStore,
    Effect.gen(function* () {
      const real = yield* StudioStore;
      const base: StudioStoreService = {
        ...real,
        openScope: (scope) =>
          Effect.sync(() => {
            storeReadCounts.openScope += 1;
          }).pipe(Effect.andThen(real.openScope(scope))),
        listChats: (scope, listOpts) =>
          Effect.sync(() => {
            storeReadCounts.listChats += 1;
          }).pipe(Effect.andThen(real.listChats(scope, listOpts))),
        getChat: (scope, chatId) =>
          Effect.sync(() => {
            storeReadCounts.getChat += 1;
          }).pipe(Effect.andThen(real.getChat(scope, chatId))),
        listMessages: (scope, chatId) =>
          Effect.sync(() => {
            storeReadCounts.listMessages += 1;
          }).pipe(Effect.andThen(real.listMessages(scope, chatId))),
        listRunEvents: (scope, runId, afterSeq) =>
          Effect.sync(() => {
            storeReadCounts.listRunEvents += 1;
          }).pipe(Effect.andThen(real.listRunEvents(scope, runId, afterSeq))),
      };
      return options?.wrapStore !== undefined ? { ...base, ...options.wrapStore(base) } : base;
    }),
  ).pipe(Layer.provide(baseStoreLayer));

  const directoriesLayer = StudioDirectories.layer.pipe(
    Layer.provide([
      Layer.succeed(
        StudioDirectoriesConfig,
        StudioDirectoriesConfig.of({
          studioRoot,
          buildServerKey: "test:studio-svc",
          storeDir: path.join(storageRoot, "studio"),
        }),
      ),
      fakeShellLayer,
    ]),
  );

  const supervisorLayer = RunnerSupervisor.layer({
    spawnRunner: paired.factory,
    baseBackoffMillis: 25,
    maxBackoffMillis: 100,
  }).pipe(Layer.provideMerge(instrumentedStoreLayer));

  const listenerLayer = Layer.succeed(
    StudioListener,
    StudioListener.of({
      changed: (event) =>
        Effect.sync(() => {
          changed.push(event);
        }),
      invalidated: (event) =>
        Effect.sync(() => {
          invalidated.push(event);
        }),
    }),
  );

  const fakeBrowserLayer = Layer.succeed(
    SystemBrowser,
    SystemBrowser.of({
      open: (url) =>
        Effect.sync(() => {
          openedUrls.push(url);
        }),
    }),
  );

  const fakeClipboardLayer = Layer.succeed(
    Clipboard,
    Clipboard.of({
      writeText: (text) =>
        Effect.sync(() => {
          copiedTexts.push(text);
        }),
    }),
  );

  const connectionStoreLayer = ConnectionStore.layer.pipe(
    Layer.provide([
      makeTestCipher().layer,
      nodeConnectionFiles(path.join(storageRoot, "connections")),
    ]),
  );
  const connectionsLayer =
    options?.connectionsLayer?.pipe(
      Layer.provide([
        fakeAccountsLayer,
        fakeWorkspacesLayer,
        connectionStoreLayer,
        directoriesLayer,
        fakeShellLayer,
        supervisorLayer,
      ]),
    ) ?? Layer.succeed(StudioConnections, StudioConnections.of({ ports: options?.connections }));

  const studioLayer = Studio.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        fakeAccountsLayer,
        fakeWorkspacesLayer,
        connectionStoreLayer,
        fakeBrowserLayer,
        fakeClipboardLayer,
        supervisorLayer,
        directoriesLayer,
        listenerLayer,
        Layer.succeed(StudioWorkspace, options?.workspace ?? noStudioWorkspace),
        Layer.succeed(StudioSending, options?.sending ?? noStudioSending),
        Layer.succeed(StudioNotices, options?.notices ?? noStudioNotices),
        Layer.succeed(StudioSpaceWriting, options?.spaceWriting ?? noStudioSpaceWriting),
        Layer.effect(
          StudioConfig,
          Effect.map(StudioConnections, ({ ports }) =>
            StudioConfig.of({
              enabled: options?.enabled ?? true,
              fetchText: options?.fetchText ?? (() => Promise.reject(new Error("no web in tests"))),
              ...(options?.modelCache !== undefined ? { modelCache: options.modelCache } : {}),
              ...(options?.indexWorkerFactory !== undefined
                ? { indexWorkerFactory: options.indexWorkerFactory }
                : {}),
              ...(options?.sheetsWorkerFactory !== undefined
                ? { sheetsWorkerFactory: options.sheetsWorkerFactory }
                : {}),
              ...(options?.slidesPdfPrinter !== undefined
                ? { slidesPdfPrinter: options.slidesPdfPrinter }
                : {}),
              ...(options?.boardPreviewRenderer !== undefined
                ? { boardPreviewRenderer: options.boardPreviewRenderer }
                : {}),
              ...(options?.slidesPreviewRenderer !== undefined
                ? { slidesPreviewRenderer: options.slidesPreviewRenderer }
                : {}),
              ...(ports !== undefined ? { connections: ports } : {}),
              ghBinary: options?.ghBinary ?? null,
              ...(options?.mailboxDelays !== undefined
                ? { mailboxDelays: options.mailboxDelays }
                : {}),
              ...(options?.providerLimitTiming !== undefined
                ? { providerLimitTiming: options.providerLimitTiming }
                : {}),
            }),
          ),
        ).pipe(Layer.provide(connectionsLayer)),
      ),
    ),
  );

  const beginSignOutAccount = (accountId: string) =>
    Effect.gen(function* () {
      const session: SignedInSession = {
        accountId,
        token: accountTokens.get(accountId) ?? "tok",
      };
      for (const hook of signOutHooks) {
        yield* hook(session);
      }
    });

  const finishSignOutAccount = (accountId: string, opts?: { readonly removeEntry?: boolean }) =>
    Effect.gen(function* () {
      accountsView = {
        ...accountsView,
        accounts:
          opts?.removeEntry === true
            ? accountsView.accounts.filter((a) => a.id !== accountId)
            : accountsView.accounts.map((a) =>
                a.id === accountId ? { ...a, status: "signed-out" } : a,
              ),
      };
      if (workspacesView.selected?.accountId === accountId) {
        workspacesView = {
          ...workspacesView,
          selected: null,
        };
      }
      yield* notifyAccounts;
      yield* notifyWorkspaces;
    });

  const signInAccount = (accountId: string, workspaceId?: string) =>
    Effect.gen(function* () {
      accountTokens.set(accountId, `tok-${accountId}-${nextTokenSeq++}`);
      accountsView = {
        ...accountsView,
        accounts: accountsView.accounts.map((a) =>
          a.id === accountId ? { ...a, status: "signed-in" } : a,
        ),
      };
      if (workspaceId !== undefined) {
        workspacesView = {
          ...workspacesView,
          activeAccountId: accountId,
          selected: { accountId, workspaceId },
        };
      }
      yield* notifyAccounts;
      yield* notifyWorkspaces;
    });

  return {
    storageRoot,
    studioRoot,
    changed,
    invalidated,
    trashedPaths,
    revealedPaths,
    openedPaths,
    openedUrls,
    copiedTexts,
    storeReadCounts,
    crashRunner: () => paired.crashCurrent(),
    selectWorkspace: (accountId, workspaceId) =>
      Effect.gen(function* () {
        workspacesView = {
          ...workspacesView,
          activeAccountId: accountId,
          selected: { accountId, workspaceId },
        };
        yield* notifyWorkspaces;
      }),
    beginSignOutAccount,
    finishSignOutAccount,
    signOutAccount: (accountId, opts) =>
      beginSignOutAccount(accountId).pipe(Effect.andThen(finishSignOutAccount(accountId, opts))),
    signInAccount,
    loseWorkspace: (accountId, workspaceId) =>
      Effect.gen(function* () {
        const { selected, ...others } = workspacesView;
        workspacesView = {
          ...others,
          accounts: others.accounts.map((one) =>
            one.accountId === accountId && one.status === "loaded"
              ? { ...one, workspaces: one.workspaces.filter(({ id }) => id !== workspaceId) }
              : one,
          ),
          selected:
            selected?.accountId === accountId && selected.workspaceId === workspaceId
              ? null
              : selected,
        };
        yield* notifyWorkspaces;
      }),
    layer: studioLayer,
  };
};

/** Waits until the workspace's files are recovered, and what waited for that went on. */
export const filesRecovered = (scope?: StudioScope) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const opened = yield* studio.inActiveScope(scope, () =>
      Effect.succeed({ ok: true as const, data: null }),
    );
    yield* opened.ok ? Effect.void : Effect.die(new Error(opened.message));
  });

/** Runs `work` and answers how often it called a function of Node's file modules. */
export const countCalls = <A, E, R>(module: object, name: string, work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const real: unknown = Reflect.get(module, name);
    if (typeof real !== "function") throw new Error(`There is no function ${name}.`);
    let count = 0;
    Reflect.set(module, name, (...args: Array<unknown>) => {
      count += 1;
      const answer: unknown = Reflect.apply(real, undefined, args);
      return answer;
    });
    syncBuiltinESMExports();
    yield* work.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          Reflect.set(module, name, real);
          syncBuiltinESMExports();
        }),
      ),
    );
    return count;
  });

export const manyTokensAdapter = (): HarnessAdapter => ({
  ...makeFakeAdapter({ provider: "claude-code" }),
  startRun: async (input) => {
    input.emitter.emitStarted();
    for (let i = 0; i < 15; i += 1) {
      input.emitter.emitTextDelta(`chunk-${i} `);
      await new Promise((r) => setTimeout(r, 4));
    }
    input.emitter.emitTerminal({ status: "completed" });
    return { cancel: async () => {}, done: Promise.resolve() };
  },
});
