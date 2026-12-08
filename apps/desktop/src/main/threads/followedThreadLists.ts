import type {
  FollowedThreadItem,
  FollowedThreadList,
  FollowedThreadsCursor,
  FollowedThreadsStatus,
} from "@zeke/shared";
import { followedThreadsMaxLimit, followedThreadsPageSize } from "@zeke/shared";
import { threadHasNewReplies } from "@zeke/shared/threadSummaries";

/**
 * The selected workspace's followed threads (the Threads view), as pure
 * functions over one value: `FollowedThreads` holds it, runs the loads
 * and calls these with what they answer.
 *
 * - One workspace at a time, the selected one: another selected starts
 *   over ({@link threadsFor}). The Unreads switch starts the list over
 *   too, with the new filter.
 * - Loads are numbered: only the answer of the latest first-page load
 *   counts, and of the latest "Show older threads", so a late answer
 *   (another filter, another workspace) changes nothing.
 * - A load while a list is shown (a live notice, the connection back)
 *   keeps showing it until the answer replaces it whole, never empty in
 *   between; it asks for as many threads as are shown (up to the most a
 *   page may hold), so older pages loaded stay.
 * - What the room says changes the list at once where it can: a thread
 *   read moves its seen position and its "New"; an unfollow takes it
 *   out. Whether any thread has news (`hasUnread`) is worked out again
 *   from the threads held when they tell for sure, else the list is read
 *   again ({@link Changed.reload}).
 */

export interface FollowedThreadsState {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly items: ReadonlyArray<FollowedThreadItem>;
  readonly hasMore: boolean;
  readonly nextBefore: FollowedThreadsCursor | null;
  readonly hasUnread: boolean;
  readonly unreadsOnly: boolean;
  readonly status: FollowedThreadsStatus;
  readonly loadingMore: boolean;
  readonly error: string | null;
  /** The number of the latest first-page load, `0` before any or after invalidation. */
  readonly load: number;
  /** Whether a first-page load (`load`) is currently in flight. */
  readonly loadingFirst: boolean;
  /** The number of the "Show older threads" load out, if any. */
  readonly moreLoad: number | undefined;
}

/** A load to run: the first page (as many as shown), or the page after `before`. */
export interface StartedThreadsLoad {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly load: number;
  readonly unreadsOnly: boolean;
  readonly limit: number;
  readonly before: FollowedThreadsCursor | undefined;
}

/** What a change of the list asks of `FollowedThreads`: read the list again when it cannot tell. */
export interface Changed {
  readonly state: FollowedThreadsState;
  readonly reload: boolean;
}

/** The workspace `accountId` / `workspaceId`, nothing loaded yet. */
export const threadsFor = (accountId: string, workspaceId: string): FollowedThreadsState => ({
  accountId,
  workspaceId,
  items: [],
  hasMore: false,
  nextBefore: null,
  hasUnread: false,
  unreadsOnly: false,
  status: "idle",
  loadingMore: false,
  error: null,
  load: 0,
  loadingFirst: false,
  moreLoad: undefined,
});

/** Whether `state` is the workspace `accountId` / `workspaceId`. */
export const isThreadsOf = (
  state: FollowedThreadsState | undefined,
  accountId: string,
  workspaceId: string,
): state is FollowedThreadsState =>
  state !== undefined && state.accountId === accountId && state.workspaceId === workspaceId;

/** Whether `item` is the thread of `parentMessageId` in `channelId`. */
const isThread = (item: FollowedThreadItem, channelId: string, parentMessageId: string) =>
  item.channelId === channelId && item.parentMessageId === parentMessageId;

/**
 * Starts the first page's load, numbered after `lastLoad` (one counter
 * across workspaces): `loading` with nothing shown, else what is shown
 * stays while it runs.
 */
export const startFirstPage = (
  state: FollowedThreadsState,
  lastLoad: number,
): readonly [StartedThreadsLoad, FollowedThreadsState] => {
  const load = lastLoad + 1;
  const limit = Math.min(
    followedThreadsMaxLimit,
    Math.max(followedThreadsPageSize, state.items.length),
  );
  const shown = state.status === "loaded";
  return [
    {
      accountId: state.accountId,
      workspaceId: state.workspaceId,
      load,
      unreadsOnly: state.unreadsOnly,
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

/** The first page `load` answered: the list replaced whole. Late answers change nothing. */
export const withFirstPage = (
  state: FollowedThreadsState,
  load: number,
  page: FollowedThreadList,
): FollowedThreadsState =>
  load !== state.load
    ? state
    : {
        ...state,
        items: page.threads,
        hasMore: page.hasMore,
        nextBefore: page.nextBefore,
        hasUnread: page.hasUnread,
        status: "loaded",
        loadingFirst: false,
        moreLoad: undefined,
        loadingMore: false,
        error: null,
      };

/**
 * The first page `load` could not be read: `error` with nothing shown;
 * a list shown stays as it was, saying nothing (the next notice or focus
 * reads it again).
 */
export const withFirstPageFailed = (
  state: FollowedThreadsState,
  load: number,
  sentence: string,
): FollowedThreadsState =>
  load !== state.load
    ? state
    : state.status === "loaded"
      ? { ...state, loadingFirst: false }
      : { ...state, status: "error", loadingFirst: false, error: sentence };

/** "Show older threads": the page after the last shown, when there is one and no load is out. */
export const startMore = (
  state: FollowedThreadsState,
  lastLoad: number,
): readonly [StartedThreadsLoad | undefined, FollowedThreadsState] => {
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
      unreadsOnly: state.unreadsOnly,
      limit: followedThreadsPageSize,
      before: state.nextBefore,
    },
    { ...state, moreLoad: load, loadingMore: true, error: null },
  ];
};

/** The older page `load` answered, after those shown; one shown already is not shown twice. */
export const withMorePage = (
  state: FollowedThreadsState,
  load: number,
  page: FollowedThreadList,
): FollowedThreadsState => {
  if (load !== state.moreLoad) {
    return state;
  }
  const shown = new Set(state.items.map((item) => `${item.channelId} ${item.parentMessageId}`));
  const older = page.threads.filter(
    (item) => !shown.has(`${item.channelId} ${item.parentMessageId}`),
  );
  return {
    ...state,
    items: [...state.items, ...older],
    hasMore: page.hasMore,
    nextBefore: page.nextBefore,
    hasUnread: page.hasUnread,
    moreLoad: undefined,
    loadingMore: false,
  };
};

/** The older page `load` could not be read: the button comes back, with why. */
export const withMoreFailed = (
  state: FollowedThreadsState,
  load: number,
  sentence: string,
): FollowedThreadsState =>
  load !== state.moreLoad
    ? state
    : { ...state, moreLoad: undefined, loadingMore: false, error: sentence };

/**
 * The Unreads switch: the list starts over with the filter, once it
 * changes. No load is the latest any more, so an answer to one started
 * under the other position of the switch is never shown.
 */
export const withUnreadsOnly = (
  state: FollowedThreadsState,
  unreadsOnly: boolean,
): FollowedThreadsState =>
  state.unreadsOnly === unreadsOnly
    ? state
    : {
        ...threadsFor(state.accountId, state.workspaceId),
        unreadsOnly,
        hasUnread: state.hasUnread,
      };

/**
 * Whether any followed thread has news, from `items` when they tell for
 * sure: one held has; or none does and every one there could be is held
 * (no older page). Otherwise `previous` stands and the list is read again.
 */
const unreadAfter = (
  items: ReadonlyArray<FollowedThreadItem>,
  hasMore: boolean,
  previous: boolean,
): { readonly hasUnread: boolean; readonly reload: boolean } => {
  if (items.some((item) => item.hasNew)) {
    return { hasUnread: true, reload: false };
  }
  return hasMore ? { hasUnread: previous, reload: previous } : { hasUnread: false, reload: false };
};

/**
 * Discards an in-flight first-page load that started before a local read
 * or follow change, so its stale response cannot undo that change, and
 * asks the caller to schedule a fresh reload.
 */
const dropStaleFirstLoad = (state: FollowedThreadsState): FollowedThreadsState =>
  state.loadingFirst ? { ...state, load: 0, loadingFirst: false } : state;

/**
 * The person saw the thread of `parentMessageId` in `channelId` up to
 * `lastSeenSequence`, maybe on another computer: its seen position moves
 * forward and its "New" follows. With Unreads on it stays listed until
 * the list is read again, so the thread being read does not jump away.
 */
export const withThreadRead = (
  state: FollowedThreadsState,
  channelId: string,
  parentMessageId: string,
  lastSeenSequence: number,
): Changed => {
  let changed = false;
  const items = state.items.map((item) => {
    if (!isThread(item, channelId, parentMessageId) || item.lastSeenSequence >= lastSeenSequence) {
      return item;
    }
    changed = true;
    const seen = { ...item, following: true, lastSeenSequence };
    return { ...seen, hasNew: threadHasNewReplies(seen, state.accountId) };
  });
  if (!changed) {
    return state.loadingFirst
      ? { state: dropStaleFirstLoad(state), reload: true }
      : { state, reload: false };
  }
  const unread = unreadAfter(items, state.hasMore, state.hasUnread);
  return {
    state: dropStaleFirstLoad({ ...state, items, hasUnread: unread.hasUnread }),
    reload: unread.reload || state.loadingFirst,
  };
};

/**
 * The person followed or unfollowed the thread of `parentMessageId` in
 * `channelId`, here or on another computer: an unfollow takes it out of
 * the list at once; a follow reads the list again, where it then shows
 * in its place.
 */
export const withThreadFollow = (
  state: FollowedThreadsState,
  channelId: string,
  parentMessageId: string,
  following: boolean,
): Changed => {
  if (following) {
    return { state: dropStaleFirstLoad(state), reload: true };
  }
  const items = state.items.filter((item) => !isThread(item, channelId, parentMessageId));
  if (items.length === state.items.length) {
    return state.loadingFirst
      ? { state: dropStaleFirstLoad(state), reload: true }
      : { state, reload: false };
  }
  const unread = unreadAfter(items, state.hasMore, state.hasUnread);
  return {
    state: dropStaleFirstLoad({ ...state, items, hasUnread: unread.hasUnread }),
    reload: unread.reload || state.loadingFirst,
  };
};
