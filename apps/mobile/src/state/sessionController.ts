import type { ApiClient } from "../lib/apiClient.ts";
import type { AppConfig } from "../lib/appConfig.ts";
import type { AccountProfile, AuthStore } from "../lib/authStore.ts";
import { type CacheDb, deviceMetaKeys, metaKeys } from "../lib/cacheDb.ts";
import { readAppLink } from "../lib/deepLinks.ts";
import { codeCheckSentence, failureSentence } from "../lib/failureCopy.ts";
import { chatPathOf } from "../lib/inboxModel.ts";
import type { LiveServices } from "../lib/liveRoom.ts";
import type { CryptoProvider } from "../lib/pkce.ts";
import type { PushTarget } from "../lib/pushNotifications.ts";
import { uuidFromBytes } from "../lib/randomIds.ts";
import {
  checkPastedSignInCode,
  checkReturnedLink,
  checkSignInCode,
  type CodeCheck,
  type OpenAuthSession,
  type PendingSignIn,
  signInPageUrl,
  signInRedirectUrl,
  startPendingSignIn,
} from "../lib/signIn.ts";
import type { SignInCodeContents } from "../lib/signInCode.ts";
import { appBadgeCount } from "../lib/sidebarModel.ts";
import { isWorkspaceRole, type InvitePreview, type Workspace } from "../lib/wire.ts";
import { workspaceNameProblem } from "../lib/workspaceName.ts";
import type { ThemePreference } from "../theme/tokens.ts";
import { currentWorkspaceId, type J1State, type SessionPhase } from "./j1Router.ts";
import type { ChatServices } from "./chatServices.ts";
import { createInboxController } from "./inboxController.ts";
import { createNotificationSettingsController } from "./notificationSettingsController.ts";
import {
  createPushController,
  noPushPlatform,
  type PushAccount,
  type PushPlatform,
} from "./pushController.ts";
import { createSendQueue } from "./sendQueue.ts";
import {
  createWorkspaceController,
  sidebarInputOf,
  type WorkspaceBinding,
} from "./workspaceController.ts";

/**
 * The app's session: who is signed in, their workspaces, the one they are
 * in, a waiting invite, and a sign-in in progress. Plain TypeScript with no
 * React Native import, so the J1 flows run in Vitest against fakes; the
 * React provider (`AppSessionProvider.tsx`) only subscribes to it.
 *
 * The session token lives in this object's memory and the Keychain, never
 * in its snapshot: screens never see it. The workspace the person is in is
 * the `workspace` controller's, which this one binds to the active account,
 * workspace and token after every change.
 */

export interface SessionServices {
  readonly config: AppConfig;
  readonly api: ApiClient;
  readonly authStore: AuthStore;
  /** Opens the local cache; the app works without it if it fails. */
  readonly openCache: () => Promise<CacheDb>;
  readonly crypto: CryptoProvider;
  readonly openAuthSession: OpenAuthSession;
  /** The link that opened the app, and later links, from `expo-linking`. */
  readonly links: {
    readonly initialUrl: () => Promise<string | null>;
    readonly subscribe: (onUrl: (url: string) => void) => () => void;
  };
  /** The live room's socket, app state, timers and randomness. */
  readonly live: LiveServices;
  readonly now: () => number;
  /** This phone's pushes (`platform/expoNotifications.ts`); without it the app has none. */
  readonly push?: PushPlatform;
}

export interface AccountEntry {
  readonly profile: AccountProfile;
  /** Whether this phone still has a session for it. */
  readonly signedIn: boolean;
}

export type WorkspacesView =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | {
      readonly status: "loaded";
      readonly workspaces: ReadonlyArray<Workspace>;
      /** Why the list may be out of date (shown from the cache), or `null`. */
      readonly problem: string | null;
    }
  | { readonly status: "failed"; readonly problem: string };

export type InviteView =
  | { readonly status: "loading" }
  | {
      readonly status: "ready";
      readonly preview: InvitePreview;
      readonly accepting: boolean;
      readonly problem: string | null;
    }
  /** Unknown, expired, revoked or used up: one state for all. */
  | { readonly status: "invalid" }
  /** The preview could not be fetched (offline, server down); it can be tried again. */
  | { readonly status: "unavailable"; readonly problem: string }
  | { readonly status: "already-member"; readonly workspace: Workspace };

export interface PendingInvite {
  readonly code: string;
  readonly view: InviteView;
}

export interface SignInView {
  readonly status: "idle" | "browser" | "exchanging";
  readonly problem: string | null;
  /**
   * The browser closed without handing a code back: the screen offers
   * "Paste sign-in code" for the code the page showed.
   */
  readonly canPasteCode: boolean;
}

export interface SessionSnapshot {
  readonly phase: SessionPhase;
  readonly account: AccountProfile | null;
  readonly accounts: ReadonlyArray<AccountEntry>;
  readonly workspaces: WorkspacesView;
  readonly enteredWorkspaceId: string | null;
  readonly pendingInvite: PendingInvite | null;
  readonly signIn: SignInView;
  readonly signingOut: boolean;
  readonly serverProblem: string | null;
  /** The appearance chosen in the You tab, kept on the phone. */
  readonly appearance: ThemePreference;
  /**
   * A tapped notification's channel or thread, checked against the
   * account's workspaces and entered: the root layout opens `path` once
   * the workspace shows, then calls `pushNavigated(id)`.
   */
  readonly pushNavigation: PushNavigation | null;
}

export interface PushNavigation {
  readonly id: number;
  readonly workspaceId: string;
  readonly path: string;
}

export type CreateWorkspaceResult =
  | { readonly ok: true; readonly workspace: Workspace }
  | { readonly ok: false; readonly problem: string };

const isThemePreference = (value: unknown): value is ThemePreference =>
  value === "system" || value === "light" || value === "dark";

const idleSignIn: SignInView = { status: "idle", problem: null, canPasteCode: false };

export const initialSnapshot: SessionSnapshot = {
  phase: "checking",
  account: null,
  accounts: [],
  workspaces: { status: "idle" },
  enteredWorkspaceId: null,
  pendingInvite: null,
  signIn: idleSignIn,
  signingOut: false,
  serverProblem: null,
  appearance: "system",
  pushNavigation: null,
};

/** The router's view of a snapshot (`j1Router.ts`). */
export const j1StateOf = (snapshot: SessionSnapshot): J1State => ({
  session: snapshot.phase,
  workspaces:
    snapshot.workspaces.status === "loaded"
      ? { status: "loaded", workspaceIds: snapshot.workspaces.workspaces.map(({ id }) => id) }
      : snapshot.workspaces.status === "failed"
        ? { status: "failed" }
        : { status: "loading" },
  hasPendingInvite: snapshot.pendingInvite !== null,
  enteredWorkspaceId: snapshot.enteredWorkspaceId,
});

export const createSessionController = (services: SessionServices) => {
  const { api, authStore, config } = services;

  let snapshot: SessionSnapshot = {
    ...initialSnapshot,
    serverProblem: config.serverProblem ?? null,
  };
  const listeners = new Set<() => void>();
  let token: string | null = null;
  let cache: CacheDb | null = null;
  let pendingSignIn: PendingSignIn | undefined;
  /** Grows with every change of account, so late answers for an older one are dropped. */
  let generation = 0;
  /** Grows whenever the current account creates or joins a workspace, so an older list never hides it. */
  let workspaceListVersion = 0;
  /** Identifies the latest sign-in attempt so a dropped attempt never clears a newer one's UI. */
  let signInAttempt = 0;
  let stopped = false;
  let stopLinks: (() => void) | undefined;
  /**
   * A tapped notification waiting for the account's workspaces, to be
   * checked against them before anything opens. Forgotten on sign-out and
   * on a switch of account.
   */
  let pendingPush: PushTarget | null = null;
  let pushNavigationId = 0;
  /** Whether the server answered the workspace list since this account was entered. */
  let workspacesFresh = false;

  /** Read through a call, so TypeScript does not keep a narrowing across an `await`. */
  const currentSnapshot = () => snapshot;

  /** The workspace to bind: the one the signed-in person is in, with their token. */
  const workspaceBinding = (): WorkspaceBinding | null => {
    const workspaceId = currentWorkspaceId(j1StateOf(snapshot));
    if (
      snapshot.phase !== "signed-in" ||
      snapshot.signingOut ||
      snapshot.account === null ||
      token === null ||
      workspaceId === null
    ) {
      return null;
    }
    return { accountId: snapshot.account.id, workspaceId, token };
  };

  const workspaceController = createWorkspaceController({
    api,
    serverOrigin: config.serverOrigin,
    cache: () => cache,
    live: services.live,
    now: services.now,
    onSessionEnded: (accountId) => {
      void verifySession(accountId);
    },
    onWorkspacesChanged: () => {
      void refreshWorkspaces();
    },
  });

  const newId = () => uuidFromBytes(services.crypto.randomBytes(16));

  const sendQueue = createSendQueue({
    api,
    cache: () => cache,
    now: services.now,
    newId,
    onSessionEnded: (accountId) => {
      void verifySession(accountId);
    },
  });
  workspaceController.attach(sendQueue);

  const onSessionEnded = (accountId: string) => {
    void verifySession(accountId);
  };

  const inboxController = createInboxController({
    api,
    workspace: workspaceController,
    onSessionEnded,
    setTimer: services.live.setTimer,
    refreshDelayMs: 300,
  });
  inboxController.start();

  const notificationSettings = createNotificationSettingsController({
    api,
    workspace: workspaceController,
    onSessionEnded,
    now: services.now,
  });
  notificationSettings.start();

  const push = createPushController({
    api,
    platform: services.push ?? noPushPlatform,
    setTimer: services.live.setTimer,
    onTarget: (target) => {
      receivePushTarget(target);
    },
  });

  /** The app icon's number: the Inbox and unread conversations of the workspace the person is in. */
  const syncBadge = () => {
    const workspace = workspaceController.getSnapshot();
    if (workspace.workspaceId === null) {
      void push.syncBadge(0);
      return;
    }
    void push.syncBadge(
      appBadgeCount(
        sidebarInputOf(workspace),
        [...workspace.conversations, ...workspace.hiddenConversations],
        inboxController.getSnapshot().unreadCount,
      ),
    );
  };
  workspaceController.subscribe(syncBadge);
  inboxController.subscribe(syncBadge);

  /** What the conversation, thread and Threads controllers are made with. */
  const chat: ChatServices = {
    api,
    cache: () => cache,
    now: services.now,
    newId,
    workspace: workspaceController,
    queue: sendQueue,
    onSessionEnded: (accountId) => {
      void verifySession(accountId);
    },
  };

  /** The account to register this phone's push token for: the one signed in, never while signing out. */
  const pushAccount = (): PushAccount | null =>
    stopped ||
    snapshot.phase !== "signed-in" ||
    snapshot.signingOut ||
    snapshot.account === null ||
    token === null
      ? null
      : { accountId: snapshot.account.id, token };

  const update = (change: Partial<SessionSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    workspaceController.bind(stopped ? null : workspaceBinding());
    push.bindAccount(pushAccount());
    for (const listener of listeners) {
      listener();
    }
    consumePush();
  };

  /** Forgets the token in memory; the workspace lets go of it at once. */
  const dropToken = () => {
    token = null;
    workspaceController.bind(null);
    push.bindAccount(null);
  };

  /**
   * Opens a waiting tapped notification once the account's workspaces are
   * known (from the server, or from the cache when the server could not
   * answer). A workspace that is not the account's is dropped without a
   * word, so a payload never reveals or opens anything of another account.
   */
  function consumePush() {
    const target = pendingPush;
    const workspaces = snapshot.workspaces;
    if (
      target === null ||
      snapshot.phase !== "signed-in" ||
      snapshot.signingOut ||
      snapshot.account === null ||
      token === null ||
      workspaces.status !== "loaded" ||
      (!workspacesFresh && workspaces.problem === null)
    ) {
      return;
    }
    pendingPush = null;
    if (!workspaces.workspaces.some(({ id }) => id === target.workspaceId)) {
      return;
    }
    const accountId = snapshot.account.id;
    pushNavigationId += 1;
    const entering = snapshot.enteredWorkspaceId !== target.workspaceId;
    update({
      enteredWorkspaceId: target.workspaceId,
      pushNavigation: {
        id: pushNavigationId,
        workspaceId: target.workspaceId,
        path: chatPathOf(target),
      },
    });
    if (entering) {
      void cache?.setMeta(accountId, metaKeys.lastWorkspaceId, target.workspaceId).catch(() => {
        // The next launch opens the workspace before this one; nothing is lost.
      });
    }
  }

  /** A tapped notification: kept until it can be checked against the account's workspaces. */
  function receivePushTarget(target: PushTarget) {
    pendingPush = target;
    consumePush();
  }

  /** Forgets a tapped notification not yet opened, and one not yet navigated to. */
  const forgetPush = () => {
    pendingPush = null;
    if (snapshot.pushNavigation !== null) {
      update({ pushNavigation: null });
    }
  };

  const updateInvite = (code: string, view: InviteView) => {
    if (snapshot.pendingInvite?.code === code) {
      update({ pendingInvite: { code, view } });
    }
  };

  const loadAccounts = async (): Promise<ReadonlyArray<AccountEntry>> => {
    const stored = await authStore.load();
    const accounts: Array<AccountEntry> = [];
    for (const profile of stored.accounts) {
      accounts.push({ profile, signedIn: await authStore.hasSession(profile.id) });
    }
    return accounts;
  };

  const cachedWorkspaces = async (accountId: string): Promise<ReadonlyArray<Workspace>> => {
    if (cache === null) {
      return [];
    }
    const rows = await cache.listWorkspaces(accountId).catch(() => []);
    return rows.flatMap((row) =>
      isWorkspaceRole(row.role)
        ? [
            {
              _tag: "Workspace",
              id: row.id,
              name: row.name,
              role: row.role,
              iconVersion: row.iconVersion,
            },
          ]
        : [],
    );
  };

  const saveWorkspaces = async (accountId: string, workspaces: ReadonlyArray<Workspace>) => {
    await cache
      ?.replaceWorkspaces(
        accountId,
        workspaces.map(({ id, name, role, iconVersion }) => ({
          id,
          name,
          role,
          iconVersion: iconVersion ?? null,
        })),
      )
      .catch(() => undefined);
  };

  /** Forgets the token of a session the server says has ended; the profile stays. */
  const sessionEnded = async (expectedGeneration: number, accountId: string) => {
    if (expectedGeneration !== generation) {
      return;
    }
    generation += 1;
    const endedGen = generation;
    dropToken();
    await authStore.clearSessionToken(accountId).catch(() => undefined);
    const accounts = await loadAccounts().catch(() => snapshot.accounts);
    if (endedGen !== generation) {
      return;
    }
    update({
      phase: "signed-out",
      account: null,
      accounts,
      workspaces: { status: "idle" },
      enteredWorkspaceId: null,
      signIn: { ...idleSignIn, problem: failureSentence({ kind: "unauthorized" }) },
    });
  };

  const refreshWorkspaces = async (): Promise<void> => {
    const account = snapshot.account;
    const activeToken = token;
    if (account === null || activeToken === null) {
      return;
    }
    const started = generation;
    const listVersion = workspaceListVersion;
    const result = await api.listWorkspaces(activeToken);
    if (started !== generation) {
      return;
    }
    if (result.ok) {
      if (listVersion !== workspaceListVersion) {
        // A workspace was created or joined while this list was in flight:
        // fetch again so we keep both the new workspace and every existing one.
        return refreshWorkspaces();
      }
      workspacesFresh = true;
      update({
        workspaces: { status: "loaded", workspaces: result.value.workspaces, problem: null },
      });
      await saveWorkspaces(account.id, result.value.workspaces);
      return;
    }
    if (result.error.kind === "unauthorized") {
      await sessionEnded(started, account.id);
      return;
    }
    const problem = failureSentence(result.error);
    const current = snapshot.workspaces;
    update({
      workspaces:
        current.status === "loaded" ? { ...current, problem } : { status: "failed", problem },
    });
  };

  /**
   * The live room said the session ended, or a workspace route answered
   * 401: ask `/api/me`, the one answer that decides it. A session that is
   * still good gets its live connection back.
   */
  async function verifySession(accountId: string): Promise<void> {
    const activeToken = token;
    if (snapshot.account?.id !== accountId || activeToken === null) {
      return;
    }
    const started = generation;
    const result = await api.getCurrentUser(activeToken);
    if (started !== generation) {
      return;
    }
    if (!result.ok && result.error.kind === "unauthorized") {
      await sessionEnded(started, accountId);
    } else if (result.ok) {
      workspaceController.sessionConfirmed();
    }
  }

  /** Shows the signed-in account from what the phone has, then asks the server. */
  const enterSession = async (account: AccountProfile, sessionToken: string) => {
    generation += 1;
    const started = generation;
    workspacesFresh = false;
    // The token and the account in the snapshot change together: the
    // workspace is never bound to one account's rows with another's token.
    dropToken();
    const [cached, lastWorkspaceId, accounts] = await Promise.all([
      cachedWorkspaces(account.id),
      cache?.getMeta(account.id, metaKeys.lastWorkspaceId).catch(() => undefined) ??
        Promise.resolve(undefined),
      loadAccounts().catch(() => snapshot.accounts),
    ]);
    if (started !== generation) {
      return;
    }
    token = sessionToken;
    update({
      phase: "signed-in",
      account,
      accounts,
      workspaces:
        cached.length > 0
          ? { status: "loaded", workspaces: cached, problem: null }
          : { status: "loading" },
      enteredWorkspaceId: lastWorkspaceId ?? null,
      signIn: idleSignIn,
    });
    await refreshWorkspaces();
  };

  const showSignedOut = async (problem: string | null = null) => {
    generation += 1;
    const started = generation;
    dropToken();
    const accounts = await loadAccounts().catch(() => []);
    if (started !== generation) {
      return;
    }
    update({
      phase: "signed-out",
      account: null,
      accounts,
      workspaces: { status: "idle" },
      enteredWorkspaceId: null,
      signIn: { ...idleSignIn, problem },
    });
  };

  const finishSignIn = async (code: SignInCodeContents, codeVerifier: string) => {
    const started = generation;
    signInAttempt += 1;
    const attempt = signInAttempt;
    update({ signIn: { status: "exchanging", problem: null, canPasteCode: false } });
    const result = await api.exchangeSignInCode(code, codeVerifier);
    if (started !== generation || attempt !== signInAttempt) {
      if (attempt === signInAttempt && currentSnapshot().signIn.status === "exchanging") {
        update({ signIn: idleSignIn });
      }
      return false;
    }
    if (!result.ok) {
      update({
        signIn: { status: "idle", problem: failureSentence(result.error), canPasteCode: false },
      });
      return false;
    }
    const saved = await authStore
      .saveAccountSession(result.value, {
        isCurrent: () => started === generation && attempt === signInAttempt,
      })
      .catch(() => undefined);
    if (started !== generation || attempt !== signInAttempt) {
      if (attempt === signInAttempt && currentSnapshot().signIn.status === "exchanging") {
        update({ signIn: idleSignIn });
      }
      return false;
    }
    const account = saved?.accounts.find(({ id }) => id === result.value.user.id);
    if (account === undefined) {
      update({
        signIn: {
          ...idleSignIn,
          problem: "Zeke couldn't keep your sign-in on this phone. Try again.",
        },
      });
      return false;
    }
    await enterSession(account, result.value.token);
    return true;
  };

  /**
   * Finishes the waiting sign-in with a checked code. The waiting sign-in is
   * forgotten first, so a code that arrives twice (from the browser session
   * and from a link) is exchanged once.
   */
  const applyCodeCheck = async (check: CodeCheck, quietWithoutPending: boolean) => {
    if (!check.ok) {
      if (quietWithoutPending && check.reason === "no-pending") {
        return false;
      }
      update({ signIn: { ...snapshot.signIn, status: "idle", problem: codeCheckSentence(check) } });
      return false;
    }
    pendingSignIn = undefined;
    return finishSignIn(check.code, check.codeVerifier);
  };

  /** Shows what the invite `code` is for; the same code twice is fetched once, unless `again`. */
  const openInvite = async (code: string, again = false) => {
    if (!again && snapshot.pendingInvite?.code === code) {
      return;
    }
    update({ pendingInvite: { code, view: { status: "loading" } } });
    const result = await api.previewInvite(code);
    if (result.ok) {
      updateInvite(code, {
        status: "ready",
        preview: result.value,
        accepting: false,
        problem: null,
      });
    } else if (result.error.kind === "refused" && result.error.tag === "InviteNotFound") {
      updateInvite(code, { status: "invalid" });
    } else {
      updateInvite(code, { status: "unavailable", problem: failureSentence(result.error) });
    }
  };

  const enterWorkspaceFor = async (
    expectedGeneration: number,
    accountId: string | undefined,
    workspaceId: string,
  ) => {
    if (expectedGeneration !== generation) {
      return;
    }
    update({ enteredWorkspaceId: workspaceId });
    if (accountId !== undefined) {
      await cache?.setMeta(accountId, metaKeys.lastWorkspaceId, workspaceId).catch(() => undefined);
    }
  };

  /** Adds `workspace` to the list if it is new, and enters it, only for `expectedGeneration`. */
  const joinedWorkspace = async (
    expectedGeneration: number,
    accountId: string,
    workspace: Workspace,
  ) => {
    if (expectedGeneration !== generation) {
      return;
    }
    workspaceListVersion += 1;
    const current = snapshot.workspaces;
    const workspaces = current.status === "loaded" ? current.workspaces : [];
    const next = workspaces.some(({ id }) => id === workspace.id)
      ? workspaces.map((item) => (item.id === workspace.id ? workspace : item))
      : [...workspaces, workspace];
    update({ workspaces: { status: "loaded", workspaces: next, problem: null } });
    await saveWorkspaces(accountId, next);
    await enterWorkspaceFor(expectedGeneration, accountId, workspace.id);
  };

  const receiveLink = async (url: string) => {
    const link = readAppLink(url, config);
    if (link === undefined) {
      return;
    }
    if (link.kind === "invite") {
      await openInvite(link.code);
      return;
    }
    await applyCodeCheck(checkSignInCode(pendingSignIn, link.code, services.now()), true);
  };

  return {
    getSnapshot: () => snapshot,

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /**
     * Listens for links, opens the cache and the Keychain, and shows the
     * session. An invite link that opened the app is read at once: its
     * preview needs no sign-in. A sign-in link that opened it belongs to no
     * sign-in of this run and is ignored.
     */
    start: async () => {
      stopped = false;
      stopLinks?.();
      stopLinks = services.links.subscribe((url) => {
        void receiveLink(url);
      });
      void push.start();
      const initial = await services.links.initialUrl().catch(() => null);
      const initialLink = initial === null ? Promise.resolve() : receiveLink(initial);
      const openedCache = await services.openCache().catch(() => null);
      if (stopped) {
        await openedCache?.close().catch(() => undefined);
        return;
      }
      cache = openedCache;
      const appearance = await openedCache
        ?.getDeviceMeta(deviceMetaKeys.appearance)
        .catch(() => undefined);
      if (isThemePreference(appearance)) {
        update({ appearance });
      }
      const active = await authStore.getActiveSession().catch(() => null);
      if (stopped) {
        return;
      }
      try {
        if (active === null) {
          await showSignedOut();
        } else {
          await enterSession(active.account, active.token);
        }
      } catch {
        // The Keychain could not be read: never stay on the splash.
        update({
          ...initialSnapshot,
          serverProblem: config.serverProblem ?? null,
          phase: "signed-out",
          pendingInvite: snapshot.pendingInvite,
        });
      }
      await initialLink.catch(() => undefined);
    },

    stop: async () => {
      stopped = true;
      workspaceController.bind(null);
      push.bindAccount(null);
      push.stop();
      stopLinks?.();
      stopLinks = undefined;
      const opened = cache;
      cache = null;
      await opened?.close().catch(() => undefined);
    },

    receiveLink,

    /** The workspace the person is in; screens subscribe to it beside the session. */
    workspace: workspaceController,

    /** The services a conversation, thread or the Threads list is made with. */
    chat,

    /** The Inbox, bound with the workspace from sign-in so its count is always current. */
    inbox: inboxController,

    /** The account's notification settings. */
    notificationSettings,

    /** This phone's pushes: permission, registration, focus and the icon's number. */
    push,

    /** A tapped notification, from the push controller or a test. */
    receivePushTarget,

    /** The root layout opened the tapped notification's channel or thread. */
    pushNavigated: (id: number) => {
      if (snapshot.pushNavigation?.id === id) {
        update({ pushNavigation: null });
      }
    },

    /** Keeps the appearance chosen in the You tab, on this phone, for every account. */
    setAppearance: async (appearance: ThemePreference) => {
      update({ appearance });
      await cache?.setDeviceMeta(deviceMetaKeys.appearance, appearance).catch(() => undefined);
    },

    /** Opens the server's sign-in page in the browser and finishes with the code it hands back. */
    signInWithGoogle: async () => {
      if (snapshot.signIn.status !== "idle" || snapshot.signingOut) {
        return;
      }
      const started = generation;
      signInAttempt += 1;
      const attempt = signInAttempt;
      update({ signIn: { status: "browser", problem: null, canPasteCode: false } });
      let pending: PendingSignIn;
      try {
        pending = await startPendingSignIn(services.crypto, services.now());
      } catch {
        if (attempt === signInAttempt) {
          update({
            signIn: {
              status: "idle",
              problem: "Couldn't start sign-in on this phone. Try again.",
              canPasteCode: false,
            },
          });
        }
        return;
      }
      if (started !== generation || attempt !== signInAttempt) {
        return;
      }
      pendingSignIn = pending;
      const url = signInPageUrl(config.serverOrigin, config.build, pending.secrets);
      const result = await services
        .openAuthSession(url, signInRedirectUrl(config.build))
        .catch(() => ({ type: "closed" }) as const);
      if (started !== generation || attempt !== signInAttempt) {
        return;
      }
      if (result.type === "returned") {
        await applyCodeCheck(
          checkReturnedLink(pendingSignIn, result.url, config.build, services.now()),
          true,
        );
        return;
      }
      // A code from a link may have finished the sign-in meanwhile.
      if (attempt === signInAttempt && currentSnapshot().signIn.status === "browser") {
        update({
          signIn: { status: "idle", problem: null, canPasteCode: pendingSignIn !== undefined },
        });
      }
    },

    /** Finishes the waiting sign-in with the code pasted from the browser page. */
    submitSignInCode: (text: string) =>
      applyCodeCheck(checkPastedSignInCode(pendingSignIn, text, services.now()), false),

    dismissSignInProblem: () => {
      update({ signIn: { ...snapshot.signIn, problem: null } });
    },

    openInvite: (code: string) => openInvite(code),

    retryInvite: async () => {
      const pending = snapshot.pendingInvite;
      if (pending !== null) {
        await openInvite(pending.code, true);
      }
    },

    /** Joins the waiting invite's workspace and enters it. */
    acceptInvite: async () => {
      const pending = snapshot.pendingInvite;
      const account = snapshot.account;
      const activeToken = token;
      if (
        pending === null ||
        pending.view.status !== "ready" ||
        pending.view.accepting ||
        account === null ||
        activeToken === null
      ) {
        return;
      }
      const started = generation;
      const { code } = pending;
      const ready = pending.view;
      updateInvite(code, { ...ready, accepting: true, problem: null });
      const result = await api.acceptInvite(activeToken, code);
      if (started !== generation) {
        updateInvite(code, { ...ready, accepting: false, problem: null });
        return;
      }
      if (result.ok) {
        if (result.value.alreadyMember) {
          updateInvite(code, { status: "already-member", workspace: result.value.workspace });
          return;
        }
        if (currentSnapshot().pendingInvite?.code === code) {
          update({ pendingInvite: null });
        }
        await joinedWorkspace(started, account.id, result.value.workspace);
        return;
      }
      if (result.error.kind === "unauthorized") {
        updateInvite(code, { ...ready, accepting: false, problem: null });
        await sessionEnded(started, account.id);
        return;
      }
      if (result.error.kind === "refused" && result.error.tag === "InviteNotFound") {
        updateInvite(code, { status: "invalid" });
        return;
      }
      updateInvite(code, { ...ready, accepting: false, problem: failureSentence(result.error) });
    },

    /** For an invite to a workspace the person is in already: enter it. */
    openInvitedWorkspace: async () => {
      const pending = snapshot.pendingInvite;
      const account = snapshot.account;
      if (pending?.view.status !== "already-member" || account === null) {
        return;
      }
      const started = generation;
      const { code } = pending;
      const { workspace } = pending.view;
      if (currentSnapshot().pendingInvite?.code === code) {
        update({ pendingInvite: null });
      }
      await joinedWorkspace(started, account.id, workspace);
    },

    dismissInvite: () => {
      update({ pendingInvite: null });
    },

    refreshWorkspaces,

    createWorkspace: async (name: string): Promise<CreateWorkspaceResult> => {
      const problem = workspaceNameProblem(name);
      if (problem !== undefined) {
        return { ok: false, problem };
      }
      const account = snapshot.account;
      const activeToken = token;
      if (account === null || activeToken === null) {
        return { ok: false, problem: failureSentence({ kind: "unauthorized" }) };
      }
      const started = generation;
      const result = await api.createWorkspace(activeToken, name.trim());
      if (started !== generation) {
        return {
          ok: false,
          problem: "Your active account changed before the workspace was saved.",
        };
      }
      if (!result.ok) {
        if (result.error.kind === "unauthorized") {
          await sessionEnded(started, account.id);
        }
        return { ok: false, problem: failureSentence(result.error) };
      }
      await joinedWorkspace(started, account.id, result.value);
      return { ok: true, workspace: result.value };
    },

    enterWorkspace: (workspaceId: string) =>
      enterWorkspaceFor(generation, snapshot.account?.id, workspaceId),

    /** Leaves the workspace, for the picker. */
    leaveWorkspace: () => {
      update({ enteredWorkspaceId: null });
    },

    /**
     * Signs the active account out: the server ends the session, and the
     * phone forgets its token, its profile and every cached row of it. The
     * next signed-in account, if any, becomes active.
     */
    signOut: async () => {
      if (snapshot.signingOut) {
        return;
      }
      const accountId = snapshot.account?.id;
      const ending = token;
      pendingSignIn = undefined;
      generation += 1;
      const started = generation;
      dropToken();
      forgetPush();
      update({ signingOut: true, signIn: idleSignIn });
      try {
        if (ending !== null) {
          // This phone stops getting the account's pushes while its session
          // still works; a slow or offline answer never holds sign-out up.
          const unregistering = push.unregister(ending);
          if (unregistering !== null) {
            await unregistering;
          }
          // Forgotten whatever the server answers: offline, the session then
          // ends when it expires.
          await api.signOut(ending).catch(() => undefined);
        }
        let keychainProblem: string | null = null;
        if (accountId !== undefined) {
          try {
            await authStore.removeAccount(accountId);
          } catch {
            keychainProblem =
              "You're signed out here, but Zeke couldn't clear your saved session from the Keychain.";
          }
          await cache?.clearAccountData(accountId).catch(() => undefined);
        }
        if (started !== generation) {
          return;
        }
        const next = await authStore.getActiveSession().catch(() => null);
        if (started !== generation) {
          return;
        }
        // Never restore the account that was just signed out if Keychain removal failed.
        if (next === null || next.account.id === accountId) {
          await showSignedOut(keychainProblem);
        } else {
          await enterSession(next.account, next.token);
        }
      } finally {
        if (currentSnapshot().signingOut) {
          update({ signingOut: false });
        }
      }
    },

    /** Makes another signed-in account active. */
    switchAccount: async (accountId: string) => {
      if (snapshot.signingOut || accountId === snapshot.account?.id) {
        return;
      }
      pendingSignIn = undefined;
      generation += 1;
      const started = generation;
      forgetPush();
      if (snapshot.signIn.status !== "idle" || snapshot.signIn.canPasteCode) {
        update({ signIn: idleSignIn });
      }
      await authStore.setActiveAccount(accountId).catch(() => undefined);
      const next = await authStore.getActiveSession().catch(() => null);
      if (started !== generation) {
        return;
      }
      if (next !== null && next.account.id === accountId) {
        await enterSession(next.account, next.token);
      }
    },
  };
};

export type SessionController = ReturnType<typeof createSessionController>;
