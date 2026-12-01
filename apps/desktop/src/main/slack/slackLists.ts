import type {
  SlackConnecting,
  SlackConnection,
  SlackConnectPurpose,
  SlackPeoplePage,
  SlackPerson,
  SlackStatus,
  SlackWorkspaceView,
} from "@zeke/shared";
import { slackPeoplePageSize, slackPeopleReloadMaxSize } from "@zeke/shared/slackPeopleLimits";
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
 *   that arrived before the accounts were confirmed (`pendingCode`), those
 *   whose finish could not reach the server, for Try again (`heldCodes`,
 *   one per workspace: its attempt's, or for a code of no known attempt
 *   the one on screen when it was sent, so a code for one workspace never
 *   takes another's Try again away), and the last one that finished
 *   (`lastFinishedCode`), so the page's link and the pasted code, or a
 *   second press of Open Zeke, never say that a code which just worked
 *   does not work.
 * - A link the server does not find says nothing while the workspace on
 *   screen is connected (`isQuietNotFound`): after a restart, a second
 *   press of Open Zeke on Slack's page still open sends a code this run
 *   cannot know finished. A pasted code always says so, since a mistyped
 *   paste must not pass in silence.
 * - A connection is for the workspace or for the person's own account
 *   (`purpose`, on the start and its attempt); the view says which while
 *   one is under way (`connectingPurpose`), so the right row shows it.
 * - Disconnects, of the workspace and of the person's own account, and
 *   Refresh from Slack are kept per workspace (`disconnecting`,
 *   `disconnectingAccount`, `refreshing`).
 * - The People tab (`people`) loads only once the window asks for it, for
 *   one search at a time, page after page; a new search starts again from
 *   the first page, and only the latest load counts. A reload after a
 *   change (`SlackChanged`) keeps what is shown until its answer. Another
 *   workspace starts without it.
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
}

/** A start of this run, by its attempt's id. */
export interface KnownAttempt {
  readonly attemptId: string;
  readonly accountId: string;
  readonly workspaceId: string;
  readonly purpose: SlackConnectPurpose;
}

/** The People tab: the pages loaded for one search. */
export interface PeopleState {
  readonly query: string;
  readonly status: SlackStatus;
  readonly rows: ReadonlyArray<SlackPerson>;
  readonly nextCursor: string | null;
  readonly matchedUserIds: ReadonlyArray<string>;
  /** The load out, if any: its number, and whether it adds the next page. */
  readonly load: { readonly number: number; readonly more: boolean } | undefined;
  /** The people whose match is being saved. */
  readonly matching: ReadonlyArray<string>;
}

/** A finish being sent: whose attempt it is for, when that is known. */
export interface FinishOut {
  readonly attempt: KnownAttempt | undefined;
}

/** How a code reached the app: Slack's page opened a link, or the person pasted it. */
export type CodeVia = "link" | "paste";

/** A code as it arrived. */
export interface ReceivedCode extends SlackFinishCode {
  readonly via: CodeVia;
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
  readonly load: number | undefined;
  readonly lastLoad: number;
  readonly people: PeopleState | undefined;
  readonly lastPeopleLoad: number;
  readonly notice: string | null;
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
  load: undefined,
  lastLoad: 0,
  people: undefined,
  lastPeopleLoad: 0,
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
  lastLoad: state.lastLoad,
  lastPeopleLoad: state.lastPeopleLoad,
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
 * nothing: only a code that came as a link (never a pasted one), while the
 * workspace on screen is connected, and not of an attempt this run started
 * for another workspace. Such a link is Slack's page opening the app again
 * for a connection that finished meanwhile: on another computer, by the
 * same code before a restart (this run cannot know it finished), or by the
 * code pasted first. The code that just finished this run is ignored
 * before it is sent (`lastFinishedCode`). A pasted code always says it does
 * not work: a mistyped paste must not pass in silence.
 */
export const isQuietNotFound = (
  state: SlackState,
  code: { readonly via: CodeVia; readonly attempt: KnownAttempt | undefined },
) =>
  code.via === "link" &&
  state.target !== undefined &&
  (code.attempt === undefined ||
    (code.attempt.accountId === state.target.accountId &&
      code.attempt.workspaceId === state.target.workspaceId)) &&
  state.connection?.workspace?.status === "connected";

/** The actions kept per workspace while they are out. */
export type WorkspaceAction = "disconnecting" | "disconnectingAccount" | "refreshing";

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
  return { ...state, [action]: out ? [...others, key] : others };
};

/** Marks a disconnect out, or no longer out, for one workspace. */
export const withDisconnecting = (
  state: SlackState,
  accountId: string,
  workspaceId: string,
  out: boolean,
): SlackState => withActionOut(state, "disconnecting", accountId, workspaceId, out);

/**
 * How far a connection of the target has got, and what it is for: its
 * start's stage, or `finishing` while a finish is out for its attempt, its
 * workspace, or no known attempt (a pasted code finishes from the page on
 * screen, for whatever the target's start is for, else the workspace).
 */
const connectingOf = (
  state: SlackState,
  target: SlackTarget,
): { readonly stage: SlackConnecting; readonly purpose: SlackConnectPurpose } => {
  const { finishing } = state;
  const started = startedFor(state, target.accountId, target.workspaceId)
    ? state.started
    : undefined;
  if (finishing !== undefined) {
    const attempt = finishing.attempt;
    if (attempt === undefined) {
      return { stage: "finishing", purpose: started?.purpose ?? "workspace" };
    }
    if (attempt.accountId === target.accountId && attempt.workspaceId === target.workspaceId) {
      return { stage: "finishing", purpose: attempt.purpose };
    }
  }
  return started === undefined
    ? { stage: "idle", purpose: "workspace" }
    : { stage: started.stage, purpose: started.purpose };
};

/** The window's view of the target, with a connection started for it. */
export const slackForView = (state: SlackState): SlackWorkspaceView | null => {
  const { target } = state;
  if (target === undefined) {
    return null;
  }
  const key = workspaceKey(target.accountId, target.workspaceId);
  const connecting = connectingOf(state, target);
  const { people } = state;
  return {
    accountId: target.accountId,
    workspaceId: target.workspaceId,
    status: state.status,
    connection: state.connection,
    connecting: connecting.stage,
    connectingPurpose: connecting.purpose,
    canRetryFinish: heldCodeOnScreen(state) !== undefined,
    disconnecting: state.disconnecting.includes(key),
    disconnectingAccount: state.disconnectingAccount.includes(key),
    refreshing: state.refreshing.includes(key),
    people:
      people === undefined
        ? null
        : {
            query: people.query,
            status: people.status,
            people: people.rows,
            hasMore: people.nextCursor !== null,
            loadingMore: people.load?.more === true,
            matchedUserIds: people.matchedUserIds,
            matching: people.matching,
          },
  };
};

/** A load of the People tab to run. */
export interface StartedPeopleLoad {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly token: string;
  readonly number: number;
  readonly query: string;
  readonly cursor: string | null;
  /** More than a page: a reload of the rows shown. */
  readonly limit: number | undefined;
}

/**
 * Starts a load of the People tab, if the target has a token:
 *
 * - `search`: the first page of `query`. A new search shows nothing until
 *   its answer; the same one again (a reload) keeps what is shown, and
 *   asks for as many rows as are shown (at most
 *   `slackPeopleReloadMaxSize`), so the pages loaded with Show more stay.
 * - `more`: the next page of the search shown, if there is one and no
 *   load is out.
 */
export const startPeopleLoad = (
  state: SlackState,
  request: { readonly kind: "search"; readonly query: string } | { readonly kind: "more" },
): readonly [StartedPeopleLoad | undefined, SlackState] => {
  const { target, people } = state;
  if (target === undefined || target.token === undefined) {
    return [undefined, state];
  }
  const token = target.token;
  const number = state.lastPeopleLoad + 1;
  const started = (query: string, cursor: string | null, limit?: number) => ({
    accountId: target.accountId,
    workspaceId: target.workspaceId,
    token,
    number,
    query,
    cursor,
    limit,
  });
  if (request.kind === "more") {
    if (people === undefined || people.nextCursor === null || people.load !== undefined) {
      return [undefined, state];
    }
    return [
      started(people.query, people.nextCursor),
      {
        ...state,
        lastPeopleLoad: number,
        people: { ...people, load: { number, more: true } },
      },
    ];
  }
  const same = people !== undefined && people.query === request.query;
  const shown = same ? people.rows.length : 0;
  return [
    started(
      request.query,
      null,
      shown > slackPeoplePageSize ? Math.min(shown, slackPeopleReloadMaxSize) : undefined,
    ),
    {
      ...state,
      lastPeopleLoad: number,
      people: {
        query: request.query,
        status: same ? people.status : "loading",
        rows: same ? people.rows : [],
        nextCursor: same ? people.nextCursor : null,
        matchedUserIds: people?.matchedUserIds ?? [],
        load: { number, more: false },
        matching: people?.matching ?? [],
      },
    },
  ];
};

/**
 * Records the answer of People load `number` (`undefined` for a failure),
 * if it is still the latest: a first page replaces the rows, the next
 * page adds its own. A failure keeps the rows and says `unreachable`.
 */
export const finishPeopleLoad = (
  state: SlackState,
  number: number,
  page: SlackPeoplePage | undefined,
): SlackState => {
  const { people } = state;
  if (people === undefined || people.load?.number !== number) {
    return state;
  }
  if (page === undefined) {
    return { ...state, people: { ...people, status: "unreachable", load: undefined } };
  }
  const known = new Set(people.load.more ? people.rows.map((row) => row.id) : []);
  return {
    ...state,
    people: {
      ...people,
      status: "loaded",
      rows: people.load.more
        ? [...people.rows, ...page.people.filter((row) => !known.has(row.id))]
        : page.people,
      nextCursor: page.nextCursor,
      matchedUserIds: page.matchedUserIds,
      load: undefined,
    },
  };
};

/** Marks `personId`'s match as being saved, or saved (`saving` false). */
export const withMatching = (state: SlackState, personId: string, saving: boolean): SlackState => {
  const { people } = state;
  if (people === undefined) {
    return state;
  }
  const others = people.matching.filter((id) => id !== personId);
  return { ...state, people: { ...people, matching: saving ? [...others, personId] : others } };
};

/**
 * Puts a match's answer in place, if the target is still `workspaceId`:
 * the person's row, and who is matched.
 */
export const withPersonMatched = (
  state: SlackState,
  workspaceId: string,
  person: SlackPerson,
): SlackState => {
  const { people } = state;
  if (people === undefined || state.target?.workspaceId !== workspaceId) {
    return state;
  }
  const before = people.rows.find((row) => row.id === person.id);
  const matched = new Set(people.matchedUserIds);
  if (before?.match !== null && before?.match !== undefined) {
    matched.delete(before.match.userId);
  }
  if (person.match !== null) {
    matched.add(person.match.userId);
  }
  return {
    ...state,
    people: {
      ...people,
      rows: people.rows.map((row) => (row.id === person.id ? person : row)),
      matchedUserIds: [...matched],
    },
  };
};
