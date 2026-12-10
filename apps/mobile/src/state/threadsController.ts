import { failureSentence } from "../lib/failureCopy.ts";
import type { LiveNotice } from "../lib/liveNotices.ts";
import type { LiveStatus } from "../lib/liveRoom.ts";
import type { FollowedThreadItem, FollowedThreadsCursor } from "../lib/wire.ts";
import type { ChatServices } from "./chatServices.ts";
import { coalesced } from "./coalesced.ts";
import { type WorkspaceBinding, sameBinding } from "./workspaceController.ts";

/**
 * Threads: the threads the person follows across the workspace,
 * newest last reply first, all of them or only those with news. Bound
 * with the workspace (any binding, since the list is the workspace's
 * own), every answer checked against the generation it started in. It
 * reads the first page again when a reply arrives, a message changes, or
 * the person reads or follows a thread on another device, and after a
 * reconnect.
 */

export interface ThreadsSnapshot {
  readonly status: "idle" | "loading" | "ready";
  readonly threads: ReadonlyArray<FollowedThreadItem>;
  /** Whether any thread the person follows has news, whatever the filter. */
  readonly hasUnread: boolean;
  readonly unreadsOnly: boolean;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly connected: boolean;
  readonly problem: string | null;
}

const initialSnapshot: ThreadsSnapshot = {
  status: "idle",
  threads: [],
  hasUnread: false,
  unreadsOnly: false,
  hasMore: false,
  loadingMore: false,
  connected: false,
  problem: null,
};

/** Whether a notice can change the list: a reply, a changed message, a thread read or followed. */
const touchesThreads = (notice: LiveNotice) => {
  switch (notice["_tag"]) {
    case "ChannelMessage":
      // A server before `isReply` says nothing: look again.
      return notice.isReply !== false;
    case "MessagesChanged":
    case "ThreadRead":
    case "ThreadFollow":
      return true;
    default:
      return false;
  }
};

/** Whether a notice can change already-loaded older pages (read/unfollow/delete/edit). */
const mayChangeOlderPages = (notice: LiveNotice) => notice["_tag"] !== "ChannelMessage";

/** Maximum loaded pages re-fetched on read/unfollow/change/reconnect notices. */
const maxRefreshPages = 5;

const isOlderOrEqual = (item: FollowedThreadItem, cursor: FollowedThreadsCursor) =>
  item.lastReplyAt < cursor.lastReplyAt ||
  (item.lastReplyAt === cursor.lastReplyAt && item.parentMessageId <= cursor.parentMessageId);

export const createThreadsController = (services: ChatServices) => {
  const { api, workspace } = services;
  let snapshot: ThreadsSnapshot = initialSnapshot;
  let binding: WorkspaceBinding | null = null;
  let generation = 0;
  let listVersion = 0;
  let paged = false;
  let loadedPages = 1;
  let pendingReset = true;
  let pendingFullRefresh = false;
  let nextBefore: FollowedThreadsCursor | null = null;
  let detach: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const update = (change: Partial<ThreadsSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) {
      listener();
    }
  };

  const current = (started: number) => (started === generation ? binding : null);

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
    const unreadsOnly = snapshot.unreadsOnly;
    const result = await api.listThreads(bound.token, bound.workspaceId, { unreadsOnly });
    if (
      current(started) === null ||
      unreadsOnly !== snapshot.unreadsOnly ||
      version !== listVersion
    ) {
      return;
    }
    if (!result.ok) {
      if (shouldReset) {
        pendingReset = true;
      }
      if (shouldRefreshPages) {
        pendingFullRefresh = true;
      }
      if (result.error.kind === "unauthorized") {
        services.onSessionEnded(bound.accountId);
      }
      update({ status: "ready", problem: failureSentence(result.error) });
      return;
    }
    const page = result.value;
    if (shouldReset || !paged || !page.hasMore) {
      paged = false;
      loadedPages = 1;
      nextBefore = page.nextBefore;
      update({
        status: "ready",
        threads: page.threads,
        hasUnread: page.hasUnread,
        hasMore: page.hasMore,
        problem: null,
      });
      return;
    }
    if (shouldRefreshPages) {
      const targetPages = Math.min(loadedPages, maxRefreshPages);
      const collected: Array<FollowedThreadItem> = [...page.threads];
      const known = new Set(page.threads.map(({ parentMessageId }) => parentMessageId));
      let cursor = page.nextBefore;
      let hasMore: boolean = page.hasMore;
      let fetched = 1;
      while (fetched < targetPages && hasMore && cursor !== null) {
        const nextPage = await api.listThreads(bound.token, bound.workspaceId, {
          unreadsOnly,
          before: cursor,
        });
        if (
          current(started) === null ||
          unreadsOnly !== snapshot.unreadsOnly ||
          version !== listVersion
        ) {
          return;
        }
        if (!nextPage.ok) {
          pendingFullRefresh = true;
          if (nextPage.error.kind === "unauthorized") {
            services.onSessionEnded(bound.accountId);
          }
          update({ status: "ready", problem: failureSentence(nextPage.error) });
          return;
        }
        for (const entry of nextPage.value.threads) {
          if (!known.has(entry.parentMessageId)) {
            known.add(entry.parentMessageId);
            collected.push(entry);
          }
        }
        cursor = nextPage.value.nextBefore;
        hasMore = nextPage.value.hasMore;
        fetched += 1;
      }
      loadedPages = fetched;
      paged = fetched > 1;
      nextBefore = cursor;
      update({
        status: "ready",
        threads: collected,
        hasUnread: page.hasUnread,
        hasMore,
        problem: null,
      });
      return;
    }
    // Live reply while older pages are loaded: update the head window without wiping older pages.
    const fresh = page.threads;
    const freshIds = new Set(fresh.map(({ parentMessageId }) => parentMessageId));
    const lastFresh = fresh.at(-1);
    const boundary =
      page.nextBefore ??
      (lastFresh === undefined
        ? null
        : { lastReplyAt: lastFresh.lastReplyAt, parentMessageId: lastFresh.parentMessageId });
    const tail =
      boundary === null
        ? []
        : snapshot.threads.filter(
            (item) => !freshIds.has(item.parentMessageId) && isOlderOrEqual(item, boundary),
          );
    update({
      status: "ready",
      threads: [...fresh, ...tail],
      hasUnread: page.hasUnread,
      problem: null,
    });
  };

  let refresh = coalesced(loadFirst);

  const bind = (next: WorkspaceBinding | null) => {
    if (sameBinding(binding, next)) {
      return;
    }
    generation += 1;
    listVersion += 1;
    refresh = coalesced(loadFirst);
    const sameWorkspace =
      binding !== null &&
      next !== null &&
      binding.accountId === next.accountId &&
      binding.workspaceId === next.workspaceId;
    binding = next;
    if (!sameWorkspace) {
      paged = false;
      loadedPages = 1;
      pendingReset = true;
      pendingFullRefresh = false;
      nextBefore = null;
      update({
        ...initialSnapshot,
        unreadsOnly: snapshot.unreadsOnly,
        connected: snapshot.connected,
      });
    } else {
      if (paged) {
        pendingFullRefresh = true;
      }
      if (snapshot.loadingMore) {
        update({ loadingMore: false });
      }
    }
    if (next !== null) {
      update({ status: snapshot.status === "ready" ? "ready" : "loading" });
      void refresh();
    }
  };

  const heard = (notice: LiveNotice) => {
    if (binding !== null && touchesThreads(notice)) {
      if (mayChangeOlderPages(notice)) {
        pendingFullRefresh = true;
      }
      void refresh();
    }
  };

  const liveStatus = (status: LiveStatus) => {
    const reconnected = status === "connected" && !snapshot.connected;
    update({ connected: status === "connected" });
    if (reconnected && binding !== null && snapshot.status === "ready") {
      pendingFullRefresh = true;
      void refresh();
    }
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
        detach = workspace.attach({ bind, heard, liveStatus });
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

    /** Shows all followed threads, or only those with news. */
    setUnreadsOnly: (unreadsOnly: boolean) => {
      if (unreadsOnly === snapshot.unreadsOnly) {
        return;
      }
      listVersion += 1;
      paged = false;
      loadedPages = 1;
      pendingReset = true;
      pendingFullRefresh = false;
      update({ unreadsOnly, threads: [], hasMore: false, loadingMore: false, status: "loading" });
      nextBefore = null;
      void refresh();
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
      const unreadsOnly = snapshot.unreadsOnly;
      update({ loadingMore: true });
      const result = await api.listThreads(bound.token, bound.workspaceId, { unreadsOnly, before });
      if (
        current(started) === null ||
        unreadsOnly !== snapshot.unreadsOnly ||
        version !== listVersion ||
        nextBefore !== before
      ) {
        if (current(started) !== null && snapshot.loadingMore) {
          update({ loadingMore: false });
        }
        return;
      }
      if (!result.ok) {
        update({ loadingMore: false, problem: failureSentence(result.error) });
        return;
      }
      paged = true;
      loadedPages += 1;
      nextBefore = result.value.nextBefore;
      const known = new Set(snapshot.threads.map(({ parentMessageId }) => parentMessageId));
      update({
        loadingMore: false,
        threads: [
          ...snapshot.threads,
          ...result.value.threads.filter(({ parentMessageId }) => !known.has(parentMessageId)),
        ],
        hasMore: result.value.hasMore,
        hasUnread: result.value.hasUnread,
      });
    },

    /** The person opened a thread: its dot goes at once; the server's `ThreadRead` follows. */
    /**
     * Clears the thread's dot at once, and Home's Threads dot when every
     * page is loaded and no other thread has news; the server's
     * `ThreadRead` notice confirms it either way.
     */
    markOpened: (parentMessageId: string) => {
      const threads = snapshot.threads.map((thread) =>
        thread.parentMessageId === parentMessageId ? { ...thread, hasNew: false } : thread,
      );
      update({
        threads,
        hasUnread: snapshot.hasMore ? snapshot.hasUnread : threads.some(({ hasNew }) => hasNew),
      });
    },
  };
};

export type ThreadsController = ReturnType<typeof createThreadsController>;
