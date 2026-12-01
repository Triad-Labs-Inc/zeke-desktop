import type {
  SlackConnecting,
  SlackConnection,
  SlackStatus,
  SlackWorkspaceView,
} from "@zeke/shared";

/**
 * What the app knows about the selected workspace's Slack connection, and
 * about a connection the person started here. Plain values and pure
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
 *   workspace is on screen.
 * - The finish code from the browser is held in memory only while a
 *   finish that could not reach the server waits for Try again
 *   (`heldCode`), never in the view or on the disk.
 */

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
  readonly stage: Exclude<SlackConnecting, "idle">;
}

export interface SlackState {
  readonly target: SlackTarget | undefined;
  readonly status: SlackStatus;
  /** The target's connection without its tag, or `null` before the first answer. */
  readonly connection: Omit<SlackConnection, "_tag"> | null;
  readonly started: StartedConnect | undefined;
  /** A finish code waiting for Try again after the server could not be reached. */
  readonly heldCode: string | undefined;
  readonly disconnecting: boolean;
  readonly load: number | undefined;
  readonly lastLoad: number;
  readonly notice: string | null;
}

export const noSlack: SlackState = {
  target: undefined,
  status: "loading",
  connection: null,
  started: undefined,
  heldCode: undefined,
  disconnecting: false,
  load: undefined,
  lastLoad: 0,
  notice: null,
};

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
 * from no connection and no notice (a connection started for the old one
 * keeps going); the same workspace with a new token loads again and keeps
 * what it had meanwhile.
 */
export const followSelection = (
  state: SlackState,
  selection: SlackTarget | null,
): readonly [StartedSlackLoad | undefined, SlackState] => {
  if (selection === null) {
    return [
      undefined,
      { ...noSlack, started: state.started, heldCode: state.heldCode, lastLoad: state.lastLoad },
    ];
  }
  if (!isOnScreen(state, selection.accountId, selection.workspaceId)) {
    return startLoad({
      ...noSlack,
      target: selection,
      status: selection.token === undefined ? "unreachable" : "loading",
      started: state.started,
      heldCode: state.heldCode,
      lastLoad: state.lastLoad,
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

/** The window's view of the target, with a connection started for it. */
export const slackForView = (state: SlackState): SlackWorkspaceView | null => {
  const { target } = state;
  if (target === undefined) {
    return null;
  }
  const startedHere =
    state.started !== undefined &&
    state.started.accountId === target.accountId &&
    state.started.workspaceId === target.workspaceId;
  return {
    accountId: target.accountId,
    workspaceId: target.workspaceId,
    status: state.status,
    connection: state.connection,
    connecting: startedHere ? (state.started?.stage ?? "idle") : "idle",
    canRetryFinish: startedHere && state.heldCode !== undefined,
    disconnecting: state.disconnecting,
  };
};
