import { pinnedMessagesMaxLimit } from "@zeke/shared/pinRules";
import { failureSentence } from "../lib/failureCopy.ts";
import type { LiveNotice } from "../lib/liveNotices.ts";
import type { PinnedMessageItem } from "../lib/wire.ts";
import type { ChatServices } from "./chatServices.ts";
import { coalesced } from "./coalesced.ts";
import type { SavedMark } from "./savedMarks.ts";
import { type WorkspaceBinding, sameBinding } from "./workspaceController.ts";

/**
 * One channel's Pinned sheet: its pins, newest pin first, read while the
 * sheet shows. A channel keeps at most `maxPinnedMessagesPerChannel` pins,
 * so one page of `pinnedMessagesMaxLimit` holds them all; a later page is
 * read only if the server says there is one.
 *
 * It reads them again when the room says the channel's pins changed, and
 * after a reconnect. A save or unsave from any screen shows on its card at
 * once. Bound with the workspace; another workspace or account empties it.
 */

export interface PinsSnapshot {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly items: ReadonlyArray<PinnedMessageItem>;
  /** How many pins the channel shows now, whatever the page. */
  readonly totalCount: number;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  /** Why the pins could not load, or `null`. */
  readonly problem: string | null;
}

const initialSnapshot: PinsSnapshot = {
  status: "idle",
  items: [],
  totalCount: 0,
  hasMore: false,
  loadingMore: false,
  problem: null,
};

export const createPinsController = (services: ChatServices, channelId: string) => {
  const { api, workspace } = services;
  let snapshot: PinsSnapshot = initialSnapshot;
  let binding: WorkspaceBinding | null = null;
  let generation = 0;
  let nextCursor: string | null = null;
  let connected = true;
  let detach: (() => void) | null = null;
  let stopMarks: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const update = (change: Partial<PinsSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) {
      listener();
    }
  };

  const current = (started: number) => (started === generation ? binding : null);

  const failed = (bound: WorkspaceBinding, unauthorized: boolean) => {
    if (unauthorized) {
      services.onSessionEnded(bound.accountId);
    }
  };

  const loadFirst = async () => {
    const started = generation;
    const bound = binding;
    if (bound === null) {
      return;
    }
    if (snapshot.status !== "ready") {
      update({ status: "loading", problem: null });
    }
    const result = await api.listChannelPins(bound.token, bound.workspaceId, channelId, {
      limit: pinnedMessagesMaxLimit,
    });
    if (current(started) === null) {
      return;
    }
    if (!result.ok) {
      failed(bound, result.error.kind === "unauthorized");
      update({
        status: snapshot.status === "ready" ? "ready" : "error",
        problem: failureSentence(result.error),
      });
      return;
    }
    nextCursor = result.value.nextCursor;
    update({
      status: "ready",
      items: result.value.items,
      totalCount: result.value.totalCount,
      hasMore: nextCursor !== null,
      loadingMore: false,
      problem: null,
    });
    workspace.setPinnedCount(channelId, result.value.totalCount);
  };

  let refresh = coalesced(loadFirst);

  const bind = (next: WorkspaceBinding | null) => {
    if (sameBinding(binding, next)) {
      return;
    }
    const sameWorkspace =
      binding !== null &&
      next !== null &&
      binding.accountId === next.accountId &&
      binding.workspaceId === next.workspaceId;
    generation += 1;
    refresh = coalesced(loadFirst);
    binding = next;
    if (!sameWorkspace) {
      nextCursor = null;
      update(initialSnapshot);
    }
    if (next !== null) {
      void refresh();
    }
  };

  const heard = (notice: LiveNotice) => {
    if (binding === null) {
      return;
    }
    if (notice["_tag"] === "PinsChanged" && notice.channelId === channelId) {
      void refresh();
    } else if (notice["_tag"] === "SavedItemsChanged" && snapshot.status === "ready") {
      void refresh();
    }
  };

  const marked = (mark: SavedMark) => {
    if (mark.channelId !== channelId) {
      return;
    }
    if (
      snapshot.items.some((item) => item.id === mark.messageId && item.isSaved !== mark.isSaved)
    ) {
      update({
        items: snapshot.items.map((item) =>
          item.id === mark.messageId ? { ...item, isSaved: mark.isSaved } : item,
        ),
      });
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

    /** Reads the pins while the sheet shows. */
    start: () => {
      if (detach !== null) {
        return;
      }
      stopMarks = services.savedMarks.subscribe(marked);
      detach = workspace.attach({
        bind,
        heard,
        liveStatus: (status) => {
          const reconnected = status === "connected" && !connected;
          connected = status === "connected";
          if (reconnected && binding !== null && snapshot.status === "ready") {
            void refresh();
          }
        },
      });
    },

    /** Lets go when the sheet closes; the next open reads the pins again. */
    stop: () => {
      detach?.();
      stopMarks?.();
      detach = null;
      stopMarks = null;
      generation += 1;
      binding = null;
      nextCursor = null;
      update(initialSnapshot);
    },

    /** Reads the pins again: Try again. */
    refresh: () => refresh(),

    /** Reads the next page, from where the last one ended. */
    loadMore: async () => {
      const started = generation;
      const bound = binding;
      const cursor = nextCursor;
      if (bound === null || cursor === null || snapshot.loadingMore) {
        return;
      }
      update({ loadingMore: true });
      const result = await api.listChannelPins(bound.token, bound.workspaceId, channelId, {
        limit: pinnedMessagesMaxLimit,
        cursor,
      });
      if (current(started) === null || nextCursor !== cursor) {
        return;
      }
      if (!result.ok) {
        failed(bound, result.error.kind === "unauthorized");
        update({ loadingMore: false, problem: failureSentence(result.error) });
        return;
      }
      nextCursor = result.value.nextCursor;
      const known = new Set(snapshot.items.map(({ id }) => id));
      update({
        loadingMore: false,
        items: [...snapshot.items, ...result.value.items.filter(({ id }) => !known.has(id))],
        totalCount: result.value.totalCount,
        hasMore: nextCursor !== null,
      });
    },

    /** An unpin was answered: its card leaves at once, the count with it. */
    unpinned: (messageId: string, pinnedCount: number) => {
      if (binding === null) {
        return;
      }
      update({
        items: snapshot.items.filter(({ id }) => id !== messageId),
        totalCount: pinnedCount,
      });
    },
  };
};

export type PinsController = ReturnType<typeof createPinsController>;
