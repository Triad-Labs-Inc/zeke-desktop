/**
 * A list of the selected workspace read a page at a time, newest first, as
 * pure functions over one value: the followed threads (Home's Threads
 * view) and the Inbox each extend it with what is theirs, and their
 * service holds it, runs the loads and calls these with what they answer.
 * Every function keeps the fields it does not know, so a list's own
 * (the Inbox's unread count, the threads' dot) ride along unchanged.
 *
 * - One workspace at a time, the selected one: another selected starts
 *   over ({@link pagedListFor}). Another `query` (a filter, the Unreads
 *   switch) starts the list over too ({@link restartedWith}).
 * - Loads are numbered from one counter across workspaces: only the
 *   answer of the latest first-page load counts, and of the latest
 *   "Show older …", so a late answer (another query, another workspace)
 *   changes nothing.
 * - A load while a list is shown (a live notice, the connection back)
 *   keeps showing it until the answer replaces it whole, never empty in
 *   between; it asks for as many items as are shown (up to the most a
 *   page may hold), so older pages loaded stay.
 */

/** Where loading the list stands: not asked yet, the first page out, a page shown, or failed. */
export type PagedListStatus = "idle" | "loading" | "loaded" | "error";

export interface PagedList<Item, Cursor, Query> {
  readonly accountId: string;
  readonly workspaceId: string;
  /** What the list asks the server for (a filter, the Unreads switch). */
  readonly query: Query;
  readonly items: ReadonlyArray<Item>;
  readonly hasMore: boolean;
  readonly nextBefore: Cursor | null;
  readonly status: PagedListStatus;
  readonly loadingMore: boolean;
  readonly error: string | null;
  /** The number of the latest first-page load, `0` before any or after it was dropped. */
  readonly load: number;
  /** Whether a first-page load (`load`) is currently in flight. */
  readonly loadingFirst: boolean;
  /** The number of the "Show older …" load out, if any. */
  readonly moreLoad: number | undefined;
}

/** A load to run: the first page (as many as shown), or the page after `before`. */
export interface StartedLoad<Cursor, Query> {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly load: number;
  readonly query: Query;
  readonly limit: number;
  readonly before: Cursor | undefined;
}

/** A page the server answered, as the list joins it. */
export interface ListPage<Item, Cursor> {
  readonly items: ReadonlyArray<Item>;
  readonly hasMore: boolean;
  readonly nextBefore: Cursor | null;
}

/** How many items a page holds, and the most a first page may ask for. */
export interface PageSizes {
  readonly pageSize: number;
  readonly maxLimit: number;
}

/** Any list, whatever its items, cursor and query: the functions below keep its own type. */
export type AnyPagedList = PagedList<unknown, unknown, unknown>;
type ItemOf<S extends AnyPagedList> = S["items"][number];
type CursorOf<S extends AnyPagedList> = NonNullable<S["nextBefore"]>;
type QueryOf<S extends AnyPagedList> = S["query"];

/** A load of the list `S`. */
export type LoadOf<S extends AnyPagedList> = StartedLoad<CursorOf<S>, QueryOf<S>>;

/** The workspace `accountId` / `workspaceId` with `query`, nothing loaded yet. */
export const pagedListFor = <Item, Cursor, Query>(
  accountId: string,
  workspaceId: string,
  query: Query,
): PagedList<Item, Cursor, Query> => ({
  accountId,
  workspaceId,
  query,
  items: [],
  hasMore: false,
  nextBefore: null,
  status: "idle",
  loadingMore: false,
  error: null,
  load: 0,
  loadingFirst: false,
  moreLoad: undefined,
});

/** Whether `state` is the workspace `accountId` / `workspaceId`. */
export const isListOf = <S extends { readonly accountId: string; readonly workspaceId: string }>(
  state: S | undefined,
  accountId: string,
  workspaceId: string,
): state is S =>
  state !== undefined && state.accountId === accountId && state.workspaceId === workspaceId;

/**
 * The list starts over with `query`: nothing shown, and no load is the
 * latest any more, so an answer to one started under the old query is
 * never shown. The list's own fields stay.
 */
export const restartedWith = <S extends AnyPagedList>(state: S, query: QueryOf<S>): S => ({
  ...state,
  ...pagedListFor(state.accountId, state.workspaceId, query),
});

/**
 * Starts the first page's load, numbered after `lastLoad`: `loading` with
 * nothing shown, else what is shown stays while it runs.
 */
export const startFirstPage = <S extends AnyPagedList>(
  state: S,
  lastLoad: number,
  sizes: PageSizes,
): readonly [LoadOf<S>, S] => {
  const load = lastLoad + 1;
  const limit = Math.min(sizes.maxLimit, Math.max(sizes.pageSize, state.items.length));
  const shown = state.status === "loaded";
  return [
    {
      accountId: state.accountId,
      workspaceId: state.workspaceId,
      load,
      query: state.query,
      limit,
      before: undefined,
    },
    {
      ...state,
      load,
      loadingFirst: true,
      status: shown ? "loaded" : "loading",
      error: shown ? state.error : null,
      // A page after the one replaced would not join the new list.
      moreLoad: undefined,
      loadingMore: false,
    },
  ];
};

/**
 * The first page `load` answered: the list replaced whole. A late answer
 * changes nothing and answers `state` itself.
 */
export const withFirstPage = <S extends AnyPagedList>(
  state: S,
  load: number,
  page: ListPage<ItemOf<S>, CursorOf<S>>,
): S =>
  load !== state.load
    ? state
    : {
        ...state,
        items: page.items,
        hasMore: page.hasMore,
        nextBefore: page.nextBefore,
        status: "loaded",
        loadingFirst: false,
        moreLoad: undefined,
        loadingMore: false,
        error: null,
      };

/**
 * The first page `load` could not be read: `error` with nothing shown;
 * a list shown stays as it was, saying nothing (the next notice or Try
 * again reads it again).
 */
export const withFirstPageFailed = <S extends AnyPagedList>(
  state: S,
  load: number,
  sentence: string,
): S =>
  load !== state.load
    ? state
    : state.status === "loaded"
      ? { ...state, loadingFirst: false }
      : { ...state, status: "error", loadingFirst: false, error: sentence };

/** "Show older …": the page after the last shown, when there is one and no load is out. */
export const startMore = <S extends AnyPagedList>(
  state: S,
  lastLoad: number,
  sizes: PageSizes,
): readonly [LoadOf<S> | undefined, S] => {
  if (
    state.status !== "loaded" ||
    state.loadingFirst ||
    !state.hasMore ||
    state.nextBefore === null ||
    state.moreLoad !== undefined
  ) {
    return [undefined, state];
  }
  const load = lastLoad + 1;
  return [
    {
      accountId: state.accountId,
      workspaceId: state.workspaceId,
      load,
      query: state.query,
      limit: sizes.pageSize,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- `S`'s own cursor, not null (checked above); TypeScript reads a generic field as its bound
      before: state.nextBefore as CursorOf<S>,
    },
    { ...state, moreLoad: load, loadingMore: true, error: null },
  ];
};

/**
 * The older page `load` answered, after those shown; one shown already
 * (by `keyOf`) is not shown twice. A late answer answers `state` itself.
 */
export const withMorePage = <S extends AnyPagedList>(
  state: S,
  load: number,
  page: ListPage<ItemOf<S>, CursorOf<S>>,
  keyOf: (item: ItemOf<S>) => string,
): S => {
  if (load !== state.moreLoad) {
    return state;
  }
  const shown = new Set((state.items as ReadonlyArray<ItemOf<S>>).map(keyOf));
  const older = page.items.filter((item) => !shown.has(keyOf(item)));
  return {
    ...state,
    items: [...state.items, ...older],
    hasMore: page.hasMore,
    nextBefore: page.nextBefore,
    moreLoad: undefined,
    loadingMore: false,
  };
};

/** The older page `load` could not be read: the button comes back, with why. */
export const withMoreFailed = <S extends AnyPagedList>(
  state: S,
  load: number,
  sentence: string,
): S =>
  load !== state.moreLoad
    ? state
    : { ...state, moreLoad: undefined, loadingMore: false, error: sentence };
