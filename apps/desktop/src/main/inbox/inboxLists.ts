import type {
  InboxCursor,
  InboxFilter,
  InboxItem,
  InboxPage,
  LiveMentionNotice,
  LiveNotice,
} from "@zeke/shared";
import { inboxMaxLimit, inboxPageSize } from "@zeke/shared/inboxFilters";
import { Predicate } from "effect";
import * as PagedList from "../workspaceLists/pagedList.ts";

/**
 * The selected workspace's Inbox, as pure functions over one value:
 * `Inbox` holds it, runs the loads and the marks, and calls these with
 * what they answer. Loading, paging and starting over are a paged list's
 * (`pagedList.ts`); a filter pill or the Unreads switch is its query, and
 * starts it over, keeping the unread count for the rail's badge.
 *
 * Marking read shows at once: the item (or every item, for "Mark all
 * read") reads as read and the count drops before the server answers. A
 * page that arrives while a mark is out shows it read too, so a reload
 * never flickers it back; a mark that fails puts back what it changed.
 * With Unreads on, an item read stays listed until the list is read
 * again, so the item being read does not jump away.
 */

/** What the list asks the server for: the filter pill, and the Unreads switch. */
export interface InboxQuery {
  readonly filter: InboxFilter;
  readonly unreadsOnly: boolean;
}

export interface InboxState extends PagedList.PagedList<InboxItem, InboxCursor, InboxQuery> {
  /** How many items of the whole Inbox are unread, whatever the query. */
  readonly unreadCount: number;
  /**
   * The keys of the items whose mark read is out, each with whether the
   * mark took one off the count (the item was shown unread).
   */
  readonly pendingReads: ReadonlyMap<string, boolean>;
  /** While "Mark all read" is out: what it changed, to put back if it fails. */
  readonly markAll: MarkAllUndo | null;
}

/** What "Mark all read" changed: the items it read, and the count before it. */
export interface MarkAllUndo {
  readonly itemKeys: ReadonlySet<string>;
  readonly unreadCount: number;
}

/** A load to run: the first page (as many as shown), or the page after `before`. */
export type StartedInboxLoad = PagedList.LoadOf<InboxState>;

export const inboxPageSizes: PagedList.PageSizes = {
  pageSize: inboxPageSize,
  maxLimit: inboxMaxLimit,
};

/** The workspace `accountId` / `workspaceId`, nothing loaded yet. */
export const inboxFor = (accountId: string, workspaceId: string): InboxState => ({
  ...PagedList.pagedListFor<InboxItem, InboxCursor, InboxQuery>(accountId, workspaceId, {
    filter: "all",
    unreadsOnly: false,
  }),
  unreadCount: 0,
  pendingReads: new Map(),
  markAll: null,
});

/** Whether `state` is the workspace `accountId` / `workspaceId`. */
export const isInboxOf = PagedList.isListOf<InboxState>;

/** Whether a mark read of `item` is out, or "Mark all read" is. */
const isBeingRead = (state: InboxState, item: InboxItem) =>
  state.markAll !== null || state.pendingReads.has(item.itemKey);

/** `items` as the server answered them, with what a mark still out reads as read. */
const withPendingMarks = (state: InboxState, items: ReadonlyArray<InboxItem>) =>
  items.map((item) =>
    item.isUnread && isBeingRead(state, item) ? { ...item, isUnread: false } : item,
  );

/**
 * The count a page says, less what marks still out took off it (the
 * server may not have counted them yet; once each answers, its own count
 * stands).
 */
const countAfterMarks = (state: InboxState, pageCount: number) => {
  if (state.markAll !== null) {
    return 0;
  }
  const counted = [...state.pendingReads.values()].filter(Boolean).length;
  return Math.max(0, pageCount - counted);
};

/** A page as the paged list joins it, with what a mark still out reads as read. */
const listPageOf = (state: InboxState, page: InboxPage) => ({
  items: withPendingMarks(state, page.items),
  hasMore: page.hasMore,
  nextBefore: page.nextBefore,
});

/** Starts the first page's load (see `pagedList.ts`). */
export const startFirstPage = (state: InboxState, lastLoad: number) =>
  PagedList.startFirstPage(state, lastLoad, inboxPageSizes);

/** The first page `load` answered, with the unread count. Late answers change nothing. */
export const withFirstPage = (state: InboxState, load: number, page: InboxPage): InboxState => {
  const next = PagedList.withFirstPage(state, load, listPageOf(state, page));
  return next === state
    ? state
    : { ...next, unreadCount: countAfterMarks(state, page.unreadCount) };
};

export const withFirstPageFailed = PagedList.withFirstPageFailed<InboxState>;

/** "Show older activity" (see `pagedList.ts`). */
export const startMore = (state: InboxState, lastLoad: number) =>
  PagedList.startMore(state, lastLoad, inboxPageSizes);

/** The older page `load` answered, after those shown, with the unread count. */
export const withMorePage = (state: InboxState, load: number, page: InboxPage): InboxState => {
  const next = PagedList.withMorePage(state, load, listPageOf(state, page), (item) => item.itemKey);
  return next === state
    ? state
    : { ...next, unreadCount: countAfterMarks(state, page.unreadCount) };
};

export const withMoreFailed = PagedList.withMoreFailed<InboxState>;

/** A filter pill: the list starts over with that kind, once it changes. */
export const withFilter = (state: InboxState, filter: InboxFilter): InboxState =>
  state.query.filter === filter
    ? state
    : PagedList.restartedWith(state, { ...state.query, filter });

/** The Unreads switch: the list starts over with only unread items, or all, once it changes. */
export const withUnreadsOnly = (state: InboxState, unreadsOnly: boolean): InboxState =>
  state.query.unreadsOnly === unreadsOnly
    ? state
    : PagedList.restartedWith(state, { ...state.query, unreadsOnly });

/**
 * Marks the item of `itemKey` read at once, while the server is asked:
 * `marked` says whether there was an unread item to mark (the server is
 * asked all the same: the item may be unread on a page not shown).
 */
export const withItemMarked = (
  state: InboxState,
  itemKey: string,
): { readonly state: InboxState; readonly marked: boolean } => {
  let marked = false;
  const items = state.items.map((item) => {
    if (item.itemKey !== itemKey || !item.isUnread) {
      return item;
    }
    marked = true;
    return { ...item, isUnread: false };
  });
  const pendingReads = new Map(state.pendingReads).set(
    itemKey,
    marked || state.pendingReads.get(itemKey) === true,
  );
  return {
    state: {
      ...state,
      items: marked ? items : state.items,
      unreadCount: marked ? Math.max(0, state.unreadCount - 1) : state.unreadCount,
      pendingReads,
      error: null,
    },
    marked,
  };
};

const withoutPending = (state: InboxState, itemKey: string) => {
  const pendingReads = new Map(state.pendingReads);
  pendingReads.delete(itemKey);
  return pendingReads;
};

/**
 * The server took the mark of `itemKey`: its count stands, unless another
 * mark is still out (that one's own answer, or the next load, says).
 */
export const withItemReadAnswered = (
  state: InboxState,
  itemKey: string,
  unreadCount: number,
): InboxState => {
  const pendingReads = withoutPending(state, itemKey);
  const settled = pendingReads.size === 0 && state.markAll === null;
  return { ...state, pendingReads, unreadCount: settled ? unreadCount : state.unreadCount };
};

/**
 * The mark of `itemKey` failed: the item reads unread again (when the
 * mark had turned it read) and the count goes back up, with why.
 */
export const withItemReadFailed = (
  state: InboxState,
  itemKey: string,
  sentence: string,
): InboxState => {
  const wasMarked = state.pendingReads.get(itemKey) === true;
  const pendingReads = withoutPending(state, itemKey);
  if (!wasMarked || state.markAll !== null) {
    return { ...state, pendingReads, error: sentence };
  }
  let restored = false;
  const items = state.items.map((item) => {
    if (item.itemKey !== itemKey || item.isUnread) {
      return item;
    }
    restored = true;
    return { ...item, isUnread: true };
  });
  return {
    ...state,
    items,
    pendingReads,
    unreadCount: restored ? state.unreadCount + 1 : state.unreadCount,
    error: sentence,
  };
};

/**
 * "Mark all read": every item reads as read and the count is 0 at once.
 * `undefined` while one is out already, or nothing is unread.
 */
export const startMarkAll = (state: InboxState): InboxState | undefined => {
  if (state.markAll !== null || state.unreadCount === 0) {
    return undefined;
  }
  const itemKeys = new Set(state.items.filter((item) => item.isUnread).map((item) => item.itemKey));
  return {
    ...state,
    items: state.items.map((item) => (item.isUnread ? { ...item, isUnread: false } : item)),
    unreadCount: 0,
    markAll: { itemKeys, unreadCount: state.unreadCount },
    error: null,
  };
};

/** The server took "Mark all read": its count stands (0 unless something newer came). */
export const withMarkAllAnswered = (state: InboxState, unreadCount: number): InboxState =>
  state.markAll === null
    ? state
    : {
        ...state,
        markAll: null,
        unreadCount: state.pendingReads.size === 0 ? unreadCount : state.unreadCount,
      };

/** "Mark all read" failed: what it read reads unread again, the count comes back, with why. */
export const withMarkAllFailed = (state: InboxState, sentence: string): InboxState => {
  const undo = state.markAll;
  if (undo === null) {
    return state;
  }
  const items = state.items.map((item) =>
    undo.itemKeys.has(item.itemKey) && !state.pendingReads.has(item.itemKey)
      ? { ...item, isUnread: true }
      : item,
  );
  return {
    ...state,
    items,
    unreadCount: Math.max(state.unreadCount, undo.unreadCount),
    markAll: null,
    error: sentence,
  };
};

/** What the person did elsewhere, or a change of what they may read: always read again. */
const reloadingTags = [
  "InboxChanged",
  "ThreadFollow",
  "ChannelNotifyChanged",
  "ChannelUnread",
  "ChannelsChanged",
  "MembersChanged",
] as const;

/** Whether `mentions` may name `userId` (by name, `@channel` or `@here`). */
const mayMention = (mentions: LiveMentionNotice | undefined, userId: string) =>
  mentions !== undefined &&
  (mentions.userIds.includes(userId) || mentions.channel || mentions.here);

/** Whether an item shown is in `channelId`. */
const showsChannel = (state: InboxState, channelId: string) =>
  state.items.some((item) => item.channelId === channelId);

/**
 * Whether a live notice (or the catch-up after a connection opened) may
 * change the Inbox of `state`, whose person is its account, so it is read
 * again; anything else the room says is left alone, so a busy workspace
 * does not read the Inbox for nothing:
 *
 * - someone else's new message that may mention the person, or a reply
 *   (it may be in a thread they follow);
 * - a change that added or took away a mention, or may have changed a
 *   count, or touched a channel an item shown is in (an edit's words);
 * - someone's reaction to the person's message (only they hear it);
 * - what the person did on another computer: Inbox items marked read,
 *   a thread followed or unfollowed, a channel muted or unmuted, a channel
 *   marked unread; and a channel or thread read, while anything is unread;
 * - their channels or the workspace's members changing (what they may
 *   read).
 */
export const noticeChangesInbox = (state: InboxState, notice: LiveNotice | "caught-up") => {
  if (notice === "caught-up") {
    return true;
  }
  const own = state.accountId;
  if (Predicate.isTagged(notice, "ChannelMessage")) {
    // A history line names no author, and never counts.
    return (
      notice.authorUserId !== undefined &&
      notice.authorUserId !== own &&
      (mayMention(notice.mentions, own) || notice.inMainList === false)
    );
  }
  if (Predicate.isTagged(notice, "MessagesChanged")) {
    return (
      mayMention(notice.mentions, own) ||
      notice.mentionsRemoved === true ||
      notice.countsChanged === true ||
      showsChannel(state, notice.channelId)
    );
  }
  if (Predicate.isTagged(notice, "MessageReacted")) {
    return notice.reactorUserId !== own;
  }
  if (Predicate.isTagged(notice, "ChannelRead") || Predicate.isTagged(notice, "ThreadRead")) {
    return state.unreadCount > 0;
  }
  return reloadingTags.some((tag) => Predicate.isTagged(notice, tag));
};
