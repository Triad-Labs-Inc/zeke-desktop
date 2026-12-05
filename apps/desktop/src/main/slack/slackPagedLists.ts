import type { SlackStatus } from "@zeke/shared";
import { isOnScreen, type SlackState } from "./slackLists.ts";

/**
 * A paged tab of Settings › Slack (Members and Apps, Channels) as the main process
 * holds it: the pages loaded for one search, the rows whose action is
 * being saved and those whose action failed. Plain values and pure
 * functions over `SlackState` (`slackLists.ts`), told which tab by a
 * {@link TabKind}; `slackPagedActions.ts` runs them. Each tab's own file
 * (`slackPeopleLists.ts`, `slackChannelsLists.ts`) says what its rows and
 * actions are.
 *
 * Rules:
 *
 * - A tab's rows are held only while the window shows it (`shown`, which
 *   the window reports): hidden, they are dropped, and nothing reloads
 *   them. Another workspace starts without them.
 * - The window asks for the first page when it holds none, but that ask
 *   can start nothing (the workspace not on screen yet, its account not
 *   confirmed yet), and the window has no reason to ask again. So the ask
 *   is kept (`wanted`) until the tab hides, and while it names the target,
 *   which has a token and holds no rows for the tab (no page, no load
 *   out, no failure), its search starts ({@link startWantedTabLoad}, after
 *   every change of the target). A failure is held as `unreachable`, with
 *   Try again, so it never starts again by itself.
 * - One search at a time, page after page; a new search starts again from
 *   the first page, and only the latest load counts. A search is its text
 *   and its `filter` (what the tab reads besides the text, typed by its
 *   kind and compared with the kind's `sameFilter`: the people tab's tab
 *   and filter, `null` for Channels); either
 *   changed is a new search.
 * - A reload of the search shown (after an action, `SlackChanged`, a live
 *   open or a passed check) keeps what is shown until its answer and asks
 *   for as many rows as are shown, so the pages loaded with Show more
 *   stay. It never cancels a Show more that is out: it waits for that page
 *   (`reloadWanted`), then runs.
 * - An action on a row marks it as being saved (`saving`) until its
 *   answer is in place; one that fails stays under its row
 *   (`failures`), until that row's next action.
 * - An action whose answer did not bring the row as it is now (no row in
 *   it, a refusal, an unreachable server) leaves the row `outdated`: it
 *   may show its old state, so its action is not offered until a page
 *   that started after brings the row (or shows it is gone). A reload
 *   that fails keeps it so, and the tab's Try again (a reload) ends it.
 */

/** One tab's pages for one search, with its rows' actions. */
export interface PagedList<Row, Failure, Extra, Filter> {
  readonly query: string;
  /** What the search names besides its text, as the tab's kind reads it. */
  readonly filter: Filter;
  readonly status: SlackStatus;
  readonly rows: ReadonlyArray<Row>;
  readonly nextCursor: string | null;
  /** The load out, if any: its number, and whether it adds the next page. */
  readonly load: { readonly number: number; readonly more: boolean } | undefined;
  /** A reload asked for while a Show more was out: it runs once that page is in. */
  readonly reloadWanted: boolean;
  /** The last load was refused for the person's role. */
  readonly refused: boolean;
  /** The rows (by `id`) whose action is being saved. */
  readonly saving: ReadonlyArray<string>;
  /**
   * The rows (by `id`) whose action ended without bringing the row as it
   * is now, each with the last load started then: only a later load's page
   * ends it.
   */
  readonly outdated: ReadonlyArray<{ readonly id: string; readonly after: number }>;
  /** The actions that failed, one per row. */
  readonly failures: ReadonlyArray<Failure>;
  /** What the tab's pages say besides their rows (the People tab: who is matched). */
  readonly extra: Extra;
}

/** The tab the window shows, and the search in its box, as it last asked. */
export interface TabWish<Filter> {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly query: string;
  readonly filter: Filter;
}

/** A paged tab: whether the window shows it, its ask, its pages, and its loads' numbers. */
export interface PagedTab<Row, Failure, Extra, Filter> {
  readonly shown: boolean;
  /**
   * The tab the window shows and the search in its box, as it last asked,
   * whether or not that workspace was on screen with a session then.
   */
  readonly wanted: TabWish<Filter> | undefined;
  readonly list: PagedList<Row, Failure, Extra, Filter> | undefined;
  readonly lastLoad: number;
}

/** How one tab sits in `SlackState`, and how its pages read. */
export interface TabKind<Row extends { readonly id: string }, Failure, Extra, Page, Filter> {
  readonly get: (state: SlackState) => PagedTab<Row, Failure, Extra, Filter>;
  readonly set: (state: SlackState, tab: PagedTab<Row, Failure, Extra, Filter>) => SlackState;
  /** Whether two searches' filters are the same: a new filter is a new search. */
  readonly sameFilter: (one: Filter, other: Filter) => boolean;
  /** The most rows a page holds. */
  readonly pageSize: number;
  /** The most rows a reload asks for. */
  readonly reloadMaxSize: number;
  readonly emptyExtra: Extra;
  /**
   * A page's rows and what else it says. `previous` is what the list held
   * besides its rows, for a next page (Show more) only.
   */
  readonly readPage: (
    page: Page,
    previous: Extra | undefined,
  ) => {
    readonly rows: ReadonlyArray<Row>;
    readonly nextCursor: string | null;
    readonly extra: Extra;
  };
  /** The row a failure is under. */
  readonly failureRowId: (failure: Failure) => string;
}

/** A load of a tab to run. */
export interface StartedTabLoad<Filter> {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly token: string;
  readonly number: number;
  readonly query: string;
  readonly filter: Filter;
  readonly cursor: string | null;
  /** More than a page: a reload of the rows shown. */
  readonly limit: number | undefined;
}

export type TabRequest<Filter> =
  | { readonly kind: "search"; readonly query: string; readonly filter: Filter }
  | { readonly kind: "reload" }
  | { readonly kind: "more" };

const withList = <Row extends { readonly id: string }, Failure, Extra, Page, Filter>(
  kind: TabKind<Row, Failure, Extra, Page, Filter>,
  state: SlackState,
  list: PagedList<Row, Failure, Extra, Filter> | undefined,
) => kind.set(state, { ...kind.get(state), list });

/**
 * The window shows the tab of the target (`shown`), or no longer does:
 * then its rows are dropped, a load out is forgotten, and so is its ask
 * (`wanted`), on screen or not.
 */
export const withTabShown = <Row extends { readonly id: string }, Failure, Extra, Page, Filter>(
  kind: TabKind<Row, Failure, Extra, Page, Filter>,
  state: SlackState,
  accountId: string,
  workspaceId: string,
  shown: boolean,
): SlackState => {
  const tab = kind.get(state);
  const wish = tab.wanted;
  const forgotten =
    !shown && wish?.accountId === accountId && wish.workspaceId === workspaceId
      ? kind.set(state, { ...tab, wanted: undefined })
      : state;
  if (!isOnScreen(forgotten, accountId, workspaceId)) {
    return forgotten;
  }
  const current = kind.get(forgotten);
  return kind.set(
    forgotten,
    shown ? { ...current, shown: true } : { ...current, shown: false, list: undefined },
  );
};

/** The window asks for the first page of `query` in the tab of `workspaceId` through `accountId`. */
export const withTabWanted = <Row extends { readonly id: string }, Failure, Extra, Page, Filter>(
  kind: TabKind<Row, Failure, Extra, Page, Filter>,
  state: SlackState,
  accountId: string,
  workspaceId: string,
  query: string,
  filter: Filter,
): SlackState =>
  kind.set(state, { ...kind.get(state), wanted: { accountId, workspaceId, query, filter } });

/**
 * Starts the search the window asked for (`wanted`), if it names the
 * target, which has a token, and nothing is held for the tab (no page, no
 * load out, no failure): see the rules at the top.
 */
export const startWantedTabLoad = <
  Row extends { readonly id: string },
  Failure,
  Extra,
  Page,
  Filter,
>(
  kind: TabKind<Row, Failure, Extra, Page, Filter>,
  state: SlackState,
): readonly [StartedTabLoad<Filter> | undefined, SlackState] => {
  const tab = kind.get(state);
  const wish = tab.wanted;
  if (
    wish === undefined ||
    tab.list !== undefined ||
    state.target?.token === undefined ||
    !isOnScreen(state, wish.accountId, wish.workspaceId)
  ) {
    return [undefined, state];
  }
  return startTabLoad(kind, kind.set(state, { ...tab, shown: true }), {
    kind: "search",
    query: wish.query,
    filter: wish.filter,
  });
};

/**
 * Starts a load of the tab, if the target has a token and the window
 * shows the tab:
 *
 * - `search`: the first page of `query`. A new search shows nothing until
 *   its answer; the same one again keeps what is shown, as a reload does.
 * - `reload`: the search shown again, asking for as many rows as are shown
 *   (at most the kind's `reloadMaxSize`), so the pages loaded with Show
 *   more stay. While a Show more is out it waits for it (`reloadWanted`).
 *   Nothing when no search is shown.
 * - `more`: the next page of the search shown, if there is one and no
 *   load is out.
 */
export const startTabLoad = <Row extends { readonly id: string }, Failure, Extra, Page, Filter>(
  kind: TabKind<Row, Failure, Extra, Page, Filter>,
  state: SlackState,
  request: TabRequest<Filter>,
): readonly [StartedTabLoad<Filter> | undefined, SlackState] => {
  const { target } = state;
  const tab = kind.get(state);
  const { list } = tab;
  if (target === undefined || target.token === undefined || !tab.shown) {
    if (request.kind === "reload" && list?.reloadWanted === true) {
      return [undefined, withList(kind, state, { ...list, reloadWanted: false })];
    }
    return [undefined, state];
  }
  const token = target.token;
  const number = tab.lastLoad + 1;
  const started = (query: string, filter: Filter, cursor: string | null, limit?: number) => ({
    accountId: target.accountId,
    workspaceId: target.workspaceId,
    token,
    number,
    query,
    filter,
    cursor,
    limit,
  });
  if (request.kind === "more") {
    if (list === undefined || list.nextCursor === null || list.load !== undefined) {
      return [undefined, state];
    }
    return [
      started(list.query, list.filter, list.nextCursor),
      kind.set(state, {
        ...tab,
        lastLoad: number,
        list: { ...list, load: { number, more: true } },
      }),
    ];
  }
  // A search names its own; a reload the one shown.
  const asked = request.kind === "search" ? request : list === undefined ? undefined : list;
  if (asked === undefined) {
    return [undefined, state];
  }
  const { query, filter } = asked;
  const same = list !== undefined && list.query === query && kind.sameFilter(list.filter, filter);
  if (same && list.load?.more === true) {
    return [undefined, withList(kind, state, { ...list, reloadWanted: true })];
  }
  const shown = same ? list.rows.length : 0;
  return [
    started(
      query,
      filter,
      null,
      shown > kind.pageSize ? Math.min(shown, kind.reloadMaxSize) : undefined,
    ),
    kind.set(state, {
      ...tab,
      lastLoad: number,
      list: {
        query,
        filter,
        status: same ? list.status : "loading",
        rows: same ? list.rows : [],
        nextCursor: same ? list.nextCursor : null,
        load: { number, more: false },
        reloadWanted: false,
        refused: same ? list.refused : false,
        saving: list?.saving ?? [],
        outdated: list?.outdated ?? [],
        failures: list?.failures ?? [],
        extra: list?.extra ?? kind.emptyExtra,
      },
    }),
  ];
};

/**
 * Records the answer of load `number`, if it is still the latest: a first
 * page replaces the rows, the next page adds its own. A failure keeps the
 * rows and says `unreachable`, or `refused` for the person's role.
 * Answers whether a reload waited for this page and should run now.
 */
export const finishTabLoad = <Row extends { readonly id: string }, Failure, Extra, Page, Filter>(
  kind: TabKind<Row, Failure, Extra, Page, Filter>,
  state: SlackState,
  number: number,
  answer:
    | { readonly kind: "page"; readonly page: Page }
    | { readonly kind: "failed"; readonly refused: boolean },
): readonly [boolean, SlackState] => {
  const { list } = kind.get(state);
  if (list === undefined || list.load?.number !== number) {
    return [false, state];
  }
  const reloadNow = list.load.more && list.reloadWanted;
  if (answer.kind === "failed") {
    return [
      reloadNow,
      withList(kind, state, {
        ...list,
        status: "unreachable",
        refused: answer.refused,
        load: undefined,
        reloadWanted: reloadNow,
      }),
    ];
  }
  const page = kind.readPage(answer.page, list.load.more ? list.extra : undefined);
  const known = new Set(list.load.more ? list.rows.map((row) => row.id) : []);
  const inPage = new Set(page.rows.map((row) => row.id));
  const more = list.load.more;
  return [
    reloadNow,
    withList(kind, state, {
      ...list,
      // A first page started after says every row as it is now (those left
      // out are gone); a next page only its own rows.
      outdated: list.outdated.filter(
        (entry) => entry.after >= number || (more && !inPage.has(entry.id)),
      ),
      status: "loaded",
      refused: false,
      rows: list.load.more
        ? [...list.rows, ...page.rows.filter((row) => !known.has(row.id))]
        : page.rows,
      nextCursor: page.nextCursor,
      extra: page.extra,
      load: undefined,
      reloadWanted: reloadNow,
    }),
  ];
};

/**
 * Changes the tab's list on the target `workspaceId` through `accountId`,
 * if it holds one; nothing otherwise.
 */
export const withTabList = <Row extends { readonly id: string }, Failure, Extra, Page, Filter>(
  kind: TabKind<Row, Failure, Extra, Page, Filter>,
  state: SlackState,
  accountId: string,
  workspaceId: string,
  change: (list: PagedList<Row, Failure, Extra, Filter>) => PagedList<Row, Failure, Extra, Filter>,
): SlackState => {
  const { list } = kind.get(state);
  if (list === undefined || !isOnScreen(state, accountId, workspaceId)) {
    return state;
  }
  return withList(kind, state, change(list));
};

/**
 * Marks row `rowId`'s action as being saved (its earlier failure goes), or
 * saved (`saving` false), on the target `workspaceId` through `accountId`.
 */
export const withRowSaving = <Row extends { readonly id: string }, Failure, Extra, Page, Filter>(
  kind: TabKind<Row, Failure, Extra, Page, Filter>,
  state: SlackState,
  accountId: string,
  workspaceId: string,
  rowId: string,
  saving: boolean,
): SlackState =>
  withTabList(kind, state, accountId, workspaceId, (list) => {
    const others = list.saving.filter((id) => id !== rowId);
    return {
      ...list,
      saving: saving ? [...others, rowId] : others,
      outdated: saving ? list.outdated.filter((entry) => entry.id !== rowId) : list.outdated,
      failures: saving
        ? list.failures.filter((failure) => kind.failureRowId(failure) !== rowId)
        : list.failures,
    };
  });

/**
 * Row `rowId`'s action ended without bringing the row as it is now: it is
 * no longer being saved, and it is `outdated` until a load started after
 * this brings it (the rules at the top).
 */
export const withRowOutdated = <Row extends { readonly id: string }, Failure, Extra, Page, Filter>(
  kind: TabKind<Row, Failure, Extra, Page, Filter>,
  state: SlackState,
  accountId: string,
  workspaceId: string,
  rowId: string,
): SlackState => {
  const after = kind.get(state).lastLoad;
  return withTabList(kind, state, accountId, workspaceId, (list) => ({
    ...list,
    saving: list.saving.filter((id) => id !== rowId),
    outdated: [...list.outdated.filter((entry) => entry.id !== rowId), { id: rowId, after }],
  }));
};

/** A row's action failed: its row says why. */
export const withRowFailed = <Row extends { readonly id: string }, Failure, Extra, Page, Filter>(
  kind: TabKind<Row, Failure, Extra, Page, Filter>,
  state: SlackState,
  accountId: string,
  workspaceId: string,
  failure: Failure,
): SlackState =>
  withTabList(kind, state, accountId, workspaceId, (list) => ({
    ...list,
    failures: [
      ...list.failures.filter((each) => kind.failureRowId(each) !== kind.failureRowId(failure)),
      failure,
    ],
  }));

/**
 * Puts row `rowId` as the server answered it in place (`null`: the tab no
 * longer lists it for the person, so it goes), on the target
 * `workspaceId` through `accountId`.
 */
export const withRowReplaced = <Row extends { readonly id: string }, Failure, Extra, Page, Filter>(
  kind: TabKind<Row, Failure, Extra, Page, Filter>,
  state: SlackState,
  accountId: string,
  workspaceId: string,
  rowId: string,
  row: Row | null,
): SlackState =>
  withTabList(kind, state, accountId, workspaceId, (list) => ({
    ...list,
    outdated: list.outdated.filter((entry) => entry.id !== rowId),
    rows:
      row === null
        ? list.rows.filter((each) => each.id !== rowId)
        : list.rows.map((each) => (each.id === rowId ? row : each)),
  }));

/** What every tab's view says of its list. */
export const listForView = <Row, Failure, Extra, Filter>(
  list: PagedList<Row, Failure, Extra, Filter>,
) => ({
  query: list.query,
  status: list.status,
  hasMore: list.nextCursor !== null,
  loadingMore: list.load?.more === true,
  refused: list.refused,
});
