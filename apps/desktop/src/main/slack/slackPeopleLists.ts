import type {
  MatchSlackPersonRequest,
  SlackPeoplePage,
  SlackPeopleView,
  SlackPerson,
  SlackStatus,
} from "@zeke/shared";
import { slackPeoplePageSize, slackPeopleReloadMaxSize } from "@zeke/shared/slackPeopleLimits";
import { isOnScreen, type SlackState } from "./slackLists.ts";

/**
 * Settings › Slack › People as the main process holds it: the pages loaded
 * for one search, the matches being saved and those that failed. Plain
 * values and pure functions over `SlackState` (`slackLists.ts`); `Slack`
 * runs them (`slackPeopleActions.ts`).
 *
 * Rules:
 *
 * - People are held only while the window shows the People tab
 *   (`peopleShown`, which the window reports): hidden, they are dropped,
 *   and nothing reloads them. Another workspace starts without them.
 * - The window asks for the first page when it holds none, but that ask
 *   can start nothing (the workspace not on screen yet, its account not
 *   confirmed yet), and the window has no reason to ask again. So the ask
 *   is kept (`peopleWanted`) until the tab hides, and while it names the
 *   target, which has a token and holds no people (no page, no load out,
 *   no failure), its search starts ({@link startWantedPeopleLoad}, after
 *   every change of the target). A failure is held as `unreachable`, with
 *   Try again, so it never starts again by itself.
 * - One search at a time, page after page; a new search starts again from
 *   the first page, and only the latest load counts.
 * - A reload of the search shown (after `SlackChanged`, a live open or a
 *   passed check) keeps what is shown until its answer and asks for as many
 *   rows as are shown. It never cancels a Show more that is out: it waits
 *   for that page (`reloadWanted`), then runs.
 * - A match that fails stays on its person's row with Try again
 *   (`matchFailures`), until that person's next match.
 */

/** The People tab: the pages loaded for one search. */
export interface PeopleState {
  readonly query: string;
  readonly status: SlackStatus;
  readonly rows: ReadonlyArray<SlackPerson>;
  readonly nextCursor: string | null;
  readonly matchedUserIds: ReadonlyArray<string>;
  /** The load out, if any: its number, and whether it adds the next page. */
  readonly load: { readonly number: number; readonly more: boolean } | undefined;
  /** A reload asked for while a Show more was out: it runs once that page is in. */
  readonly reloadWanted: boolean;
  /** The last load was refused for the person's role. */
  readonly refused: boolean;
  /** The people whose match is being saved. */
  readonly matching: ReadonlyArray<string>;
  /** The matches that failed, one per person, with the choice to send again. */
  readonly matchFailures: ReadonlyArray<MatchFailure>;
}

export interface MatchFailure {
  readonly personId: string;
  readonly notice: string;
  readonly choice: MatchSlackPersonRequest;
}

/** The People tab the window shows, and the search in its box, as it last asked. */
export interface PeopleWish {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly query: string;
}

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

export type PeopleRequest =
  | { readonly kind: "search"; readonly query: string }
  | { readonly kind: "reload" }
  | { readonly kind: "more" };

/**
 * The window shows the People tab of the target (`shown`), or no longer
 * does: then its people are dropped, a load out is forgotten, and so is
 * its ask (`peopleWanted`), on screen or not.
 */
export const withPeopleShown = (
  state: SlackState,
  accountId: string,
  workspaceId: string,
  shown: boolean,
): SlackState => {
  const wish = state.peopleWanted;
  const forgotten =
    !shown && wish?.accountId === accountId && wish.workspaceId === workspaceId
      ? { ...state, peopleWanted: undefined }
      : state;
  if (!isOnScreen(forgotten, accountId, workspaceId)) {
    return forgotten;
  }
  return shown
    ? { ...forgotten, peopleShown: true }
    : { ...forgotten, peopleShown: false, people: undefined };
};

/** The window asks for the first page of `query` in the People tab of `workspaceId` through `accountId`. */
export const withPeopleWanted = (
  state: SlackState,
  accountId: string,
  workspaceId: string,
  query: string,
): SlackState => ({ ...state, peopleWanted: { accountId, workspaceId, query } });

/**
 * Starts the search the window asked for (`peopleWanted`), if it names the
 * target, which has a token, and nothing is held for the tab (no page, no
 * load out, no failure): see the rules at the top.
 */
export const startWantedPeopleLoad = (
  state: SlackState,
): readonly [StartedPeopleLoad | undefined, SlackState] => {
  const wish = state.peopleWanted;
  if (
    wish === undefined ||
    state.people !== undefined ||
    state.target?.token === undefined ||
    !isOnScreen(state, wish.accountId, wish.workspaceId)
  ) {
    return [undefined, state];
  }
  return startPeopleLoad({ ...state, peopleShown: true }, { kind: "search", query: wish.query });
};

/**
 * Starts a load of the People tab, if the target has a token and the
 * window shows the tab:
 *
 * - `search`: the first page of `query`. A new search shows nothing until
 *   its answer; the same one again keeps what is shown, as a reload does.
 * - `reload`: the search shown again, asking for as many rows as are shown
 *   (at most `slackPeopleReloadMaxSize`), so the pages loaded with Show
 *   more stay. While a Show more is out it waits for it (`reloadWanted`).
 *   Nothing when no search is shown.
 * - `more`: the next page of the search shown, if there is one and no
 *   load is out.
 */
export const startPeopleLoad = (
  state: SlackState,
  request: PeopleRequest,
): readonly [StartedPeopleLoad | undefined, SlackState] => {
  const { target, people } = state;
  if (target === undefined || target.token === undefined || !state.peopleShown) {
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
  if (request.kind === "reload" && people === undefined) {
    return [undefined, state];
  }
  const query = request.kind === "search" ? request.query : (people?.query ?? "");
  const same = people !== undefined && people.query === query;
  if (same && people.load?.more === true) {
    return [undefined, { ...state, people: { ...people, reloadWanted: true } }];
  }
  const shown = same ? people.rows.length : 0;
  return [
    started(
      query,
      null,
      shown > slackPeoplePageSize ? Math.min(shown, slackPeopleReloadMaxSize) : undefined,
    ),
    {
      ...state,
      lastPeopleLoad: number,
      people: {
        query,
        status: same ? people.status : "loading",
        rows: same ? people.rows : [],
        nextCursor: same ? people.nextCursor : null,
        matchedUserIds: people?.matchedUserIds ?? [],
        load: { number, more: false },
        reloadWanted: false,
        refused: same ? people.refused : false,
        matching: people?.matching ?? [],
        matchFailures: people?.matchFailures ?? [],
      },
    },
  ];
};

/**
 * Records the answer of People load `number`, if it is still the latest:
 * a first page replaces the rows, the next page adds its own. A failure
 * keeps the rows and says `unreachable`, or `refused` for the person's
 * role. Answers whether a reload waited for this page and should run now.
 */
export const finishPeopleLoad = (
  state: SlackState,
  number: number,
  answer:
    | { readonly kind: "page"; readonly page: SlackPeoplePage }
    | { readonly kind: "failed"; readonly refused: boolean },
): readonly [boolean, SlackState] => {
  const { people } = state;
  if (people === undefined || people.load?.number !== number) {
    return [false, state];
  }
  const reloadNow = people.load.more && people.reloadWanted;
  if (answer.kind === "failed") {
    return [
      reloadNow,
      {
        ...state,
        people: {
          ...people,
          status: "unreachable",
          refused: answer.refused,
          load: undefined,
          reloadWanted: false,
        },
      },
    ];
  }
  const { page } = answer;
  const known = new Set(people.load.more ? people.rows.map((row) => row.id) : []);
  return [
    reloadNow,
    {
      ...state,
      people: {
        ...people,
        status: "loaded",
        refused: false,
        rows: people.load.more
          ? [...people.rows, ...page.people.filter((row) => !known.has(row.id))]
          : page.people,
        nextCursor: page.nextCursor,
        matchedUserIds: page.matchedUserIds,
        load: undefined,
        reloadWanted: false,
      },
    },
  ];
};

/**
 * Marks `personId`'s match as being saved (its earlier failure goes), or
 * saved (`saving` false), on the target `workspaceId` through `accountId`.
 */
export const withMatching = (
  state: SlackState,
  accountId: string,
  workspaceId: string,
  personId: string,
  saving: boolean,
): SlackState => {
  const { people } = state;
  if (people === undefined || !isOnScreen(state, accountId, workspaceId)) {
    return state;
  }
  const others = people.matching.filter((id) => id !== personId);
  return {
    ...state,
    people: {
      ...people,
      matching: saving ? [...others, personId] : others,
      matchFailures: saving
        ? people.matchFailures.filter((failure) => failure.personId !== personId)
        : people.matchFailures,
    },
  };
};

/** A match failed: its row says why, with Try again. */
export const withMatchFailed = (
  state: SlackState,
  accountId: string,
  workspaceId: string,
  failure: MatchFailure,
): SlackState => {
  const { people } = state;
  if (people === undefined || !isOnScreen(state, accountId, workspaceId)) {
    return state;
  }
  return {
    ...state,
    people: {
      ...people,
      matchFailures: [
        ...people.matchFailures.filter((each) => each.personId !== failure.personId),
        failure,
      ],
    },
  };
};

/**
 * Puts a match's answer in place, if the target is still `workspaceId`
 * through `accountId` (as `withConnection` asks): the person's row, and
 * who is matched as the server answered (a member the choice took the
 * person from may be matched to someone else at once, which no patch of
 * the list here could know). An answer without it (a server before it)
 * keeps the list, and the caller loads the people again.
 */
export const withPersonMatched = (
  state: SlackState,
  accountId: string,
  workspaceId: string,
  answer: {
    readonly person: SlackPerson;
    readonly matchedUserIds?: ReadonlyArray<string> | undefined;
  },
): SlackState => {
  const { people } = state;
  if (people === undefined || !isOnScreen(state, accountId, workspaceId)) {
    return state;
  }
  const { person } = answer;
  return {
    ...state,
    people: {
      ...people,
      rows: people.rows.map((row) => (row.id === person.id ? person : row)),
      matchedUserIds: answer.matchedUserIds ?? people.matchedUserIds,
    },
  };
};

/** The window's view of the People tab, or `null` while it holds none. */
export const peopleForView = (people: PeopleState | undefined): SlackPeopleView | null =>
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
        refused: people.refused,
        matchFailures: people.matchFailures,
      };
