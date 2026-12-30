import type { DocLinkTarget } from "@zeke/shared/docPermalinks";
import { isRetentionChoice } from "@zeke/shared/messageRetention";
import type { ApiClient } from "../lib/apiClient.ts";
import type { AppConfig } from "../lib/appConfig.ts";
import type { AccountProfile, AuthStore } from "../lib/authStore.ts";
import { type CacheDb, deviceMetaKeys, metaKeys } from "../lib/cacheDb.ts";
import { readAppLink } from "../lib/deepLinks.ts";
import { diagnosticsRowsOf } from "../lib/diagnostics.ts";
import { codeCheckSentence, failureSentence } from "../lib/failureCopy.ts";
import type { LiveServices } from "../lib/liveRoom.ts";
import type { DocSocketFactory } from "../lib/docConnection.ts";
import type { CryptoProvider } from "../lib/pkce.ts";
import { type PushTarget, pushTargetPath } from "../lib/pushNotifications.ts";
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
import {
  isWorkspaceRole,
  type InvitePreview,
  type Workspace,
  type WorkspaceList,
} from "../lib/wire.ts";
import { workspaceNameProblem } from "../lib/workspaceName.ts";
import type { ThemePreference } from "../theme/tokens.ts";
import {
  currentWorkspaceId,
  type J1State,
  type PendingPush,
  type SessionPhase,
} from "./j1Router.ts";
import type { ChatServices } from "./chatServices.ts";
import type { ManagementServices } from "./managementServices.ts";
import { createFileAccess, type FileTransferPlatform } from "./fileAccess.ts";
import { createInboxController } from "./inboxController.ts";
import {
  type AccountBinding,
  createNotificationSettingsController,
} from "./notificationSettingsController.ts";
import { createBadgeController } from "./badgeController.ts";
import type { DocImageFiles } from "./docMedia.ts";
import { createDiagnosticsController, type DiagnosticsSnapshot } from "./diagnosticsController.ts";
import { createDocServices } from "./docServices.ts";
import { createDocsListController } from "./docsListController.ts";
import { createPushController, noPushPlatform, type PushPlatform } from "./pushController.ts";
import { createDraftsController } from "./draftsController.ts";
import { createSendQueue } from "./sendQueue.ts";
import { createSpacesController } from "./spacesController.ts";
import { createSlackController } from "./slackController.ts";
import { createSavedItemsController } from "./savedItemsController.ts";
import { createSavedMarks } from "./savedMarks.ts";
import { createThreadsController } from "./threadsController.ts";
import { createUploadController, type UploadPlatform } from "./uploadController.ts";
import {
  type ActionResult,
  createWorkspaceController,
  type WorkspaceBinding,
} from "./workspaceController.ts";
import type { WorkspaceSettingsServices } from "./workspaceSettingsController.ts";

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
  /** A doc room's binary socket. */
  readonly openDocSocket: DocSocketFactory;
  readonly now: () => number;
  /** iOS's notifications; a device (or test) without them leaves it out. */
  readonly push?: PushPlatform;
  /** The phone's files: reading picked files to upload, and downloads. Left out, none can be read. */
  readonly files?: FilePlatform;
  /** Files of doc images for the large view and Share. Left out, none are written. */
  readonly docImageFiles?: DocImageFiles;
}

/** What the phone gives the attachments: picked files' bytes and the downloads folder. */
export interface FilePlatform {
  readonly upload: UploadPlatform;
  readonly transfer: FileTransferPlatform;
}

/** A phone (or test) without files: nothing reads, nothing downloads. */
export const noFilePlatform: FilePlatform = {
  upload: {
    readBytes: () => Promise.reject(new Error("No files on this device.")),
    discardPicked: () => undefined,
    makeImagePreview: () => Promise.resolve(null),
  },
  transfer: {
    download: () => Promise.reject(new Error("No files on this device.")),
    readHead: () => Promise.reject(new Error("No files on this device.")),
    remove: () => Promise.resolve(),
    wipe: () => Promise.resolve(),
    wipeDownloads: () => Promise.resolve(),
    exists: () => false,
    size: () => 0,
  },
};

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

/** With the diagnostics choices (`diagnosticsController.ts`) for Account & Workspace. */
export interface SessionSnapshot extends DiagnosticsSnapshot {
  readonly phase: SessionPhase;
  readonly account: AccountProfile | null;
  readonly accounts: ReadonlyArray<AccountEntry>;
  readonly workspaces: WorkspacesView;
  readonly enteredWorkspaceId: string | null;
  readonly pendingInvite: PendingInvite | null;
  readonly signIn: SignInView;
  readonly signingOut: boolean;
  readonly serverProblem: string | null;
  /** The appearance chosen in Account & Workspace, kept on the phone. */
  readonly appearance: ThemePreference;
  /** A push's tap, checked to be the active account's, for the screens to open. */
  readonly pendingPush: PendingPush | null;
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
  telemetryEnabled: false,
  telemetryAccountId: null,
  sessionReplayEnabled: false,
  telemetrySaveProblem: null,
  pendingPush: null,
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
  /** A push's tap waiting until the account's workspaces are known. */
  let queuedPush: PushTarget | null = null;
  let pushSerial = 0;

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

  /** The signed-in account's session, for what belongs to the account and not a workspace. */
  const accountBinding = (): AccountBinding | null =>
    stopped ||
    snapshot.phase !== "signed-in" ||
    snapshot.signingOut ||
    snapshot.account === null ||
    token === null
      ? null
      : { accountId: snapshot.account.id, token };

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
    setTimer: services.live.setTimer,
    onSessionEnded: (accountId) => {
      void verifySession(accountId);
    },
  });
  workspaceController.attach(sendQueue);

  const drafts = createDraftsController({
    api,
    cache: () => cache,
    now: services.now,
    newId,
    setTimer: services.live.setTimer,
    appActivity: services.live.appActivity,
    queue: sendQueue,
    workspace: workspaceController,
    onSessionEnded: (accountId) => {
      void verifySession(accountId);
    },
  });
  drafts.start();

  const filePlatform = services.files ?? noFilePlatform;
  const uploads = createUploadController({
    api,
    cache: () => cache,
    newId,
    platform: filePlatform.upload,
    onSessionEnded: (accountId) => {
      void verifySession(accountId);
    },
  });
  workspaceController.attach(uploads);
  const files = createFileAccess({ api, platform: filePlatform.transfer });
  workspaceController.attach(files);

  const notificationSettings = createNotificationSettingsController({
    api,
    onSessionEnded: (accountId) => {
      void verifySession(accountId);
    },
  });
  const diagnostics = createDiagnosticsController({
    available: config.telemetry !== undefined,
    api,
    sessionToken: authStore.getSessionToken,
    cache: () => cache,
    setTimer: services.live.setTimer,
    onSessionEnded: (accountId) => {
      void verifySession(accountId);
    },
    onChanged: () => {
      update({});
    },
  });
  // The account's settings hear the room of whichever workspace is open.
  workspaceController.attach({
    bind: () => undefined,
    heard: notificationSettings.heard,
    liveStatus: notificationSettings.liveStatus,
  });

  const inbox = createInboxController({
    api,
    workspace: workspaceController,
    onSessionEnded: (accountId) => {
      void verifySession(accountId);
    },
  });
  inbox.start();

  const push = createPushController({
    api,
    bundleId: config.bundleId,
    platform: services.push ?? noPushPlatform,
    setTimer: services.live.setTimer,
    appActivity: services.live.appActivity,
    onSessionEnded: (accountId) => {
      void verifySession(accountId);
    },
    onTap: (target) => {
      queuedPush = target;
      update({});
    },
    onPushArrived: () => {
      badge.pushArrived();
    },
    rememberPromptDismissed: () => {
      void cache?.setDeviceMeta(deviceMetaKeys.pushPromptDismissed, "1").catch(() => undefined);
    },
  });
  const badge = createBadgeController({
    api,
    setTimer: services.live.setTimer,
    appActivity: services.live.appActivity,
    setBadge: push.syncBadge,
    onSessionEnded: (accountId) => {
      void verifySession(accountId);
    },
    isChannel: (channelId) =>
      workspaceController.getSnapshot().channels.some(({ id }) => id === channelId),
  });
  // The open workspace's room tells of reads and messages that move the badge.
  workspaceController.attach({
    bind: () => undefined,
    heard: badge.heard,
    liveStatus: badge.liveStatus,
  });

  /** The docs of the workspace the person is in: open ones, their titles, renaming. */
  const docs = createDocServices({
    serverOrigin: config.serverOrigin,
    api,
    cache: () => cache,
    openSocket: services.openDocSocket,
    appActivity: services.live.appActivity,
    setTimer: services.live.setTimer,
    random: services.live.random,
    now: services.now,
    newId,
    ...(services.docImageFiles === undefined ? {} : { docImageFiles: services.docImageFiles }),
    onSessionEnded: (accountId) => {
      void verifySession(accountId);
    },
  });
  // The open workspace's room says when its docs changed: an open doc reads its title again.
  // `bindControllers` binds the docs, with the workspace.
  workspaceController.attach({
    bind: () => undefined,
    heard: docs.heard,
    liveStatus: docs.liveStatus,
  });

  /** The workspace's docs and folders, for the Docs tab and a conversation's Docs tab. */
  const docsList = createDocsListController({
    api,
    cache: () => cache,
    workspace: workspaceController,
    docs,
    now: services.now,
    onSessionEnded: (accountId) => {
      void verifySession(accountId);
    },
  });
  docsList.start();

  /** The workspace's Spaces and the homes opened, for the Spaces hub and a Space's screen. */
  const spaces = createSpacesController({
    api,
    cache: () => cache,
    workspace: workspaceController,
    docsList,
    now: services.now,
    onSessionEnded: (accountId) => {
      void verifySession(accountId);
    },
  });
  spaces.start();

  /** What the conversation, thread, Threads and Search controllers are made with. */
  const chat: ChatServices = {
    api,
    cache: () => cache,
    now: services.now,
    newId,
    workspace: workspaceController,
    queue: sendQueue,
    drafts,
    uploads,
    files,
    onSessionEnded: (accountId) => {
      void verifySession(accountId);
    },
    workspaceRole: () => {
      const bound = workspaceBinding();
      return bound === null || snapshot.workspaces.status !== "loaded"
        ? null
        : (snapshot.workspaces.workspaces.find(({ id }) => id === bound.workspaceId)?.role ?? null);
    },
    setTimer: services.live.setTimer,
    savedMarks: createSavedMarks(),
    reminderSettled: inbox.reminderSettled,
  };

  // One list for Home's Threads row and the Threads screen: one fetch and one live listener.
  const threads = createThreadsController(chat);
  threads.start();

  // One number for Home's Saved button and the Saved list, and every save of a message.
  const savedItems = createSavedItemsController(chat);
  savedItems.start();

  /** What Browse channels, a channel's details and Invite people are made with. */
  const management: ManagementServices = {
    api,
    workspace: workspaceController,
    workspaceRole: chat.workspaceRole,
    now: services.now,
    onSessionEnded: chat.onSessionEnded,
  };

  /**
   * A workspace a settings write answered: it replaces the session's entry
   * while the account is still the one it was saved for. A list of
   * workspaces already on its way started before the write, so it is asked
   * for again rather than shown.
   */
  const savedWorkspace = (bound: WorkspaceBinding, saved: Workspace) => {
    const account = snapshot.account;
    const listed = snapshot.workspaces;
    if (account === null || account.id !== bound.accountId || listed.status !== "loaded") {
      return;
    }
    if (!listed.workspaces.some(({ id }) => id === saved.id)) {
      return;
    }
    workspaceListVersion += 1;
    const workspaces = listed.workspaces.map((item) => (item.id === saved.id ? saved : item));
    update({ workspaces: { ...listed, workspaces } });
    void saveWorkspaces(account.id, workspaces);
  };

  /**
   * The person left `bound`'s workspace: the workspaces the server answered
   * replace the list, the router moves on (into the only one left, the
   * picker, or creating one), and the phone forgets what it kept of it,
   * the messages waiting to be sent there included.
   */
  const leftWorkspace = async (bound: WorkspaceBinding, remaining: WorkspaceList) => {
    const account = snapshot.account;
    if (account === null || account.id !== bound.accountId) {
      return;
    }
    workspaceListVersion += 1;
    const left = bound.workspaceId;
    // Its docs close before the cache forgets them, writing nothing back.
    const closingDocs = docs.closeAll(false, left);
    const workspaces = remaining.workspaces.filter(({ id }) => id !== left);
    update({
      workspaces: { status: "loaded", workspaces, problem: null },
      enteredWorkspaceId: snapshot.enteredWorkspaceId === left ? null : snapshot.enteredWorkspaceId,
    });
    await saveWorkspaces(account.id, workspaces);
    await closingDocs;
    drafts.forget(account.id, left);
    const opened = cache;
    if (opened === null) {
      return;
    }
    const last = await opened.getMeta(account.id, metaKeys.lastWorkspaceId).catch(() => undefined);
    if (last === left) {
      await opened.deleteMeta(account.id, metaKeys.lastWorkspaceId).catch(() => undefined);
    }
    await opened.clearWorkspaceData(account.id, left).catch(() => undefined);
  };

  /** What Workspace settings are made with: the management services and the session's entry. */
  const settings: WorkspaceSettingsServices = {
    ...management,
    currentWorkspace: () => {
      const bound = workspaceBinding();
      return bound === null || snapshot.workspaces.status !== "loaded"
        ? null
        : (snapshot.workspaces.workspaces.find(({ id }) => id === bound.workspaceId) ?? null);
    },
    savedWorkspace,
    leftWorkspace,
    workspacesChanged: () => {
      void refreshWorkspaces();
    },
    unsentCount: async (bound) => {
      const queued = (await cache?.listQueuedMessages(bound.accountId)) ?? [];
      return queued.filter(({ workspaceId }) => workspaceId === bound.workspaceId).length;
    },
  };

  let clearingCache = false;

  /** Zeke Sync for the workspace on screen; beside the session so a Slack link finds its attempt. */
  const slack = createSlackController({
    ...management,
    openAuthSession: services.openAuthSession,
    build: config.build,
    scheme: config.scheme,
  });
  slack.start();

  /**
   * A waiting push's tap, once the account's workspaces are known: entered
   * and handed to the screens when its workspace is the active account's,
   * dropped otherwise (a push of another account, or a workspace left).
   */
  const takeQueuedPush = () => {
    const target = queuedPush;
    if (target === null || snapshot.phase === "checking") {
      return;
    }
    if (snapshot.phase === "signed-out" || snapshot.account === null) {
      queuedPush = null;
      return;
    }
    if (snapshot.signingOut || snapshot.workspaces.status === "loading") {
      return;
    }
    queuedPush = null;
    const accountId = snapshot.account.id;
    if (
      snapshot.workspaces.status !== "loaded" ||
      !snapshot.workspaces.workspaces.some(({ id }) => id === target.workspaceId)
    ) {
      return;
    }
    pushSerial += 1;
    snapshot = {
      ...snapshot,
      enteredWorkspaceId: target.workspaceId,
      pendingPush: {
        id: pushSerial,
        workspaceId: target.workspaceId,
        path: pushTargetPath(target),
      },
    };
    void cache
      ?.setMeta(accountId, metaKeys.lastWorkspaceId, target.workspaceId)
      .catch(() => undefined);
  };

  /** Binds what belongs to the session to who is signed in now. */
  const bindControllers = () => {
    const bound = stopped ? null : workspaceBinding();
    workspaceController.bind(bound);
    docs.bind(bound);
    const account = accountBinding();
    notificationSettings.bind(account);
    push.bindAccount(account);
    badge.bindAccount(account);
    diagnostics.bind(snapshot.account?.id ?? null, account?.token ?? null);
  };

  const update = (change: Partial<SessionSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    takeQueuedPush();
    if (
      snapshot.pendingPush !== null &&
      currentWorkspaceId(j1StateOf(snapshot)) !== snapshot.pendingPush.workspaceId
    ) {
      // The person entered another workspace, left the picker, or lost access before the tap opened.
      snapshot = { ...snapshot, pendingPush: null };
    }
    bindControllers();
    snapshot = { ...snapshot, ...diagnostics.getSnapshot() };
    for (const listener of listeners) {
      listener();
    }
  };

  /** Forgets the token in memory; the workspace and the account's controllers let go of it at once. */
  const dropToken = () => {
    token = null;
    bindControllers();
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
    return rows.flatMap((row): ReadonlyArray<Workspace> => {
      if (!isWorkspaceRole(row.role)) {
        return [];
      }
      const linkPreviews = row.linkPreviews ?? null;
      // A retention a newer app wrote that this one cannot name is left out, as `readWorkspace` does.
      const messageRetention = row.messageRetention ?? null;
      return [
        {
          _tag: "Workspace",
          id: row.id,
          name: row.name,
          role: row.role,
          iconVersion: row.iconVersion,
          ...(linkPreviews === null ? {} : { linkPreviews: linkPreviews === 1 }),
          ...(isRetentionChoice(messageRetention) ? { messageRetention } : {}),
        },
      ];
    });
  };

  const saveWorkspaces = async (accountId: string, workspaces: ReadonlyArray<Workspace>) => {
    await cache
      ?.replaceWorkspaces(
        accountId,
        workspaces.map(({ id, name, role, iconVersion, linkPreviews, messageRetention }) => ({
          id,
          name,
          role,
          iconVersion: iconVersion ?? null,
          linkPreviews: linkPreviews === undefined ? null : linkPreviews ? 1 : 0,
          messageRetention: messageRetention ?? null,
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
    queuedPush = null;
    dropToken();
    await authStore.clearSessionToken(accountId).catch(() => undefined);
    diagnostics.signedOut(accountId);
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
      pendingPush: null,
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
      update({
        workspaces: { status: "loaded", workspaces: result.value.workspaces, problem: null },
      });
      await saveWorkspaces(account.id, result.value.workspaces);
      // Removed from a workspace, the person keeps no draft of it on this phone.
      const ids = result.value.workspaces.map(({ id }) => id);
      drafts.keepOnly(account.id, ids);
      await cache?.keepDraftsOf(account.id, ids).catch(() => undefined);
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
      docs.sessionConfirmed();
    }
  }

  /** Shows the signed-in account from what the phone has, then asks the server. */
  const enterSession = async (account: AccountProfile, sessionToken: string) => {
    generation += 1;
    const started = generation;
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
      pendingPush: null,
      signIn: idleSignIn,
    });
    await refreshWorkspaces();
  };

  const showSignedOut = async (problem: string | null = null) => {
    generation += 1;
    const started = generation;
    queuedPush = null;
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
      pendingPush: null,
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
    if (link.kind === "slack") {
      await slack.receiveLink(link.code);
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
      drafts.start();
      slack.start();
      stopLinks?.();
      stopLinks = services.links.subscribe((url) => {
        void receiveLink(url);
      });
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
      await diagnostics.start();
      const promptDismissed = await openedCache
        ?.getDeviceMeta(deviceMetaKeys.pushPromptDismissed)
        .catch(() => undefined);
      push.restorePromptDismissed(promptDismissed === "1");
      push.start();
      badge.start();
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
          appearance: snapshot.appearance,
        });
      }
      await initialLink.catch(() => undefined);
    },

    stop: async () => {
      stopped = true;
      diagnostics.stop();
      badge.stop();
      bindControllers();
      drafts.stop();
      push.stop();
      slack.stop();
      // Open docs write their copies before the cache closes.
      await docs.closeAll(true);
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

    /** The services Browse channels, a channel's details and Invite people are made with. */
    management,

    /** The services Workspace settings are made with. */
    settings,

    /** The docs of the workspace the person is in: opening one, its title, renaming it. */
    docs,

    /** The docs and folders of the workspace the person is in, and what changes them. */
    docsList,
    spaces,

    /** The build, its version and the server it talks to, for Account & Workspace: never a token. */
    diagnostics: () => diagnosticsRowsOf(config),

    /**
     * Clear local cache: drops the channels, people, messages and
     * downloaded files this phone keeps, for every account, and loads the
     * workspace on screen again from the server. The session, drafts,
     * messages waiting to be sent with their picked files, files open on
     * a screen and this installation's id stay.
     */
    clearLocalCache: async (): Promise<ActionResult> => {
      if (clearingCache) {
        return { ok: false, problem: "Zeke is already clearing the cache." };
      }
      clearingCache = true;
      try {
        const opened = cache;
        if (opened !== null) {
          try {
            await opened.clearRefetchable();
          } catch {
            return {
              ok: false,
              problem: "Zeke couldn't clear what it keeps on this phone. Try again.",
            };
          }
        }
        await files.clearDownloads();
        await workspaceController.refresh();
        return { ok: true, value: undefined };
      } finally {
        clearingCache = false;
      }
    },

    /** The Inbox of the workspace the person is in, and the tab's badge. */
    inbox,

    /** The threads the person follows in the workspace they are in, for Home and Threads. */
    threads,

    /** What the person wrote and did not send in the workspace they are in. */
    drafts,

    /** The person's saved messages in the workspace they are in: the list, and the number on Home's button. */
    savedItems,

    /** Zeke Sync for the workspace the person is in: their Slack account, DM sync and links. */
    slack,

    /** The account's notification settings. */
    notificationSettings,

    /** This phone's pushes: permission, registration, banners and the badge. */
    push,

    /**
     * Opens the doc a link in a message names, first entering its workspace, as a
     * push's tap does; the doc's screen then asks the server whether this person
     * may. Answers `false`, opening nothing, when the active account is not in
     * that workspace.
     */
    openDocLink: ({ workspaceId, docId }: DocLinkTarget): boolean => {
      if (
        snapshot.workspaces.status !== "loaded" ||
        !snapshot.workspaces.workspaces.some(({ id }) => id === workspaceId)
      ) {
        return false;
      }
      queuedPush = { kind: "doc", workspaceId, docId, commentId: null };
      update({});
      return true;
    },

    /** The screens opened the push's tap `id`: it is done. */
    pushNavigated: (id: number) => {
      if (snapshot.pendingPush?.id === id) {
        update({ pendingPush: null });
      }
    },

    /** Keeps the appearance chosen in Account & Workspace, on this phone, for every account. */
    setAppearance: async (appearance: ThemePreference) => {
      update({ appearance });
      await cache?.setDeviceMeta(deviceMetaKeys.appearance, appearance).catch(() => undefined);
    },

    /** Turns diagnostics on or off, on this phone and for the account; whether it was saved. */
    setTelemetryEnabled: diagnostics.setEnabled,

    /** Turns masked session replay on this phone on or off; whether it was saved. */
    setSessionReplayEnabled: diagnostics.setSessionReplayEnabled,

    /** Saves the diagnostics choices again, after `telemetrySaveProblem`. */
    retryTelemetrySave: diagnostics.retrySave,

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
      queuedPush = null;
      generation += 1;
      const started = generation;
      // Open docs close first, writing nothing: the account's cache is cleared below.
      const closingDocs = docs.closeAll(false);
      dropToken();
      update({ signingOut: true, signIn: idleSignIn, pendingPush: null });
      try {
        if (ending !== null) {
          // This phone stops getting the account's pushes before its session ends.
          const unregistering = push.unregister(ending);
          if (unregistering !== null) {
            await unregistering.catch(() => undefined);
          }
          // The words written last still go out with it.
          if (accountId !== undefined) {
            await drafts.left(accountId);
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
          await closingDocs;
          drafts.forget(accountId);
          await cache?.clearAccountData(accountId).catch(() => undefined);
          diagnostics.signedOut(accountId);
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
      queuedPush = null;
      generation += 1;
      const started = generation;
      if (
        snapshot.signIn.status !== "idle" ||
        snapshot.signIn.canPasteCode ||
        snapshot.pendingPush !== null
      ) {
        update({ signIn: idleSignIn, pendingPush: null });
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
