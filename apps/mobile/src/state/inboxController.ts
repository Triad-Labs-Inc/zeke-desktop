import type { InboxFilter } from "@zeke/shared/inboxFilters";
import type { ApiClient, ApiFailure } from "../lib/apiClient.ts";
import { failureSentence, messageFailureSentence } from "../lib/failureCopy.ts";
import { inboxReadRequestOf, mergedInboxHead, withItemUnread } from "../lib/inboxModel.ts";
import type { LiveNotice } from "../lib/liveNotices.ts";
import type { LiveStatus, SetTimer } from "../lib/liveRoom.ts";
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
 * The Inbox: mentions, replies in followed threads, and reactions to the
 * person's own messages across the workspace, newest first, with the
 * whole Inbox's unread count for the tab and the app's icon. The session
 * keeps one bound with the workspace from sign-in, so the count is right
 * before the tab is ever opened.
 *
 * Every answer is checked against the generation it started in, so
 * nothing of one workspace or account shows in another. It reads the first
 * page again (a short wait gathers a burst of notices into one read) when
 * the room says something it lists may have changed, and after a
 * reconnect; older pages already loaded stay.
 */

export interface InboxServices {
  readonly api: ApiClient;
  readonly workspace: Pick<WorkspaceController, "attach">;
  readonly onSessionEnded: (accountId: string) => void;
  /** Gathers the reads live notices ask for; without it each notice reads at once. */
  readonly setTimer?: SetTimer;
  readonly refreshDelayMs?: number;
}

export interface InboxSnapshot {
  readonly status: "idle" | "loading" | "ready";
  readonly filter: InboxFilter;
  readonly unreadsOnly: boolean;
  readonly items: ReadonlyArray<InboxItem>;
  /** How many items of the whole Inbox are unread, whatever the filter. */
  readonly unreadCount: number;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly markingAll: boolean;
  readonly connected: boolean;
  readonly problem: string | null;
}

const initialSnapshot: InboxSnapshot = {
  status: "idle",
  filter: "all",
  unreadsOnly: false,
  items: [],
  unreadCount: 0,
  hasMore: false,
  loadingMore: false,
  markingAll: false,
  connected: false,
  problem: null,
};

/** Whether a notice can change what the Inbox lists or has read. */
export const touchesInbox = (notice: LiveNotice, viewerId: string): boolean => {
  switch (notice["_tag"]) {
    case "ChannelMessage":
      // The Inbox lists someone else's replies and mentions only; a
      // server before `isReply` says nothing, so look again.
      return (
        notice.authorUserId !== viewerId &&
        (notice.isReply !== false || notice.mentions !== undefined)
      );
    case "InboxChanged":
    case "MessagesChanged":
    case "MessageReacted":
    case "ChannelRead":
    case "ChannelUnread":
    case "ThreadRead":
    case "ThreadFollow":
    case "ChannelNotifyChanged":
    case "ChannelsChanged":
      return true;
    default:
      return false;
  }
};

/** Maximum pages re-fetched together when read state on older pages may have changed. */
const maxRefreshPages = 5;

/** Whether a notice can change read state or visibility of items already loaded on older pages. */
const mayChangeOlderPages = (notice: LiveNotice): boolean => notice["_tag"] !== "ChannelMessage";

export const createInboxController = (services: InboxServices) => {
  const { api } = services;
  let snapshot: InboxSnapshot = initialSnapshot;
  let binding: WorkspaceBinding | null = null;
  let generation = 0;
  /** Grows when the list starts over (a filter, pull to refresh), so an older page is dropped. */
  let listVersion = 0;
  let paged = false;
  let loadedPages = 1;
  let pendingReset = true;
  let pendingFullRefresh = false;
  let nextBefore: InboxCursor | null = null;
  /** Items marked read and not yet answered: a list read meanwhile keeps them read. */
  const pendingReads = new Set<string>();
  let markAllPending = false;
  let cancelTimer: (() => void) | null = null;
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

  /** What the server listed, with what this phone has marked read and is still saving. */
  const withPending = (items: ReadonlyArray<InboxItem>) =>
    items.map((item) =>
      item.isUnread && (pendingReads.has(item.itemKey) || markAllPending)
        ? { ...item, isUnread: false }
        : item,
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
    const { filter, unreadsOnly } = snapshot;
    const result = await api.listInbox(bound.token, bound.workspaceId, { filter, unreadsOnly });
    if (current(started) === null || version !== listVersion) {
      return;
    }
    if (!result.ok) {
      if (shouldReset) {
        pendingReset = true;
      }
      if (shouldRefreshPages) {
        pendingFullRefresh = true;
      }
      failed(bound, result.error);
      update({ status: "ready", problem: failureSentence(result.error) });
      return;
    }
    const page = result.value;
    if (shouldReset || !paged || !page.hasMore) {
      paged = false;
      loadedPages = 1;
      nextBefore = page.nextBefore;
      const stillUnread = page.items.filter(
        ({ itemKey, isUnread }) => isUnread && pendingReads.has(itemKey),
      ).length;
      const unreadCount = markAllPending ? 0 : Math.max(0, page.unreadCount - stillUnread);
      update({
        status: "ready",
        items: withPending(page.items),
        hasMore: page.hasMore,
        unreadCount,
        problem: null,
      });
      return;
    }
    if (shouldRefreshPages) {
      const collected: Array<InboxItem> = [...page.items];
      const known = new Set(page.items.map(({ itemKey }) => itemKey));
      let cursor = page.nextBefore;
      let hasMore: boolean = page.hasMore;
      let fetched = 1;
      // Re-read `loadedPages` on every iteration so a page appended by `loadMore`
      // while this refresh runs is refreshed too rather than dropped.
      while (fetched < Math.min(loadedPages, maxRefreshPages) && hasMore && cursor !== null) {
        const nextPage = await api.listInbox(bound.token, bound.workspaceId, {
          filter,
          unreadsOnly,
          before: cursor,
        });
        if (current(started) === null || version !== listVersion) {
          return;
        }
        if (!nextPage.ok) {
          pendingFullRefresh = true;
          failed(bound, nextPage.error);
          update({ status: "ready", problem: failureSentence(nextPage.error) });
          return;
        }
        for (const entry of nextPage.value.items) {
          if (!known.has(entry.itemKey)) {
            known.add(entry.itemKey);
            collected.push(entry);
          }
        }
        cursor = nextPage.value.nextBefore;
        hasMore = nextPage.value.hasMore;
        fetched += 1;
      }
      // If the user paged past `maxRefreshPages` (including during this refresh),
      // keep those deeper rows and their cursor rather than truncating them away.
      if (hasMore && cursor !== null && loadedPages > fetched) {
        const merged = mergedInboxHead(snapshot.items, collected, cursor);
        const stillUnread = merged.filter(
          ({ itemKey, isUnread }) => isUnread && pendingReads.has(itemKey),
        ).length;
        const unreadCount = markAllPending ? 0 : Math.max(0, page.unreadCount - stillUnread);
        update({
          status: "ready",
          items: withPending(merged),
          unreadCount,
          problem: null,
        });
        return;
      }
      loadedPages = fetched;
      paged = fetched > 1;
      nextBefore = cursor;
      const stillUnread = collected.filter(
        ({ itemKey, isUnread }) => isUnread && pendingReads.has(itemKey),
      ).length;
      const unreadCount = markAllPending ? 0 : Math.max(0, page.unreadCount - stillUnread);
      update({
        status: "ready",
        items: withPending(collected),
        hasMore,
        unreadCount,
        problem: null,
      });
      return;
    }
    const stillUnread = page.items.filter(
      ({ itemKey, isUnread }) => isUnread && pendingReads.has(itemKey),
    ).length;
    const unreadCount = markAllPending ? 0 : Math.max(0, page.unreadCount - stillUnread);
    update({
      status: "ready",
      items: withPending(mergedInboxHead(snapshot.items, page.items, page.nextBefore)),
      unreadCount,
      problem: null,
    });
  };

  let refreshNow = coalesced(loadFirst);

  /** Reads the first page soon, once for a burst of notices. */
  const refreshSoon = () => {
    const delay = services.refreshDelayMs ?? 0;
    if (services.setTimer === undefined || delay <= 0) {
      void refreshNow();
      return;
    }
    if (cancelTimer !== null) {
      return;
    }
    cancelTimer = services.setTimer(() => {
      cancelTimer = null;
      void refreshNow();
    }, delay);
  };

  const startOver = () => {
    listVersion += 1;
    paged = false;
    loadedPages = 1;
    pendingReset = true;
    pendingFullRefresh = false;
    nextBefore = null;
  };

  const bind = (next: WorkspaceBinding | null) => {
    if (sameBinding(binding, next)) {
      return;
    }
    generation += 1;
    refreshNow = coalesced(loadFirst);
    cancelTimer?.();
    cancelTimer = null;
    const sameWorkspace =
      binding !== null &&
      next !== null &&
      binding.accountId === next.accountId &&
      binding.workspaceId === next.workspaceId;
    binding = next;
    if (!sameWorkspace) {
      startOver();
      pendingReads.clear();
      markAllPending = false;
      update({
        ...initialSnapshot,
        filter: snapshot.filter,
        unreadsOnly: snapshot.unreadsOnly,
        connected: snapshot.connected,
      });
    } else {
      if (paged) {
        pendingFullRefresh = true;
      }
      if (snapshot.loadingMore || snapshot.markingAll) {
        update({ loadingMore: false, markingAll: false });
      }
    }
    if (next !== null) {
      update({ status: snapshot.status === "ready" ? "ready" : "loading" });
      void refreshNow();
    }
  };

  const heard = (notice: LiveNotice) => {
    if (binding !== null && touchesInbox(notice, binding.accountId)) {
      if (mayChangeOlderPages(notice)) {
        pendingFullRefresh = true;
      }
      refreshSoon();
    }
  };

  const liveStatus = (status: LiveStatus) => {
    const reconnected = status === "connected" && !snapshot.connected;
    update({ connected: status === "connected" });
    if (reconnected && binding !== null && snapshot.status === "ready") {
      pendingFullRefresh = true;
      void refreshNow();
    }
  };

  /** Starts the list over for a new filter or unread switch, and reads it. */
  const reload = (change: Partial<InboxSnapshot>) => {
    startOver();
    update({ ...change, items: [], hasMore: false, loadingMore: false, status: "loading" });
    void refreshNow();
  };

  return {
    getSnapshot: () => snapshot,

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    start: () => {
      if (detach === null) {
        detach = services.workspace.attach({ bind, heard, liveStatus });
      }
    },

    stop: () => {
      detach?.();
      detach = null;
      cancelTimer?.();
      cancelTimer = null;
      generation += 1;
      binding = null;
    },

    /** Reads the first page again: pull to refresh, and "Try again". */
    refresh: () => {
      startOver();
      return refreshNow();
    },

    setFilter: (filter: InboxFilter) => {
      if (filter !== snapshot.filter) {
        reload({ filter });
      }
    },

    setUnreadsOnly: (unreadsOnly: boolean) => {
      if (unreadsOnly !== snapshot.unreadsOnly) {
        reload({ unreadsOnly });
      }
    },

    /** Reads the next page, from where the last one ended. */
    loadMore: async () => {
      const started = generation;
      const version = listVersion;
      const bound = binding;
      const before = nextBefore;
      if (bound === null || before === null || snapshot.loadingMore || !snapshot.hasMore) {
        return;
      }
      const { filter, unreadsOnly } = snapshot;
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
      const known = new Set(snapshot.items.map(({ itemKey }) => itemKey));
      update({
        loadingMore: false,
        items: [
          ...snapshot.items,
          ...withPending(result.value.items.filter(({ itemKey }) => !known.has(itemKey))),
        ],
        hasMore: result.value.hasMore,
      });
    },

    /**
     * Marks one item read at once, then asks the server; a refusal marks
     * it unread again. Reading the Inbox never moves a channel's place.
     */
    markRead: async (itemKey: string): Promise<ActionResult> => {
      const bound = binding;
      const item = snapshot.items.find((entry) => entry.itemKey === itemKey);
      if (bound === null || item === undefined) {
        return { ok: false, problem: switchedProblem };
      }
      if (!item.isUnread || pendingReads.has(itemKey)) {
        return { ok: true, value: undefined };
      }
      const started = generation;
      pendingReads.add(itemKey);
      update({
        items: withItemUnread(snapshot.items, itemKey, false),
        unreadCount: Math.max(0, snapshot.unreadCount - 1),
      });
      const result = await api.markInboxItemRead(
        bound.token,
        bound.workspaceId,
        inboxReadRequestOf(item),
      );
      if (current(started) === null) {
        return { ok: false, problem: switchedProblem };
      }
      pendingReads.delete(itemKey);
      if (!result.ok) {
        failed(bound, result.error);
        update({
          items: withItemUnread(snapshot.items, itemKey, true),
          unreadCount: markAllPending ? 0 : snapshot.unreadCount + 1,
        });
        return { ok: false, problem: messageFailureSentence(result.error) };
      }
      if (!markAllPending) {
        update({ unreadCount: Math.max(0, result.value.unreadCount - pendingReads.size) });
      }
      return { ok: true, value: undefined };
    },

    /** "Mark all read": every item read at once; a refusal puts the list back as it was. */
    markAllRead: async (): Promise<ActionResult> => {
      const bound = binding;
      if (bound === null || snapshot.markingAll) {
        return { ok: false, problem: "Wait a moment and try again." };
      }
      const started = generation;
      const before = { items: snapshot.items, unreadCount: snapshot.unreadCount };
      markAllPending = true;
      update({
        markingAll: true,
        items: snapshot.items.map((item) => (item.isUnread ? { ...item, isUnread: false } : item)),
        unreadCount: 0,
      });
      const result = await api.markAllInboxRead(bound.token, bound.workspaceId);
      if (current(started) === null) {
        return { ok: false, problem: switchedProblem };
      }
      markAllPending = false;
      if (!result.ok) {
        failed(bound, result.error);
        const unread = new Set(before.items.filter((i) => i.isUnread).map((i) => i.itemKey));
        update({
          markingAll: false,
          items: snapshot.items.map((item) =>
            unread.has(item.itemKey) ? { ...item, isUnread: true } : item,
          ),
          unreadCount: before.unreadCount,
        });
        return { ok: false, problem: failureSentence(result.error) };
      }
      update({ markingAll: false, unreadCount: result.value.unreadCount });
      // Something newer may have arrived meanwhile: read the list as it is now.
      if (result.value.unreadCount > 0) {
        void refreshNow();
      }
      return { ok: true, value: undefined };
    },
  };
};

export type InboxController = ReturnType<typeof createInboxController>;
