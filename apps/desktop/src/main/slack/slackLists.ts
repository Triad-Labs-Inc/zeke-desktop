import type {
  SlackChannel,
  SlackConnecting,
  SlackConnection,
  SlackConnectPurpose,
  SlackPerson,
  SlackStatus,
  SlackWorkspaceView,
} from "@zeke/shared";
import {
  type AutoSyncFailure,
  type AutoSyncSynced,
  autoSyncForView,
} from "./slackAutoSyncLists.ts";
import type { SlackFinishCode } from "./slackCode.ts";
import { channelsForView, type LinkFailure } from "./slackChannelsLists.ts";
import type { PagedTab } from "./slackPagedLists.ts";
import {
  type MatchFailure,
  type PeopleExtra,
  type PeopleShow,
  peopleForView,
} from "./slackPeopleLists.ts";

/**
 * What the app knows about the selected workspace's Slack connection, and
 * about the connections the person started here. Plain values and pure
 * functions; `Slack` keeps them in one `Ref` and tells the window after
 * every change.
 *
 * Rules:
 *
 * - The connection follows the selection (`followSelection`), loaded with
 *   the selecting account's token, only while that account is
 *   `signed-in`, as for the members.
 * - Only the latest load counts (`finishLoad`), so a late answer changes
 *   nothing. A failed load keeps what it had and only changes the status.
 * - A connection started here belongs to the workspace and account it
 *   was started for (`started`), whatever is selected later: the browser
 *   comes back to that one. The view shows its progress only while that
 *   workspace is on screen. Every start this run is remembered by its
 *   attempt's id (`knownAttempts`, the last {@link maxKnownAttempts}), so a
 *   link that names it is sent once, with the account that started it.
 * - A code affects only the attempt it belongs to: a link's names its
 *   attempt; a pasted code, or a link of an attempt this run did not
 *   start, belongs to none until the server's answer names the workspace
 *   it connected. Only a finish of `started`'s own attempt, or an answer
 *   for its account and workspace, ends `started`; a refused code of no
 *   known attempt leaves a waiting connection waiting.
 * - Codes are held in memory only, never in the view or on the disk: one
 *   that arrived before the accounts were confirmed (`pendingCode`), those
 *   whose finish could not reach the server, for Try again (`heldCodes`,
 *   one per workspace: its attempt's, or for a code of no known attempt
 *   the one on screen when it was sent, so a code for one workspace never
 *   takes another's Try again away), and the last one that finished
 *   (`lastFinishedCode`), so the page's link and the pasted code, or a
 *   second press of Open Zeke, never say that a code which just worked
 *   does not work.
 * - A link the server does not find says nothing while what it would
 *   connect is connected (`isQuietNotFound`): after a restart, a second
 *   press of Open Zeke on Slack's page still open sends a code this run
 *   cannot know finished. A pasted code always says so, since a mistyped
 *   paste must not pass in silence.
 * - A connection is for the workspace or for the person's own account
 *   (`purpose`, on the start and its attempt, or for a pasted code of no
 *   known attempt, the row it was pasted in); the view says which while
 *   one is under way (`connectingPurpose`), so the right row shows it.
 * - Disconnects, of the workspace and of the person's own account, and
 *   Refresh from Slack are kept per workspace (`disconnecting`,
 *   `disconnectingAccount`, `refreshing`). A failed Refresh or own
 *   disconnect is kept per workspace too (`failures`), for the row it was
 *   taken from to say why with Try again, until that action runs again.
 * - The People tab is `slackPeopleLists.ts`, the Channels tab
 *   `slackChannelsLists.ts`, auto-sync's list `slackAutoSyncLists.ts`.
 * - Turning "New Slack channels" on or off is one of those actions
 *   (`switchingAutoSync`); its failure keeps what it asked for (`on`) for
 *   Try again.
 */

/** How many of this run's starts are remembered by their attempt's id. */
export const maxKnownAttempts = 10;

/** The selected workspace, and the token its connection is loaded with. */
export interface SlackTarget {
  readonly accountId: string;
  readonly workspaceId: string;
  /** `undefined` while the account is not `signed-in`. */
  readonly token: string | undefined;
}

/** A connection the person started on this computer. */
export interface StartedConnect {
  readonly accountId: string;
  readonly workspaceId: string;
  /** The server's id of the attempt; `undefined` while opening. */
  readonly attemptId: string | undefined;
  readonly stage: "opening" | "waiting";
  /** The workspace, or the person's own account. */
  readonly purpose: SlackConnectPurpose;
  /** Whether this workspace attempt asked for incremental Slack Connect shared-channel scopes. */
  readonly sharedChannels?: boolean;
}

/** A start of this run, by its attempt's id. */
export interface KnownAttempt {
  readonly attemptId: string;
  readonly accountId: string;
  readonly workspaceId: string;
  readonly purpose: SlackConnectPurpose;
  readonly sharedChannels?: boolean;
}

/** A finish being sent: whose attempt it is for, when that is known. */
export interface FinishOut {
  readonly attempt: KnownAttempt | undefined;
  /** What it connects, when no attempt is known: the row the code was pasted in. */
  readonly purpose: SlackConnectPurpose | undefined;
}

/** How a code reached the app: Slack's page opened a link, or the person pasted it. */
export type CodeVia = "link" | "paste";

/** A code as it arrived. */
export interface ReceivedCode extends SlackFinishCode {
  readonly via: CodeVia;
  /** For a pasted code, what the row it was pasted in connects. */
  readonly purpose?: SlackConnectPurpose;
}

/** A code being sent, or held for Try again. */
export interface HeldCode extends ReceivedCode {
  /** The attempt it belongs to, when this run started it. */
  readonly attempt: KnownAttempt | undefined;
  /**
   * The workspace whose page offers its Try again, as a
   * {@link workspaceKey}: its attempt's, else the one on screen when it
   * was sent; `undefined` with neither.
   */
  readonly key: string | undefined;
}

export interface SlackState {
  readonly target: SlackTarget | undefined;
  readonly status: SlackStatus;
  /** The target's connection without its tag, or `null` before the first answer. */
  readonly connection: Omit<SlackConnection, "_tag"> | null;
  readonly started: StartedConnect | undefined;
  readonly knownAttempts: ReadonlyArray<KnownAttempt>;
  readonly finishing: FinishOut | undefined;
  /** Finish codes waiting for Try again after the server could not be reached, one per workspace. */
  readonly heldCodes: ReadonlyArray<HeldCode>;
  /** A finish code that arrived before an account could send it. */
  readonly pendingCode: ReceivedCode | undefined;
  /** The last code that finished, so a repeat of it is ignored. */
  readonly lastFinishedCode: string | undefined;
  /** The workspaces a disconnect is out for, as {@link workspaceKey}s. */
  readonly disconnecting: ReadonlyArray<string>;
  /** The workspaces a disconnect of the person's own account is out for. */
  readonly disconnectingAccount: ReadonlyArray<string>;
  /** The workspaces a Refresh from Slack is out for. */
  readonly refreshing: ReadonlyArray<string>;
  /** Why the last Refresh or own disconnect of a workspace failed, until it runs again. */
  readonly failures: ReadonlyArray<ActionFailure>;
  readonly load: number | undefined;
  readonly lastLoad: number;
  /** The target's People tab (`slackPeopleLists.ts`). */
  readonly people: PagedTab<SlackPerson, MatchFailure, PeopleExtra, PeopleShow>;
  /** The target's Channels tab (`slackChannelsLists.ts`). */
  readonly channels: PagedTab<SlackChannel, LinkFailure, null, null>;
  /** The target's auto-sync list (`slackAutoSyncLists.ts`). */
  readonly autoSync: PagedTab<SlackChannel, AutoSyncFailure, AutoSyncSynced, null>;
  /** The workspaces a turn of "New Slack channels" is out for. */
  readonly switchingAutoSync: ReadonlyArray<string>;
  /** The workspaces a turn of workspace DM policy is out for. */
  readonly switchingDmPolicy: ReadonlyArray<string>;
  /** The workspaces a personal DM sync start or stop is out for. */
  readonly switchingDmSync: ReadonlyArray<string>;
  /** The workspaces a turn of workspace shared channels is out for. */
  readonly switchingSharedChannels: ReadonlyArray<string>;
  readonly notice: string | null;
}

/** The actions whose failure their row shows. */
export type FailingAction =
  | "refreshing"
  | "disconnectingAccount"
  | "switchingAutoSync"
  | "switchingDmPolicy"
  | "switchingDmSync"
  | "switchingSharedChannels";

export interface ActionFailure {
  /** The workspace, as a {@link workspaceKey}. */
  readonly key: string;
  readonly action: FailingAction;
  readonly notice: string;
  /** Whether the same action again can work: only when the server could not be reached. */
  readonly canRetry: boolean;
  /** For a turn of "New Slack channels", DM policy, or personal DM sync: what it asked for, which Try again asks again. */
  readonly on?: boolean;
  /** For disconnecting the person's own account or stopping personal DM sync: whether copy removal was requested. */
  readonly removeCopies?: boolean;
}

export const noSlack: SlackState = {
  target: undefined,
  status: "loading",
  connection: null,
  started: undefined,
  knownAttempts: [],
  finishing: undefined,
  heldCodes: [],
  pendingCode: undefined,
  lastFinishedCode: undefined,
  disconnecting: [],
  disconnectingAccount: [],
  refreshing: [],
  failures: [],
  load: undefined,
  lastLoad: 0,
  people: { shown: false, wanted: undefined, list: undefined, lastLoad: 0 },
  channels: { shown: false, wanted: undefined, list: undefined, lastLoad: 0 },
  autoSync: { shown: false, wanted: undefined, list: undefined, lastLoad: 0 },
  switchingAutoSync: [],
  switchingDmPolicy: [],
  switchingDmSync: [],
  switchingSharedChannels: [],
  notice: null,
};

/** What a new target keeps of the state: everything that is not about the old target. */
const keptAcrossTargets = (state: SlackState) => ({
  started: state.started,
  knownAttempts: state.knownAttempts,
  finishing: state.finishing,
  heldCodes: state.heldCodes,
  pendingCode: state.pendingCode,
  lastFinishedCode: state.lastFinishedCode,
  disconnecting: state.disconnecting,
  disconnectingAccount: state.disconnectingAccount,
  refreshing: state.refreshing,
  failures: state.failures,
  lastLoad: state.lastLoad,
  // A tab's ask names its own workspace, which may be the new target.
  people: {
    shown: false,
    wanted: state.people.wanted,
    list: undefined,
    lastLoad: state.people.lastLoad,
  },
  channels: {
    shown: false,
    wanted: state.channels.wanted,
    list: undefined,
    lastLoad: state.channels.lastLoad,
  },
  autoSync: {
    shown: false,
    wanted: state.autoSync.wanted,
    list: undefined,
    lastLoad: state.autoSync.lastLoad,
  },
  switchingAutoSync: state.switchingAutoSync,
  switchingDmPolicy: state.switchingDmPolicy,
  switchingDmSync: state.switchingDmSync,
  switchingSharedChannels: state.switchingSharedChannels,
});

/** One key per workspace through one account. */
export const workspaceKey = (accountId: string, workspaceId: string) =>
  `${accountId}/${workspaceId}`;

/**
 * The workspace a code is for, as a {@link workspaceKey}: its attempt's
 * when this run started it, else the one on screen (a pasted code is
 * pasted on its page).
 */
export const codeKeyOf = (state: SlackState, attempt: KnownAttempt | undefined) => {
  if (attempt !== undefined) {
    return workspaceKey(attempt.accountId, attempt.workspaceId);
  }
  return state.target === undefined
    ? undefined
    : workspaceKey(state.target.accountId, state.target.workspaceId);
};

/** The code held for Try again on the target's page, if any. */
export const heldCodeOnScreen = (state: SlackState): HeldCode | undefined => {
  const { target } = state;
  if (target === undefined) {
    return undefined;
  }
  const key = workspaceKey(target.accountId, target.workspaceId);
  return state.heldCodes.find((held) => held.key === key);
};

/** The state without the code held for workspace `key`. */
export const withoutHeldCode = (state: SlackState, key: string | undefined): SlackState =>
  key === undefined || !state.heldCodes.some((held) => held.key === key)
    ? state
    : { ...state, heldCodes: state.heldCodes.filter((held) => held.key !== key) };

/** A load to run: `workspaceId`'s connection, with `token`. */
export interface StartedSlackLoad {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly token: string;
  readonly load: number;
}

/** Whether the target is this account's workspace, whatever its token. */
export const isOnScreen = (state: SlackState, accountId: string, workspaceId: string) =>
  state.target !== undefined &&
  state.target.accountId === accountId &&
  state.target.workspaceId === workspaceId;

/** Whether `started` is this account's connection of this workspace. */
const startedFor = (state: SlackState, accountId: string, workspaceId: string) =>
  state.started !== undefined &&
  state.started.accountId === accountId &&
  state.started.workspaceId === workspaceId;

/** Starts a new load of the target's connection, if it has a token. */
export const startLoad = (
  state: SlackState,
): readonly [StartedSlackLoad | undefined, SlackState] => {
  const { target } = state;
  if (target === undefined || target.token === undefined) {
    return [undefined, state];
  }
  const load = state.lastLoad + 1;
  return [
    { accountId: target.accountId, workspaceId: target.workspaceId, token: target.token, load },
    { ...state, load, lastLoad: load },
  ];
};

/**
 * Brings the state in line with the selection. Another workspace starts
 * from no connection and no notice (connections started, codes held and
 * disconnects out for others keep going); the same workspace with a new
 * token loads again and keeps what it had meanwhile.
 */
export const followSelection = (
  state: SlackState,
  selection: SlackTarget | null,
): readonly [StartedSlackLoad | undefined, SlackState] => {
  if (selection === null) {
    return [undefined, { ...noSlack, ...keptAcrossTargets(state) }];
  }
  if (!isOnScreen(state, selection.accountId, selection.workspaceId)) {
    return startLoad({
      ...noSlack,
      ...keptAcrossTargets(state),
      target: selection,
      status: selection.token === undefined ? "unreachable" : "loading",
    });
  }
  if (state.target?.token === selection.token) {
    return [undefined, state];
  }
  if (selection.token === undefined) {
    return [undefined, { ...state, target: selection, status: "unreachable", load: undefined }];
  }
  return startLoad({ ...state, target: selection });
};

/** Records the answer of load number `load`, if it is still the latest. */
export const finishLoad = (
  state: SlackState,
  load: number,
  connection: Omit<SlackConnection, "_tag"> | undefined,
): SlackState => {
  if (state.load !== load) {
    return state;
  }
  return connection === undefined
    ? { ...state, status: "unreachable", load: undefined }
    : { ...state, status: "loaded", connection, load: undefined };
};

/**
 * Puts an action's answer in place, if the target is still `workspaceId`
 * through `accountId`: one workspace can be reachable from two accounts,
 * whose views of it differ (the account's own Slack account).
 */
export const withConnection = (
  state: SlackState,
  accountId: string,
  workspaceId: string,
  connection: Omit<SlackConnection, "_tag">,
): SlackState =>
  isOnScreen(state, accountId, workspaceId)
    ? { ...state, status: "loaded", connection, load: undefined }
    : state;

/** A start answered with its attempt's id: it now waits for the browser. */
export const withAttemptStarted = (state: SlackState, attempt: KnownAttempt): SlackState => ({
  ...state,
  started: startedFor(state, attempt.accountId, attempt.workspaceId)
    ? { ...attempt, stage: "waiting" }
    : state.started,
  knownAttempts: [
    ...state.knownAttempts.filter((known) => known.attemptId !== attempt.attemptId),
    attempt,
  ].slice(-maxKnownAttempts),
});

/** The start this run made of attempt `attemptId`, if it remembers one. */
export const knownAttemptOf = (
  state: SlackState,
  attemptId: string | undefined,
): KnownAttempt | undefined =>
  attemptId === undefined
    ? undefined
    : state.knownAttempts.find((known) => known.attemptId === attemptId);

/** Whether `started` is the connection of `attempt`. */
const isStartOf = (state: SlackState, attempt: KnownAttempt | undefined) =>
  attempt !== undefined &&
  state.started !== undefined &&
  state.started.attemptId === attempt.attemptId;

/**
 * A finish succeeded through `accountId` for `workspaceId`: the start of
 * that account and workspace ends (it is connected), its attempt is
 * forgotten, the codes held for it (and the one sent) are dropped, and the
 * code is remembered so a repeat of it is ignored.
 */
export const withFinished = (
  state: SlackState,
  code: HeldCode,
  accountId: string,
  workspaceId: string,
): SlackState => {
  const connected = workspaceKey(accountId, workspaceId);
  return {
    ...state,
    started: startedFor(state, accountId, workspaceId) ? undefined : state.started,
    knownAttempts: state.knownAttempts.filter(
      (known) => known.accountId !== accountId || known.workspaceId !== workspaceId,
    ),
    finishing: undefined,
    heldCodes: state.heldCodes.filter(
      (held) => held.key !== connected && held.key !== code.key && held.code !== code.code,
    ),
    failures: state.failures.filter(
      (failure) => failure.key !== connected || failure.action !== "switchingSharedChannels",
    ),
    lastFinishedCode: code.code,
    notice: null,
  };
};

/**
 * A finish of `code` was refused, or could not reach the server
 * (`unreachable`). A start ends only when the code was its own attempt's
 * and the server refused it: an unreachable server keeps it waiting, with
 * the code held for Try again on its workspace's page (in place of an
 * older one held there; other workspaces' stay); a code of no known
 * attempt changes no start.
 */
export const withFinishFailed = (
  state: SlackState,
  code: HeldCode,
  unreachable: boolean,
  notice: string | null,
): SlackState => {
  const own = isStartOf(state, code.attempt);
  const others = withoutHeldCode(state, code.key).heldCodes;
  return {
    ...state,
    started: own && !unreachable ? undefined : state.started,
    finishing: undefined,
    heldCodes: unreachable && code.key !== undefined ? [...others, code] : others,
    notice,
  };
};

/**
 * Whether a code the server did not find (`SlackConnectNotFound`) says
 * nothing: only a code that came as a link (never a pasted one), not of an
 * attempt this run started for another workspace, while what it would
 * connect is connected on screen: for an attempt of the person's own
 * account, their account; for the workspace's, the workspace; for a link
 * of no known attempt, both (a workspace connect connects its admin's
 * account too). Such a link is Slack's page opening the app again for a
 * connection that finished meanwhile: on another computer, by the same
 * code before a restart (this run cannot know it finished), or by the code
 * pasted first. The code that just finished this run is ignored before it
 * is sent (`lastFinishedCode`). A pasted code always says it does not
 * work: a mistyped paste must not pass in silence.
 */
export const isQuietNotFound = (
  state: SlackState,
  code: { readonly via: CodeVia; readonly attempt: KnownAttempt | undefined },
) => {
  const { target, connection } = state;
  if (code.via !== "link" || target === undefined) {
    return false;
  }
  const { attempt } = code;
  if (
    attempt !== undefined &&
    (attempt.accountId !== target.accountId || attempt.workspaceId !== target.workspaceId)
  ) {
    return false;
  }
  const workspaceConnected = connection?.workspace?.status === "connected";
  const accountConnected = connection?.account?.status === "connected";
  if (attempt === undefined) {
    return workspaceConnected && accountConnected;
  }
  return attempt.purpose === "own" ? accountConnected : workspaceConnected;
};

/** The actions kept per workspace while they are out. */
export type WorkspaceAction =
  | "disconnecting"
  | "disconnectingAccount"
  | "refreshing"
  | "switchingAutoSync"
  | "switchingDmPolicy"
  | "switchingDmSync"
  | "switchingSharedChannels";

/** Drops a recorded failure for one action on one workspace. */
export const withoutActionFailure = (
  state: SlackState,
  action: FailingAction,
  accountId: string,
  workspaceId: string,
): SlackState => {
  const key = workspaceKey(accountId, workspaceId);
  const failures = state.failures.filter(
    (failure) => failure.key !== key || failure.action !== action,
  );
  return failures.length === state.failures.length ? state : { ...state, failures };
};

/** Marks an action out, or no longer out, for one workspace. */
export const withActionOut = (
  state: SlackState,
  action: WorkspaceAction,
  accountId: string,
  workspaceId: string,
  out: boolean,
): SlackState => {
  const key = workspaceKey(accountId, workspaceId);
  const others = state[action].filter((candidate) => candidate !== key);
  return {
    ...state,
    [action]: out ? [...others, key] : others,
    // An action that runs again forgets its earlier failure.
    failures: out
      ? state.failures.filter((failure) => failure.key !== key || failure.action !== action)
      : state.failures,
  };
};

/**
 * A workspace action (Refresh, own disconnect, "New Slack channels",
 * workspace DM policy, or personal DM sync start/stop) failed: its row
 * says why.
 */
export const withActionFailed = (
  state: SlackState,
  action: FailingAction,
  accountId: string,
  workspaceId: string,
  failed: {
    readonly notice: string;
    readonly canRetry: boolean;
    readonly on?: boolean;
    readonly removeCopies?: boolean;
  },
): SlackState => {
  const key = workspaceKey(accountId, workspaceId);
  return {
    ...state,
    failures: [
      ...state.failures.filter((failure) => failure.key !== key || failure.action !== action),
      { key, action, ...failed },
    ],
  };
};

const failureOf = (state: SlackState, key: string, action: FailingAction) =>
  state.failures.find((failure) => failure.key === key && failure.action === action);

/**
 * How far a connection of the target has got, and what it is for: its
 * start's stage, or `finishing` while a finish is out for its attempt, its
 * workspace, or no known attempt (a pasted code finishes from the page on
 * screen, for what the row it was pasted in connects, else the target's
 * start, else the workspace).
 */
const connectingOf = (
  state: SlackState,
  target: SlackTarget,
): {
  readonly stage: SlackConnecting;
  readonly purpose: SlackConnectPurpose;
  readonly sharedChannels: boolean;
} => {
  const { finishing } = state;
  const started = startedFor(state, target.accountId, target.workspaceId)
    ? state.started
    : undefined;
  if (finishing !== undefined) {
    const attempt = finishing.attempt;
    if (attempt === undefined) {
      return {
        stage: "finishing",
        purpose: finishing.purpose ?? started?.purpose ?? "workspace",
        sharedChannels: started?.sharedChannels === true,
      };
    }
    if (attempt.accountId === target.accountId && attempt.workspaceId === target.workspaceId) {
      return {
        stage: "finishing",
        purpose: attempt.purpose,
        sharedChannels: attempt.sharedChannels === true,
      };
    }
  }
  return started === undefined
    ? { stage: "idle", purpose: "workspace", sharedChannels: false }
    : {
        stage: started.stage,
        purpose: started.purpose,
        sharedChannels: started.sharedChannels === true,
      };
};

/** The window's view of the target, with a connection started for it. */
export const slackForView = (state: SlackState): SlackWorkspaceView | null => {
  const { target } = state;
  if (target === undefined) {
    return null;
  }
  const key = workspaceKey(target.accountId, target.workspaceId);
  const connecting = connectingOf(state, target);
  const disconnectAccountFailure = failureOf(state, key, "disconnectingAccount");
  return {
    accountId: target.accountId,
    workspaceId: target.workspaceId,
    status: state.status,
    connection: state.connection,
    connecting: connecting.stage,
    connectingPurpose: connecting.purpose,
    ...(connecting.stage !== "idle" &&
    connecting.purpose === "workspace" &&
    connecting.sharedChannels
      ? { connectingSharedChannels: true }
      : {}),
    canRetryFinish: heldCodeOnScreen(state) !== undefined,
    disconnecting: state.disconnecting.includes(key),
    disconnectingAccount: state.disconnectingAccount.includes(key),
    refreshing: state.refreshing.includes(key),
    refreshFailure: failureOf(state, key, "refreshing")?.notice ?? null,
    disconnectAccountFailure: disconnectAccountFailure?.notice ?? null,
    disconnectAccountRemoveCopies: disconnectAccountFailure?.removeCopies === true,
    people: peopleForView(state.people.list),
    channels: channelsForView(state.channels.list),
    autoSync: autoSyncForView(state.autoSync.list),
    switchingAutoSync: state.switchingAutoSync.includes(key),
    autoSyncSwitchFailure: switchFailureOf(failureOf(state, key, "switchingAutoSync")),
    switchingDmPolicy: state.switchingDmPolicy.includes(key),
    dmPolicyFailure: dmPolicyFailureOf(failureOf(state, key, "switchingDmPolicy")),
    switchingDmSync: state.switchingDmSync.includes(key),
    dmSyncFailure: dmSyncFailureOf(failureOf(state, key, "switchingDmSync")),
    switchingSharedChannels: state.switchingSharedChannels.includes(key),
    sharedChannelsFailure: sharedChannelsFailureOf(
      failureOf(state, key, "switchingSharedChannels"),
    ),
  };
};

/** A failed turn of "New Slack channels" as the window gets it, or `null`. */
const switchFailureOf = (failure: ActionFailure | undefined) =>
  failure === undefined
    ? null
    : { notice: failure.notice, on: failure.on ?? false, canRetry: failure.canRetry };

/** A failed turn of workspace DM policy as the window gets it, or `null`. */
const dmPolicyFailureOf = (failure: ActionFailure | undefined) =>
  failure === undefined
    ? null
    : { notice: failure.notice, allow: failure.on ?? false, canRetry: failure.canRetry };

/** A failed personal DM sync start/stop as the window gets it, or `null`. */
const dmSyncFailureOf = (failure: ActionFailure | undefined) =>
  failure === undefined
    ? null
    : {
        notice: failure.notice,
        action: failure.on === false ? ("stop" as const) : ("start" as const),
        ...(failure.removeCopies === undefined ? {} : { removeCopies: failure.removeCopies }),
        canRetry: failure.canRetry,
      };

/** A failed turn of workspace shared channels as the window gets it, or `null`. */
const sharedChannelsFailureOf = (failure: ActionFailure | undefined) =>
  failure === undefined
    ? null
    : { notice: failure.notice, enabled: failure.on ?? false, canRetry: failure.canRetry };

/**
 * Whether the Zeke Sync bot's state changed in the workspace's connection
 * between `before` and `after`, for the same workspace on screen, both
 * answered: the channel list says where the bot may post (`botPosts`),
 * so it is read again. A change of workspace, or a first answer, loads the
 * list anyway.
 */
export const botStateChanged = (before: SlackState, after: SlackState): boolean =>
  before.target !== undefined &&
  after.target !== undefined &&
  before.target.accountId === after.target.accountId &&
  before.target.workspaceId === after.target.workspaceId &&
  before.connection !== null &&
  after.connection !== null &&
  before.connection.workspace?.bot?.state !== after.connection.workspace?.bot?.state;
