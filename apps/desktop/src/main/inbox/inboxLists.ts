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
 *
 * Answers can come in any order, so a count the server answers stands
 * only when nothing newer has set it (`markEpoch`); an older one is
 * dropped and the list is read again for the server's own count.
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
  /**
   * One more for each mark started and each page whose count was taken:
   * a mark's answer carries the number it started with, and its count
   * stands only while that is still the latest.
   */
  readonly markEpoch: number;
}

/** A mark's answer applied, and whether its count was dropped as older than another. */
export interface MarkAnswered {
  readonly state: InboxState;
  /** The count may be off: the list should be read again for the server's own. */
  readonly staleCount: boolean;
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
  markEpoch: 0,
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
    : {
        ...next,
        unreadCount: countAfterMarks(state, page.unreadCount),
        markEpoch: state.markEpoch + 1,
      };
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
    : {
        ...next,
        unreadCount: countAfterMarks(state, page.unreadCount),
        markEpoch: state.markEpoch + 1,
      };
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
 * asked all the same: the item may be unread on a page not shown), and
 * `markId` numbers the mark for its answer.
 */
export const withItemMarked = (
  state: InboxState,
  itemKey: string,
): { readonly state: InboxState; readonly marked: boolean; readonly markId: number } => {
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
  const markId = state.markEpoch + 1;
  return {
    state: {
      ...state,
      items: marked ? items : state.items,
      unreadCount: marked ? Math.max(0, state.unreadCount - 1) : state.unreadCount,
      pendingReads,
      error: null,
      markEpoch: markId,
    },
    marked,
    markId,
  };
};

const withoutPending = (state: InboxState, itemKey: string) => {
  const pendingReads = new Map(state.pendingReads);
  pendingReads.delete(itemKey);
  return pendingReads;
};

/**
 * The count of the mark numbered `markId`, once it answered: it stands
 * when no other mark is out and nothing newer set the count since; when
 * something did, it is dropped, and `staleCount` asks for the list again.
 * While another mark is out, that one's answer decides.
 */
const countAnswered = (
  state: InboxState,
  settled: boolean,
  unreadCount: number,
  markId: number,
): { readonly unreadCount: number; readonly staleCount: boolean } => {
  const latest = markId === state.markEpoch;
  return {
    unreadCount: settled && latest ? unreadCount : state.unreadCount,
    staleCount: settled && !latest,
  };
};

/** The server took the mark of `itemKey`, numbered `markId` (see {@link countAnswered}). */
export const withItemReadAnswered = (
  state: InboxState,
  itemKey: string,
  unreadCount: number,
  markId: number,
): MarkAnswered => {
  const pendingReads = withoutPending(state, itemKey);
  const settled = pendingReads.size === 0 && state.markAll === null;
  const count = countAnswered(state, settled, unreadCount, markId);
  return {
    state: { ...state, pendingReads, unreadCount: count.unreadCount },
    staleCount: count.staleCount,
  };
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
 * "Mark all read": every item reads as read and the count is 0 at once,
 * with `markId` numbering it for its answer. `undefined` while one is out
 * already, or nothing is unread.
 */
export const startMarkAll = (
  state: InboxState,
): { readonly state: InboxState; readonly markId: number } | undefined => {
  if (state.markAll !== null || state.unreadCount === 0) {
    return undefined;
  }
  const itemKeys = new Set(state.items.filter((item) => item.isUnread).map((item) => item.itemKey));
  const markId = state.markEpoch + 1;
  return {
    state: {
      ...state,
      items: state.items.map((item) => (item.isUnread ? { ...item, isUnread: false } : item)),
      unreadCount: 0,
      markAll: { itemKeys, unreadCount: state.unreadCount },
      error: null,
      markEpoch: markId,
    },
    markId,
  };
};

/** The server took "Mark all read", numbered `markId` (see {@link countAnswered}). */
export const withMarkAllAnswered = (
  state: InboxState,
  unreadCount: number,
  markId: number,
): MarkAnswered => {
  if (state.markAll === null) {
    return { state, staleCount: false };
  }
  const count = countAnswered(state, state.pendingReads.size === 0, unreadCount, markId);
  return {
    state: { ...state, markAll: null, unreadCount: count.unreadCount },
    staleCount: count.staleCount,
  };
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

/** A saved message, by its own id or by the message's, whichever is at hand. */
export type SavedReminderRef = { readonly savedItemId: string } | { readonly messageId: string };

/**
 * The server took a change of the saved message `saved` that ends its
 * reminder, or says it is gone: its item goes at once, off the count if it
 * was unread. A load already out may still hold it, so its answer is
 * dropped; the caller reads the list again.
 */
export const withReminderSettled = (state: InboxState, saved: SavedReminderRef): InboxState => {
  const settled = state.items.find(
    (item) =>
      item["_tag"] === "InboxSavedReminder" &&
      ("savedItemId" in saved
        ? item.savedItemId === saved.savedItemId
        : item.messageId === saved.messageId),
  );
  return settled === undefined
    ? state
    : {
        ...state,
        items: state.items.filter((item) => item !== settled),
        unreadCount: Math.max(0, state.unreadCount - (settled.isUnread ? 1 : 0)),
        markEpoch: state.markEpoch + 1,
        load: 0,
        loadingFirst: false,
        moreLoad: undefined,
        loadingMore: false,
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
  // A reminder fired, or a message with one was completed, snoozed or removed.
  "SavedItemsChanged",
  // A doc deleted, unshared, or their role on it now `view`: its comment items go.
  "DocsChanged",
] as const;

/** Whether `mentions` may name `userId` (by name, `@channel` or `@here`). */
const mayMention = (mentions: LiveMentionNotice | undefined, userId: string) =>
  mentions !== undefined &&
  (mentions.userIds.includes(userId) || mentions.channel || mentions.here);

/** Whether a doc comment item shown is on `docId`. */
const showsDoc = (state: InboxState, docId: string) =>
  state.items.some((item) => item["_tag"] === "InboxDocComment" && item.docId === docId);

/** Whether an item shown is in `channelId`. */
const showsChannel = (state: InboxState, channelId: string) =>
  state.items.some(
    (item) =>
      item["_tag"] !== "InboxDocComment" &&
      item["_tag"] !== "InboxDocPublicLink" &&
      item.channelId === channelId,
  );

/**
 * Whether a live notice (or the catch-up after a connection opened) may
 * change the Inbox of `state`, whose person is its account, so it is read
 * again; anything else the room says is left alone, so a busy workspace
 * does not read the Inbox for nothing:
 *
 * - someone else's new message that may mention the person, or any reply
 *   (plain or sent with "Also send to", which carries `isReply: true`);
 * - a change that added or took away a mention, or may have changed a
 *   count, or touched a channel an item shown is in (an edit's words);
 * - someone's reaction to the person's message (only they hear it);
 * - what the person did on another computer: Inbox items marked read,
 *   a thread followed or unfollowed, a channel muted or unmuted, a channel
 *   marked unread, a saved message changed (or its reminder fired); and a
 *   channel or thread read, while anything is unread;
 * - their channels, docs, or the workspace's members changing (what they
 *   may read), or the comments of a doc an item shown is on.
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
      (mayMention(notice.mentions, own) || notice.inMainList === false || notice.isReply === true)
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
  if (Predicate.isTagged(notice, "DocCommentsChanged")) {
    return showsDoc(state, notice.docId);
  }
  if (Predicate.isTagged(notice, "ChannelRead") || Predicate.isTagged(notice, "ThreadRead")) {
    return state.unreadCount > 0;
  }
  return reloadingTags.some((tag) => Predicate.isTagged(notice, tag));
};
