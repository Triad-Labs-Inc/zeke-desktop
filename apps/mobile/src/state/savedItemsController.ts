import { type SavedItemStatus, savedItemsMaxLimit } from "@zeke/shared/savedItemRules";
import { metaKeys } from "../lib/cacheDb.ts";
import type { ApiFailure, SavedItemChange } from "../lib/apiClient.ts";
import { failureSentence, savedFailureSentence } from "../lib/failureCopy.ts";
import type { LiveNotice } from "../lib/liveNotices.ts";
import type { LiveStatus } from "../lib/liveRoom.ts";
import type { SavedItem, SavedItemCounts } from "../lib/wire.ts";
import type { ChatServices } from "./chatServices.ts";
import { coalesced } from "./coalesced.ts";
import {
  type ActionResult,
  type WorkspaceBinding,
  sameBinding,
  switchedProblem,
} from "./workspaceController.ts";

/**
 * The person's saved messages in the workspace they are in: how many are in
 * progress (the number on Home's Saved button), the Saved list while it
 * shows, and every save, unsave and change of a saved item.
 *
 * - Bound with the workspace like the chat controllers; another workspace
 *   or account starts over, and every answer is checked against the
 *   generation it started in (and the list's filter it asked with).
 * - The number is read on each binding, after a reconnect and on each
 *   `SavedItemsChanged`, which the server sends after every change (this
 *   phone's own too) and when a reminder fires. It is kept in the cache, so
 *   Home opened offline still shows the last one.
 * - The list is read only while it shows (`open`), again on each
 *   `SavedItemsChanged`, as many items as were shown (a few pages at most).
 * - A save or unsave shows on every open conversation and thread at once
 *   (`savedMarks`) and on the cached message, whether or not its channel is
 *   open, and is taken back if the server refuses it.
 */

export interface SavedItemsSnapshot {
  readonly status: "idle" | "loading" | "ready";
  /** The list's tab. */
  readonly filter: SavedItemStatus;
  /** The list's Reminders pill: only items with a reminder. */
  readonly remindersOnly: boolean;
  readonly items: ReadonlyArray<SavedItem>;
  /** How many items each tab holds; `null` before the list was read. */
  readonly counts: SavedItemCounts | null;
  /** How many items are in progress. */
  readonly inProgressCount: number;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  /** Why the list could not load, or `null`. */
  readonly problem: string | null;
  /** Why the last change of a saved item failed, or `null`. */
  readonly actionProblem: string | null;
  /** The saved items with a change on its way. */
  readonly busyIds: ReadonlyArray<string>;
}

const initialSnapshot: SavedItemsSnapshot = {
  status: "idle",
  filter: "in_progress",
  remindersOnly: false,
  items: [],
  counts: null,
  inProgressCount: 0,
  hasMore: false,
  loadingMore: false,
  problem: null,
  actionProblem: null,
  busyIds: [],
};

/** The most pages one reading of the list takes again after a change. */
const maxRefreshPages = 4;

/** A message the person saves or unsaves, by its channel. */
export interface SaveTarget {
  readonly channelId: string;
  readonly messageId: string;
  /** Whether it is saved now: a refused save or unsave puts this back. */
  readonly wasSaved: boolean;
}

/** Whether `item` still belongs in a list of `filter` (and only reminders, if asked). */
const belongs = (item: SavedItem, filter: SavedItemStatus, remindersOnly: boolean) =>
  item.status === filter && (!remindersOnly || item.remindAt !== null);

const appended = (loaded: ReadonlyArray<SavedItem>, page: ReadonlyArray<SavedItem>) => {
  const known = new Set(loaded.map(({ id }) => id));
  return [...loaded, ...page.filter(({ id }) => !known.has(id))];
};

export const createSavedItemsController = (services: ChatServices) => {
  const { api, workspace } = services;
  let snapshot: SavedItemsSnapshot = initialSnapshot;
  let binding: WorkspaceBinding | null = null;
  let generation = 0;
  /** Grows with every new filter or pull to refresh: an older list's answer never shows. */
  let listVersion = 0;
  let openCount = 0;
  let nextCursor: string | null = null;
  /** `null` until the room's first status: that one only says where it stands. */
  let connected: boolean | null = null;
  /** Whether the server said the number for the workspace bound now: it wins over the cached one. */
  let countKnown = false;
  let detach: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const update = (change: Partial<SavedItemsSnapshot>) => {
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

  /** The number for `bound`'s workspace now, also kept for the next start offline. */
  const setCount = (bound: WorkspaceBinding, inProgressCount: number) => {
    countKnown = true;
    if (snapshot.inProgressCount !== inProgressCount) {
      update({ inProgressCount });
    }
    void services
      .cache()
      ?.setMeta(
        bound.accountId,
        metaKeys.savedInProgress(bound.workspaceId),
        String(inProgressCount),
      )
      .catch(() => undefined);
  };

  /** Shows the number this phone last knew, until the server says. */
  const loadCachedCount = async () => {
    const started = generation;
    const bound = binding;
    if (bound === null) {
      return;
    }
    const kept = await services
      .cache()
      ?.getMeta(bound.accountId, metaKeys.savedInProgress(bound.workspaceId))
      .catch(() => undefined);
    const count = Number(kept ?? 0);
    if (current(started) !== null && !countKnown && Number.isSafeInteger(count) && count > 0) {
      update({ inProgressCount: count });
    }
  };

  const loadCount = async () => {
    const started = generation;
    const bound = binding;
    if (bound === null) {
      return;
    }
    const result = await api.savedItemsDueCount(bound.token, bound.workspaceId);
    if (current(started) === null) {
      return;
    }
    if (result.ok) {
      setCount(bound, result.value.inProgressCount);
    } else {
      failed(bound, result.error);
    }
  };

  /** Reads the list again: as many items as were shown, up to {@link maxRefreshPages} pages. */
  const loadList = async () => {
    const started = generation;
    const version = listVersion;
    const bound = binding;
    if (bound === null || openCount === 0) {
      return;
    }
    const { filter, remindersOnly } = snapshot;
    const wanted = Math.max(snapshot.items.length, 1);
    let items: ReadonlyArray<SavedItem> = [];
    let cursor: string | null = null;
    let counts: SavedItemCounts | null = null;
    for (let page = 0; page < maxRefreshPages; page += 1) {
      const result = await api.listSavedItems(bound.token, bound.workspaceId, {
        status: filter,
        remindersOnly,
        limit: savedItemsMaxLimit,
        ...(cursor === null ? {} : { cursor }),
      });
      if (current(started) === null || version !== listVersion) {
        return;
      }
      if (!result.ok) {
        failed(bound, result.error);
        update({ status: "ready", loadingMore: false, problem: failureSentence(result.error) });
        return;
      }
      items = appended(items, result.value.items);
      counts = result.value.counts;
      cursor = result.value.nextCursor;
      if (cursor === null || items.length >= wanted) {
        break;
      }
    }
    nextCursor = cursor;
    if (counts !== null) {
      setCount(bound, counts.inProgress);
    }
    update({
      status: "ready",
      items,
      ...(counts === null ? {} : { counts }),
      hasMore: cursor !== null,
      loadingMore: false,
      problem: null,
    });
  };

  let refreshList = coalesced(loadList);
  let refreshCount = coalesced(loadCount);

  /** After a change: the room's `SavedItemsChanged` reads both again; without the room, ask now. */
  const afterChange = () => {
    if (connected !== true) {
      void refreshList();
      void refreshCount();
    }
  };

  /** Shows a save or unsave on every open screen and on the cached message. */
  const mark = (
    bound: WorkspaceBinding,
    channelId: string,
    messageId: string,
    isSaved: boolean,
  ) => {
    services.savedMarks.publish({ channelId, messageId, isSaved });
    void services
      .cache()
      ?.setMessageSaved(bound.accountId, messageId, isSaved)
      .catch(() => false);
  };

  const setBusy = (id: string, busy: boolean) => {
    const others = snapshot.busyIds.filter((each) => each !== id);
    update({ busyIds: busy ? [...others, id] : others });
  };

  const bind = (next: WorkspaceBinding | null) => {
    if (sameBinding(binding, next)) {
      return;
    }
    const sameWorkspace =
      binding !== null &&
      next !== null &&
      binding.accountId === next.accountId &&
      binding.workspaceId === next.workspaceId;
    const keepFilter = binding !== null && next !== null && binding.accountId === next.accountId;
    generation += 1;
    refreshList = coalesced(loadList);
    refreshCount = coalesced(loadCount);
    binding = next;
    if (!sameWorkspace) {
      countKnown = false;
      nextCursor = null;
      update({
        ...initialSnapshot,
        filter: keepFilter ? snapshot.filter : initialSnapshot.filter,
        remindersOnly: keepFilter ? snapshot.remindersOnly : initialSnapshot.remindersOnly,
        status: openCount > 0 && next !== null ? "loading" : "idle",
      });
    }
    if (next !== null) {
      if (!sameWorkspace) {
        void loadCachedCount();
      }
      void refreshCount();
      void refreshList();
    }
  };

  const heard = (notice: LiveNotice) => {
    if (binding === null || notice["_tag"] !== "SavedItemsChanged") {
      return;
    }
    void refreshCount();
    void refreshList();
  };

  const liveStatus = (status: LiveStatus) => {
    const reconnected = status === "connected" && connected === false;
    connected = status === "connected";
    if (reconnected && binding !== null) {
      void refreshCount();
      void refreshList();
    }
  };

  /** Starts a new reading of the list for its filter: what was shown goes. */
  const restartList = () => {
    listVersion += 1;
    nextCursor = null;
    update({
      items: [],
      hasMore: false,
      loadingMore: false,
      problem: null,
      actionProblem: null,
      status: "loading",
    });
    refreshList = coalesced(loadList);
    void refreshList();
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

    /** The Saved list shows: it is read, and kept up to date until the answer is called. */
    open: () => {
      openCount += 1;
      if (openCount === 1 && binding !== null) {
        if (snapshot.status === "idle") {
          update({ status: "loading" });
        }
        void refreshList();
      }
      let closed = false;
      return () => {
        if (!closed) {
          closed = true;
          openCount = Math.max(0, openCount - 1);
        }
      };
    },

    /** The list's tab. */
    setFilter: (filter: SavedItemStatus) => {
      if (filter !== snapshot.filter) {
        update({ filter });
        restartList();
      }
    },

    /** The list's Reminders pill. */
    setRemindersOnly: (remindersOnly: boolean) => {
      if (remindersOnly !== snapshot.remindersOnly) {
        update({ remindersOnly });
        restartList();
      }
    },

    /** Reads the list again from its top: pull to refresh, or Try again. */
    refresh: async () => {
      listVersion += 1;
      if (snapshot.loadingMore) {
        update({ loadingMore: false });
      }
      refreshList = coalesced(loadList);
      await Promise.all([refreshList(), refreshCount()]);
    },

    /** Reads the next page, from where the last one ended. */
    loadMore: async () => {
      const started = generation;
      const version = listVersion;
      const bound = binding;
      const cursor = nextCursor;
      if (bound === null || cursor === null || snapshot.loadingMore) {
        return;
      }
      update({ loadingMore: true });
      const result = await api.listSavedItems(bound.token, bound.workspaceId, {
        status: snapshot.filter,
        remindersOnly: snapshot.remindersOnly,
        limit: savedItemsMaxLimit,
        cursor,
      });
      if (current(started) === null || version !== listVersion || nextCursor !== cursor) {
        return;
      }
      if (!result.ok) {
        failed(bound, result.error);
        update({ loadingMore: false, problem: failureSentence(result.error) });
        return;
      }
      nextCursor = result.value.nextCursor;
      setCount(bound, result.value.counts.inProgress);
      update({
        loadingMore: false,
        items: appended(snapshot.items, result.value.items),
        counts: result.value.counts,
        hasMore: nextCursor !== null,
        problem: null,
      });
    },

    /** Saves a message (again, back in progress), with a reminder or none. */
    saveMessage: async (
      target: SaveTarget,
      remindAt: string | null = null,
    ): Promise<ActionResult<SavedItem>> => {
      const started = generation;
      const bound = binding;
      if (bound === null) {
        return { ok: false, problem: switchedProblem };
      }
      mark(bound, target.channelId, target.messageId, true);
      const result = await api.saveMessage(
        bound.token,
        bound.workspaceId,
        target.channelId,
        target.messageId,
        remindAt,
      );
      if (current(started) === null) {
        return { ok: false, problem: switchedProblem };
      }
      if (!result.ok) {
        mark(bound, target.channelId, target.messageId, target.wasSaved);
        failed(bound, result.error);
        return { ok: false, problem: savedFailureSentence(result.error) };
      }
      const saved = result.value;
      // Re-publish on success so any concurrent in-flight message fetch at the
      // same `change` cannot leave a stale `isSaved = false` in memory or SQLite.
      mark(bound, target.channelId, target.messageId, true);
      if (snapshot.items.some(({ id }) => id === saved.id)) {
        update({
          items: belongs(saved, snapshot.filter, snapshot.remindersOnly)
            ? snapshot.items.map((item) => (item.id === saved.id ? saved : item))
            : snapshot.items.filter(({ id }) => id !== saved.id),
        });
      }
      afterChange();
      return { ok: true, value: saved };
    },

    /** Unsaves a message: it leaves the list and every screen at once. */
    unsaveMessage: async (target: SaveTarget): Promise<ActionResult> => {
      const started = generation;
      const bound = binding;
      if (bound === null) {
        return { ok: false, problem: switchedProblem };
      }
      mark(bound, target.channelId, target.messageId, false);
      const result = await api.unsaveMessage(
        bound.token,
        bound.workspaceId,
        target.channelId,
        target.messageId,
      );
      if (current(started) === null) {
        return { ok: false, problem: switchedProblem };
      }
      if (!result.ok) {
        mark(bound, target.channelId, target.messageId, target.wasSaved);
        failed(bound, result.error);
        return { ok: false, problem: savedFailureSentence(result.error) };
      }
      mark(bound, target.channelId, target.messageId, false);
      setCount(bound, result.value.inProgressCount);
      update({
        items: snapshot.items.filter(({ messageId }) => messageId !== target.messageId),
      });
      afterChange();
      return { ok: true, value: undefined };
    },

    /**
     * Changes a saved item's status (Complete, Archive, back in progress) or its
     * reminder (Remind, Snooze, Clear). An item that no longer belongs to
     * the tab leaves it; a refusal says why, above the list, and whether the
     * item is `gone`, so the Inbox lets it go too.
     */
    updateItem: async (
      item: Pick<SavedItem, "id">,
      change: SavedItemChange,
    ): Promise<ActionResult & { readonly gone?: boolean }> => {
      const started = generation;
      const bound = binding;
      if (bound === null || snapshot.busyIds.includes(item.id)) {
        return { ok: false, problem: bound === null ? switchedProblem : "Wait a moment." };
      }
      setBusy(item.id, true);
      const result = await api.updateSavedItem(bound.token, bound.workspaceId, item.id, change);
      if (current(started) === null) {
        return { ok: false, problem: switchedProblem };
      }
      setBusy(item.id, false);
      if (!result.ok) {
        failed(bound, result.error);
        const problem = savedFailureSentence(result.error);
        const gone = result.error.kind === "refused" && result.error.tag === "SavedItemNotFound";
        update({
          actionProblem: problem,
          ...(gone ? { items: snapshot.items.filter(({ id }) => id !== item.id) } : {}),
        });
        return { ok: false, problem, gone };
      }
      const changed = result.value;
      update({
        actionProblem: null,
        items: belongs(changed, snapshot.filter, snapshot.remindersOnly)
          ? snapshot.items.map((each) => (each.id === changed.id ? changed : each))
          : snapshot.items.filter(({ id }) => id !== changed.id),
      });
      afterChange();
      return { ok: true, value: undefined };
    },

    /** Removes a saved item from the list: its message is no longer saved anywhere. */
    removeItem: async (item: SavedItem): Promise<ActionResult> => {
      const started = generation;
      const bound = binding;
      if (bound === null || snapshot.busyIds.includes(item.id)) {
        return { ok: false, problem: bound === null ? switchedProblem : "Wait a moment." };
      }
      setBusy(item.id, true);
      const result = await api.deleteSavedItem(bound.token, bound.workspaceId, item.id);
      if (current(started) === null) {
        return { ok: false, problem: switchedProblem };
      }
      setBusy(item.id, false);
      if (!result.ok) {
        failed(bound, result.error);
        const problem = savedFailureSentence(result.error);
        const gone = result.error.kind === "refused" && result.error.tag === "SavedItemNotFound";
        if (gone) {
          mark(bound, item.channelId, item.messageId, false);
        }
        update({
          actionProblem: problem,
          ...(gone ? { items: snapshot.items.filter(({ id }) => id !== item.id) } : {}),
        });
        return { ok: false, problem };
      }
      mark(bound, item.channelId, item.messageId, false);
      setCount(bound, result.value.inProgressCount);
      update({
        actionProblem: null,
        items: snapshot.items.filter(({ id }) => id !== item.id),
      });
      afterChange();
      return { ok: true, value: undefined };
    },

    /** Takes the change's problem off the screen. */
    dismissProblem: () => {
      update({ actionProblem: null });
    },
  };
};

export type SavedItemsController = ReturnType<typeof createSavedItemsController>;
