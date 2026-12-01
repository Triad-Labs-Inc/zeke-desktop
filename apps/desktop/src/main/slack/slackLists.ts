import type {
  SlackConnecting,
  SlackConnection,
  SlackStatus,
  SlackWorkspaceView,
} from "@zeke/shared";
import type { SlackFinishCode } from "./slackCode.ts";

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
 *   that arrived before the accounts were confirmed (`pendingCode`), one
 *   whose finish could not reach the server, for Try again (`heldCode`),
 *   and the last one that finished (`lastFinishedCode`), so the page's
 *   link and the pasted code, or a second press of Open Zeke, never say
 *   that a code which just worked does not work.
 * - Disconnects are kept per workspace (`disconnecting`).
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
}

/** A start of this run, by its attempt's id. */
export interface KnownAttempt {
  readonly attemptId: string;
  readonly accountId: string;
  readonly workspaceId: string;
}

/** A finish being sent: whose attempt it is for, when that is known. */
export interface FinishOut {
  readonly attempt: KnownAttempt | undefined;
}

/** A code held for later, with the attempt it belongs to when known. */
export interface HeldCode extends SlackFinishCode {
  readonly attempt: KnownAttempt | undefined;
}

export interface SlackState {
  readonly target: SlackTarget | undefined;
  readonly status: SlackStatus;
  /** The target's connection without its tag, or `null` before the first answer. */
  readonly connection: Omit<SlackConnection, "_tag"> | null;
  readonly started: StartedConnect | undefined;
  readonly knownAttempts: ReadonlyArray<KnownAttempt>;
  readonly finishing: FinishOut | undefined;
  /** A finish code waiting for Try again after the server could not be reached. */
  readonly heldCode: HeldCode | undefined;
  /** A finish code that arrived before an account could send it. */
  readonly pendingCode: SlackFinishCode | undefined;
  /** The last code that finished, so a repeat of it is ignored. */
  readonly lastFinishedCode: string | undefined;
  /** The workspaces a disconnect is out for, as {@link workspaceKey}s. */
  readonly disconnecting: ReadonlyArray<string>;
  readonly load: number | undefined;
  readonly lastLoad: number;
  readonly notice: string | null;
}

export const noSlack: SlackState = {
  target: undefined,
  status: "loading",
  connection: null,
  started: undefined,
  knownAttempts: [],
  finishing: undefined,
  heldCode: undefined,
  pendingCode: undefined,
  lastFinishedCode: undefined,
  disconnecting: [],
  load: undefined,
  lastLoad: 0,
  notice: null,
};

/** What a new target keeps of the state: everything that is not about the old target. */
const keptAcrossTargets = (state: SlackState) => ({
  started: state.started,
  knownAttempts: state.knownAttempts,
  finishing: state.finishing,
  heldCode: state.heldCode,
  pendingCode: state.pendingCode,
  lastFinishedCode: state.lastFinishedCode,
  disconnecting: state.disconnecting,
  lastLoad: state.lastLoad,
});

/** One key per workspace through one account. */
export const workspaceKey = (accountId: string, workspaceId: string) =>
  `${accountId}/${workspaceId}`;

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
 * forgotten, and the code is remembered so a repeat of it is ignored.
 */
export const withFinished = (
  state: SlackState,
  code: string,
  accountId: string,
  workspaceId: string,
): SlackState => ({
  ...state,
  started: startedFor(state, accountId, workspaceId) ? undefined : state.started,
  knownAttempts: state.knownAttempts.filter(
    (known) => known.accountId !== accountId || known.workspaceId !== workspaceId,
  ),
  finishing: undefined,
  heldCode: undefined,
  lastFinishedCode: code,
  notice: null,
});

/**
 * A finish of `code` was refused, or could not reach the server
 * (`unreachable`). A start ends only when the code was its own attempt's
 * and the server refused it: an unreachable server keeps it waiting, with
 * the code held for Try again; a code of no known attempt changes no
 * start.
 */
export const withFinishFailed = (
  state: SlackState,
  code: HeldCode,
  unreachable: boolean,
  notice: string | null,
): SlackState => {
  const own = isStartOf(state, code.attempt);
  return {
    ...state,
    started: own && !unreachable ? undefined : state.started,
    finishing: undefined,
    heldCode: unreachable ? code : undefined,
    notice,
  };
};

/**
 * Whether a code the server did not find (`SlackConnectNotFound`) says
 * nothing: only a code of an attempt this run started for the workspace
 * on screen, once that workspace is connected (finished meanwhile, on
 * another computer or by the same code again). The code that just
 * finished is ignored before it is sent (`lastFinishedCode`). A code of
 * no known attempt, or of another workspace's, says it does not work,
 * whatever the workspace on screen is.
 */
export const isQuietNotFound = (state: SlackState, attempt: KnownAttempt | undefined) =>
  attempt !== undefined &&
  state.target !== undefined &&
  attempt.accountId === state.target.accountId &&
  attempt.workspaceId === state.target.workspaceId &&
  state.connection?.workspace?.status === "connected";

/** Marks a disconnect out, or no longer out, for one workspace. */
export const withDisconnecting = (
  state: SlackState,
  accountId: string,
  workspaceId: string,
  out: boolean,
): SlackState => {
  const key = workspaceKey(accountId, workspaceId);
  const others = state.disconnecting.filter((candidate) => candidate !== key);
  return { ...state, disconnecting: out ? [...others, key] : others };
};

/**
 * How far a connection of the target has got: its start's stage, or
 * `finishing` while a finish is out for its attempt, its workspace, or no
 * known attempt (a pasted code finishes from the page on screen).
 */
const connectingOf = (state: SlackState, target: SlackTarget): SlackConnecting => {
  const { finishing } = state;
  const startedHere = startedFor(state, target.accountId, target.workspaceId);
  if (finishing !== undefined) {
    const attempt = finishing.attempt;
    if (
      attempt === undefined
        ? true
        : attempt.accountId === target.accountId && attempt.workspaceId === target.workspaceId
    ) {
      return "finishing";
    }
  }
  return startedHere ? (state.started?.stage ?? "idle") : "idle";
};

/** The window's view of the target, with a connection started for it. */
export const slackForView = (state: SlackState): SlackWorkspaceView | null => {
  const { target } = state;
  if (target === undefined) {
    return null;
  }
  const held = state.heldCode?.attempt;
  return {
    accountId: target.accountId,
    workspaceId: target.workspaceId,
    status: state.status,
    connection: state.connection,
    connecting: connectingOf(state, target),
    canRetryFinish:
      state.heldCode !== undefined &&
      (held === undefined ||
        (held.accountId === target.accountId && held.workspaceId === target.workspaceId)),
    disconnecting: state.disconnecting.includes(workspaceKey(target.accountId, target.workspaceId)),
  };
};
