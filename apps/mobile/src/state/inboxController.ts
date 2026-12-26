import type { InboxFilter } from "@zeke/shared/inboxFilters";
import type { ApiClient, ApiFailure } from "../lib/apiClient.ts";
import { failureSentence } from "../lib/failureCopy.ts";
import {
  appendedPage,
  inboxReadTargetOf,
  maxRefreshPages,
  mergedInboxHead,
  withReadMarks,
} from "../lib/inboxModel.ts";
import type { LiveNotice } from "../lib/liveNotices.ts";
import type { LiveStatus } from "../lib/liveRoom.ts";
import type { InboxCursor, InboxItem } from "../lib/wire.ts";
import { coalesced } from "./coalesced.ts";
import {
  type ActionResult,
  sameBinding,
  switchedProblem,
  type WorkspaceBinding,
  type WorkspaceController,
} from "./workspaceController.ts";

/**
 * The Inbox of the workspace the person is in: mentions, replies in the
 * threads they follow and reactions to their messages, newest first, and
 * how many are unread (the tab's badge). Bound with the workspace for as
 * long as the session lives, so the badge is right before the tab opens.
 *
 * What it reads again, and how much:
 *
 * - A new message that may be an item (a mention of the person, a reply):
 *   the first page only, joined above the older pages already loaded
 *   (`mergedInboxHead`).
 * - Anything that can change loaded items (a read on another device,
 *   a reaction, an edit or delete, the channel list, a reconnect): every
 *   loaded page up to `maxRefreshPages`. The loop reads `loadedPages` on
 *   each turn, so a page `loadMore` added meanwhile is read too. Rows
 *   deeper than the cap stay, except after what may have taken some away
 *   from the person (`mayTakeItemsAway`): the list then ends where it was
 *   read again, so nothing they may no longer read stays on the screen.
 *
 * The unread count never jumps back up because of an older answer: every
 * read, mark-all and list read takes a new `countEpoch`, and an answer's
 * count is used only when no other write is pending and no newer one
 * started. A list read that overlapped a write keeps the phone's own
 * count and read marks, and asks for one clean read once the writes are
 * answered.
 */

export interface InboxSnapshot {
  readonly status: "idle" | "loading" | "ready";
  readonly filter: InboxFilter;
  readonly unreadsOnly: boolean;
  readonly items: ReadonlyArray<InboxItem>;
  /** Unread items of the whole Inbox, whatever the filter: the tab's badge. */
  readonly unreadCount: number;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly markingAllRead: boolean;
  readonly connected: boolean;
  readonly problem: string | null;
}

export interface InboxServices {
  readonly api: ApiClient;
  readonly workspace: Pick<WorkspaceController, "attach">;
  readonly onSessionEnded: (accountId: string) => void;
}

const initialSnapshot: InboxSnapshot = {
  status: "idle",
  filter: "all",
  unreadsOnly: false,
  items: [],
  unreadCount: 0,
  hasMore: false,
  loadingMore: false,
  markingAllRead: false,
  connected: false,
  problem: null,
};

/** Whether a new message may be an Inbox item: a mention of the person, or a thread reply. */
const mayBeItem = (notice: Extract<LiveNotice, { _tag: "ChannelMessage" }>, viewerId: string) => {
  if (notice.authorUserId === undefined) {
    // A server before these fields says nothing: look again.
    return true;
  }
  if (notice.authorUserId === viewerId) {
    return false;
  }
  const mentions = notice.mentions;
  const mentionsViewer =
    mentions !== undefined &&
    (mentions.channel || mentions.here || mentions.userIds.includes(viewerId));
  return mentionsViewer || notice.isReply !== false;
};

/**
 * Whether a notice can change items already loaded, on any page. A doc
 * deleted, unshared, or the person's role on it now `view` takes its
 * comment items away (`DocsChanged`); a doc's comments changing touches
 * only the items on that doc.
 */
const changesLoadedItems = (notice: LiveNotice, items: ReadonlyArray<InboxItem>) => {
  switch (notice["_tag"]) {
    case "DocCommentsChanged":
      return items.some(
        (item) => item["_tag"] === "InboxDocComment" && item.docId === notice.docId,
      );
    case "DocsChanged":
    case "InboxChanged":
    case "ChannelRead":
    case "ThreadRead":
    case "ThreadFollow":
    case "MessageReacted":
    case "MessagesChanged":
    case "ChannelsChanged":
    case "ChannelNotifyChanged":
    // A reminder fired, or a message with one was completed, snoozed or removed.
    case "SavedItemsChanged":
      return true;
    default:
      return false;
  }
};

/**
 * Whether a notice may mean the person can no longer read some items, on
 * any page: a channel or doc they lost, a reminder that ended, or a message
 * deleted, by someone or by its age, in a channel an item is in. A delete
 * does not always say it is one, so any change but a reaction counts.
 */
const mayTakeItemsAway = (notice: LiveNotice, items: ReadonlyArray<InboxItem>) => {
  switch (notice["_tag"]) {
    case "ChannelsChanged":
    case "DocsChanged":
    case "SavedItemsChanged":
      return true;
    case "MessagesChanged":
      return (
        notice.reactionOnly !== true &&
        items.some((item) => "channelId" in item && item.channelId === notice.channelId)
      );
    default:
      return false;
  }
};

export const createInboxController = (services: InboxServices) => {
  const { api } = services;
  let snapshot: InboxSnapshot = initialSnapshot;
  let binding: WorkspaceBinding | null = null;
  let generation = 0;
  /** Grows when what the list shows changes (filter, pull to refresh, rebind): older pages are dropped. */
  let listVersion = 0;
  let paged = false;
  let loadedPages = 1;
  let pendingReset = true;
  let pendingFullRefresh = false;
  /** The next full refresh keeps no row it did not read again. */
  let pendingTrim = false;
  let nextBefore: InboxCursor | null = null;
  /** Grows with every read, mark-all, list read, filter change and rebind. */
  let countEpoch = 0;
  /** Items marked read and not yet answered. */
  const pendingReads = new Set<string>();
  /** The epoch each item was marked read in, so a list read that started before keeps the mark. */
  const markedIn = new Map<string, number>();
  /** The epoch each message's reminder was settled in, so a list read that started before never brings it back. */
  const settledIn = new Map<string, number>();
  let markAllPending = false;
  let markAllEpoch = 0;
  /** A list read overlapped a write: read once more when every write is answered. */
  let refreshAfterWrites = false;
  let detach: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const update = (change: Partial<InboxSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) {
      listener();
    }
  };

  const current = (started: number) => (started === generation ? binding : null);

  const failed = (bound: WorkspaceBinding, failure: ApiFailure) => {
    if (failure.kind === "unauthorized") {
      services.onSessionEnded(bound.accountId);
    }
  };

  /** Read marks for an answer of a list read that started in `startEpoch`. */
  const readKeysSince = (startEpoch: number, unsettled: ReadonlySet<string>) => {
    const keys = new Set([...unsettled, ...pendingReads]);
    for (const [key, epoch] of markedIn) {
      if (epoch > startEpoch) {
        keys.add(key);
      }
    }
    return keys;
  };

  /** `items` of a list read that started in `startEpoch`, without the reminders settled since. */
  const withoutSettled = (items: ReadonlyArray<InboxItem>, startEpoch: number) =>
    settledIn.size === 0
      ? items
      : items.filter(
          (item) =>
            item["_tag"] !== "InboxSavedReminder" ||
            (settledIn.get(item.messageId) ?? 0) <= startEpoch,
        );

  const loadFirst = async () => {
    const started = generation;
    const version = listVersion;
    const bound = binding;
    if (bound === null) {
      return;
    }
    const shouldReset = pendingReset;
    pendingReset = false;
    const shouldRefreshPages = pendingFullRefresh;
    pendingFullRefresh = false;
    const shouldTrim = pendingTrim;
    pendingTrim = false;
    const restore = () => {
      pendingTrim ||= shouldTrim;
      if (shouldReset) {
        pendingReset = true;
      }
      if (shouldRefreshPages) {
        pendingFullRefresh = true;
      }
    };
    const { filter, unreadsOnly } = snapshot;
    countEpoch += 1;
    const startEpoch = countEpoch;
    const unsettled = new Set(pendingReads);
    const markAllUnsettled = markAllPending;
    const stale = () => current(started) === null || version !== listVersion;

    const first = await api.listInbox(bound.token, bound.workspaceId, { filter, unreadsOnly });
    if (stale()) {
      return;
    }
    if (!first.ok) {
      restore();
      failed(bound, first.error);
      update({ status: "ready", problem: failureSentence(first.error) });
      return;
    }
    const page = first.value;
    let items: ReadonlyArray<InboxItem>;
    let hasMore = snapshot.hasMore;
    if (shouldReset || !paged || !page.hasMore) {
      paged = false;
      loadedPages = 1;
      nextBefore = page.nextBefore;
      items = page.items;
      hasMore = page.hasMore;
    } else if (shouldRefreshPages) {
      let collected: ReadonlyArray<InboxItem> = page.items;
      let cursor = page.nextBefore;
      let more: boolean = page.hasMore;
      let fetched = 1;
      // `loadedPages` is read on every turn: a page `loadMore` added meanwhile is read too.
      while (fetched < Math.min(loadedPages, maxRefreshPages) && more && cursor !== null) {
        const next = await api.listInbox(bound.token, bound.workspaceId, {
          filter,
          unreadsOnly,
          before: cursor,
        });
        if (stale()) {
          return;
        }
        if (!next.ok) {
          restore();
          failed(bound, next.error);
          update({ status: "ready", problem: failureSentence(next.error) });
          return;
        }
        collected = appendedPage(collected, next.value.items);
        cursor = next.value.nextBefore;
        more = next.value.hasMore;
        fetched += 1;
      }
      if (fetched < loadedPages && more && !shouldTrim) {
        // Pages past the cap were not read again: their rows, and where they end, stay.
        items = mergedInboxHead(collected, true, snapshot.items);
      } else {
        items = collected;
        loadedPages = fetched;
        paged = fetched > 1;
        nextBefore = cursor;
        hasMore = more;
      }
    } else {
      // A new item at the top: the older pages below it stay as they are.
      items = mergedInboxHead(page.items, page.hasMore, snapshot.items);
    }
    const overlappedWrite =
      unsettled.size > 0 || markAllUnsettled || startEpoch !== countEpoch || markAllPending;
    update({
      status: "ready",
      items: withReadMarks(
        withoutSettled(items, startEpoch),
        readKeysSince(startEpoch, unsettled),
        markAllUnsettled || markAllPending || markAllEpoch > startEpoch,
      ),
      unreadCount: overlappedWrite ? snapshot.unreadCount : page.unreadCount,
      hasMore,
      problem: null,
    });
    if (overlappedWrite) {
      refreshAfterWrites = true;
      settleWrites();
    }
  };

  let refresh = coalesced(loadFirst);

  /** Once every write is answered, the clean read a list read that overlapped one asked for. */
  function settleWrites() {
    if (pendingReads.size > 0 || markAllPending || !refreshAfterWrites || binding === null) {
      return;
    }
    refreshAfterWrites = false;
    pendingFullRefresh = true;
    void refresh();
  }

  const fullRefresh = (trim = false) => {
    pendingFullRefresh = true;
    pendingTrim ||= trim;
    void refresh();
  };

  const bind = (next: WorkspaceBinding | null) => {
    if (sameBinding(binding, next)) {
      return;
    }
    generation += 1;
    listVersion += 1;
    countEpoch += 1;
    refresh = coalesced(loadFirst);
    const sameWorkspace =
      binding !== null &&
      next !== null &&
      binding.accountId === next.accountId &&
      binding.workspaceId === next.workspaceId;
    binding = next;
    pendingReads.clear();
    markedIn.clear();
    settledIn.clear();
    markAllPending = false;
    refreshAfterWrites = false;
    if (!sameWorkspace) {
      paged = false;
      loadedPages = 1;
      pendingReset = true;
      pendingFullRefresh = false;
      pendingTrim = false;
      nextBefore = null;
      update({ ...initialSnapshot, connected: snapshot.connected });
    } else {
      if (paged) {
        pendingFullRefresh = true;
      }
      update({ loadingMore: false, markingAllRead: false });
    }
    if (next !== null) {
      update({ status: snapshot.status === "ready" ? "ready" : "loading" });
      void refresh();
    }
  };

  const heard = (notice: LiveNotice) => {
    if (binding === null) {
      return;
    }
    if (changesLoadedItems(notice, snapshot.items)) {
      fullRefresh(mayTakeItemsAway(notice, snapshot.items));
    } else if (notice["_tag"] === "ChannelMessage" && mayBeItem(notice, binding.accountId)) {
      void refresh();
    }
  };

  const liveStatus = (status: LiveStatus) => {
    const reconnected = status === "connected" && !snapshot.connected;
    update({ connected: status === "connected" });
    if (reconnected && binding !== null && snapshot.status === "ready") {
      // Any notice may have been missed.
      fullRefresh(true);
    }
  };

  /** Starts the list over for a new filter. */
  const restart = (change: Partial<InboxSnapshot>) => {
    listVersion += 1;
    countEpoch += 1;
    paged = false;
    loadedPages = 1;
    pendingReset = true;
    pendingFullRefresh = false;
    nextBefore = null;
    update({ ...change, items: [], hasMore: false, loadingMore: false, status: "loading" });
    void refresh();
  };

  return {
    getSnapshot: () => snapshot,

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /** Binds the Inbox with the workspace from now on. */
    start: () => {
      if (detach === null) {
        detach = services.workspace.attach({ bind, heard, liveStatus });
      }
    },

    stop: () => {
      detach?.();
      detach = null;
      generation += 1;
      binding = null;
    },

    /** Reads the first page again: pull to refresh. */
    refresh: () => {
      listVersion += 1;
      pendingReset = true;
      return refresh();
    },

    setFilter: (filter: InboxFilter) => {
      if (filter !== snapshot.filter) {
        restart({ filter });
      }
    },

    setUnreadsOnly: (unreadsOnly: boolean) => {
      if (unreadsOnly !== snapshot.unreadsOnly) {
        restart({ unreadsOnly });
      }
    },

    /** Reads the next page, from where the last one ended. */
    loadMore: async () => {
      const started = generation;
      const version = listVersion;
      const bound = binding;
      const before = nextBefore;
      if (bound === null || before === null || snapshot.loadingMore) {
        return;
      }
      const { filter, unreadsOnly } = snapshot;
      const startEpoch = countEpoch;
      const unsettled = new Set(pendingReads);
      const markAllUnsettled = markAllPending;
      update({ loadingMore: true });
      const result = await api.listInbox(bound.token, bound.workspaceId, {
        filter,
        unreadsOnly,
        before,
      });
      if (current(started) === null || version !== listVersion || nextBefore !== before) {
        if (current(started) !== null && snapshot.loadingMore) {
          update({ loadingMore: false });
        }
        return;
      }
      if (!result.ok) {
        failed(bound, result.error);
        update({ loadingMore: false, problem: failureSentence(result.error) });
        return;
      }
      paged = true;
      loadedPages += 1;
      nextBefore = result.value.nextBefore;
      update({
        loadingMore: false,
        items: appendedPage(
          snapshot.items,
          withReadMarks(
            withoutSettled(result.value.items, startEpoch),
            readKeysSince(startEpoch, unsettled),
            markAllUnsettled || markAllPending || markAllEpoch > startEpoch,
          ),
        ),
        hasMore: result.value.hasMore,
      });
    },

    /**
     * Marks one item read at once (a tap opens it); the server's count
     * follows. `item` is the row tapped: the server is told of the reply or
     * the reminder it showed, even if a newer one came in just before.
     */
    markRead: async (item: InboxItem): Promise<ActionResult> => {
      const started = generation;
      const bound = binding;
      const shown = snapshot.items.find(({ itemKey }) => itemKey === item.itemKey);
      if (bound === null || shown === undefined || !shown.isUnread) {
        return { ok: true, value: undefined };
      }
      countEpoch += 1;
      const readEpoch = countEpoch;
      pendingReads.add(item.itemKey);
      markedIn.set(item.itemKey, readEpoch);
      update({
        items: snapshot.items.map((entry) =>
          entry.itemKey === item.itemKey ? { ...entry, isUnread: false } : entry,
        ),
        unreadCount: Math.max(0, snapshot.unreadCount - 1),
      });
      const result = await api.markInboxItemRead(
        bound.token,
        bound.workspaceId,
        inboxReadTargetOf(item),
      );
      if (current(started) === null) {
        return { ok: false, problem: switchedProblem };
      }
      pendingReads.delete(item.itemKey);
      if (result.ok) {
        if (pendingReads.size === 0 && !markAllPending && readEpoch === countEpoch) {
          update({ unreadCount: result.value.unreadCount });
        }
      } else {
        failed(bound, result.error);
        // What the server has wins once every write is answered.
        refreshAfterWrites = true;
      }
      settleWrites();
      return result.ok
        ? { ok: true, value: undefined }
        : { ok: false, problem: failureSentence(result.error) };
    },

    /**
     * The server took a change of a saved message, made on any screen of
     * this phone, or no longer has it: its reminder goes at once, off the
     * count if it was unread, whether or not the list can be read again
     * now. One still due, as after a reopen, comes back with that read.
     */
    reminderSettled: (messageId: string) => {
      if (binding === null) {
        return;
      }
      const shown = snapshot.items.find(
        (item) => item["_tag"] === "InboxSavedReminder" && item.messageId === messageId,
      );
      countEpoch += 1;
      settledIn.set(messageId, countEpoch);
      update({
        items: snapshot.items.filter((entry) => entry !== shown),
        unreadCount: Math.max(0, snapshot.unreadCount - (shown?.isUnread === true ? 1 : 0)),
      });
      fullRefresh();
    },

    /** Marks every item read at once; later activity is unread again. */
    markAllRead: async (): Promise<ActionResult> => {
      const started = generation;
      const bound = binding;
      if (bound === null || markAllPending) {
        return { ok: true, value: undefined };
      }
      countEpoch += 1;
      const epoch = countEpoch;
      markAllPending = true;
      markAllEpoch = epoch;
      update({
        items: snapshot.items.map((item) => (item.isUnread ? { ...item, isUnread: false } : item)),
        unreadCount: 0,
        markingAllRead: true,
      });
      const result = await api.markAllInboxRead(bound.token, bound.workspaceId);
      if (current(started) === null) {
        return { ok: false, problem: switchedProblem };
      }
      markAllPending = false;
      update({ markingAllRead: false });
      if (result.ok) {
        if (pendingReads.size === 0 && epoch === countEpoch) {
          update({ unreadCount: result.value.unreadCount });
        }
      } else {
        failed(bound, result.error);
        refreshAfterWrites = true;
        update({ problem: failureSentence(result.error) });
      }
      settleWrites();
      return result.ok
        ? { ok: true, value: undefined }
        : { ok: false, problem: failureSentence(result.error) };
    },

    dismissProblem: () => {
      update({ problem: null });
    },
  };
};

export type InboxController = ReturnType<typeof createInboxController>;
