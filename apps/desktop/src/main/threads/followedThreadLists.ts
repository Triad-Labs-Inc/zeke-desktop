import type { FollowedThreadItem, FollowedThreadList, FollowedThreadsCursor } from "@zeke/shared";
import { followedThreadsMaxLimit, followedThreadsPageSize } from "@zeke/shared";
import { threadHasNewReplies } from "@zeke/shared/threadSummaries";
import * as PagedList from "../workspaceLists/pagedList.ts";

/**
 * The selected workspace's followed threads (the Threads view), as pure
 * functions over one value: `FollowedThreads` holds it, runs the loads
 * and calls these with what they answer. Loading, paging and starting
 * over are a paged list's (`pagedList.ts`); the Unreads switch is its
 * query, and starts it over.
 *
 * What the room says changes the list at once where it can: a thread
 * read moves its seen position and its "New"; an unfollow takes it out.
 * Whether any thread has news (`hasUnread`) is worked out again from the
 * threads held when they tell for sure, else the list is read again
 * ({@link Changed.reload}).
 */

/** What the list asks the server for: only threads with news, or all. */
export interface FollowedThreadsQuery {
  readonly unreadsOnly: boolean;
}

export interface FollowedThreadsState extends PagedList.PagedList<
  FollowedThreadItem,
  FollowedThreadsCursor,
  FollowedThreadsQuery
> {
  /** Whether any followed thread has news (the Threads switch's dot), whatever the query. */
  readonly hasUnread: boolean;
}

/** A load to run: the first page (as many as shown), or the page after `before`. */
export type StartedThreadsLoad = PagedList.LoadOf<FollowedThreadsState>;

/** What a change of the list asks of `FollowedThreads`: read the list again when it cannot tell. */
export interface Changed {
  readonly state: FollowedThreadsState;
  readonly reload: boolean;
}

export const threadsPageSizes: PagedList.PageSizes = {
  pageSize: followedThreadsPageSize,
  maxLimit: followedThreadsMaxLimit,
};

/** The workspace `accountId` / `workspaceId`, nothing loaded yet. */
export const threadsFor = (accountId: string, workspaceId: string): FollowedThreadsState => ({
  ...PagedList.pagedListFor<FollowedThreadItem, FollowedThreadsCursor, FollowedThreadsQuery>(
    accountId,
    workspaceId,
    { unreadsOnly: false },
  ),
  hasUnread: false,
});

/** Whether `state` is the workspace `accountId` / `workspaceId`. */
export const isThreadsOf = PagedList.isListOf<FollowedThreadsState>;

const threadKey = (item: FollowedThreadItem) => `${item.channelId} ${item.parentMessageId}`;

/** A page as the paged list joins it. */
const listPageOf = (page: FollowedThreadList) => ({
  items: page.threads,
  hasMore: page.hasMore,
  nextBefore: page.nextBefore,
});

/** Starts the first page's load (see `pagedList.ts`). */
export const startFirstPage = (state: FollowedThreadsState, lastLoad: number) =>
  PagedList.startFirstPage(state, lastLoad, threadsPageSizes);

/** The first page `load` answered, with whether any thread has news. */
export const withFirstPage = (
  state: FollowedThreadsState,
  load: number,
  page: FollowedThreadList,
): FollowedThreadsState => {
  const next = PagedList.withFirstPage(state, load, listPageOf(page));
  return next === state ? state : { ...next, hasUnread: page.hasUnread };
};

export const withFirstPageFailed = PagedList.withFirstPageFailed<FollowedThreadsState>;

/** "Show older threads" (see `pagedList.ts`). */
export const startMore = (state: FollowedThreadsState, lastLoad: number) =>
  PagedList.startMore(state, lastLoad, threadsPageSizes);

/** The older page `load` answered, after those shown, with whether any thread has news. */
export const withMorePage = (
  state: FollowedThreadsState,
  load: number,
  page: FollowedThreadList,
): FollowedThreadsState => {
  const next = PagedList.withMorePage(state, load, listPageOf(page), threadKey);
  return next === state ? state : { ...next, hasUnread: page.hasUnread };
};

export const withMoreFailed = PagedList.withMoreFailed<FollowedThreadsState>;

/** The Unreads switch: the list starts over with the filter, once it changes, keeping the dot. */
export const withUnreadsOnly = (
  state: FollowedThreadsState,
  unreadsOnly: boolean,
): FollowedThreadsState =>
  state.query.unreadsOnly === unreadsOnly ? state : PagedList.restartedWith(state, { unreadsOnly });

/** Whether `item` is the thread of `parentMessageId` in `channelId`. */
const isThread = (item: FollowedThreadItem, channelId: string, parentMessageId: string) =>
  item.channelId === channelId && item.parentMessageId === parentMessageId;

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

/**
 * Restores a thread item removed by an optimistic unfollow when the server
 * refuses, preserving `lastReplyAt` descending order and `hasUnread`.
 */
export const withThreadFollowRestored = (
  state: FollowedThreadsState,
  item: FollowedThreadItem,
  previousHasUnread: boolean,
): FollowedThreadsState => {
  if (state.items.some((existing) => isThread(existing, item.channelId, item.parentMessageId))) {
    return state;
  }
  const items = [...state.items, item].toSorted(
    (left, right) => right.lastReplyAt.epochMilliseconds - left.lastReplyAt.epochMilliseconds,
  );
  return {
    ...state,
    items,
    hasUnread: previousHasUnread || state.hasUnread || item.hasNew,
  };
};
