import type { QueuedMessage } from "../lib/cacheDb.ts";
import { failureSentence, messageFailureSentence } from "../lib/failureCopy.ts";
import { liveTypingRepeatSeconds, type LiveNotice } from "../lib/liveNotices.ts";
import type { LiveStatus } from "../lib/liveRoom.ts";
import {
  isDroppedMessage,
  type MessageTarget,
  mergeMessages,
  newerCopy,
  stillUnsent,
} from "../lib/messageModel.ts";
import type { ChannelSlackPerson, Message, MessageFile, ThreadPage } from "../lib/wire.ts";
import {
  type ChannelPeople,
  type ChatServices,
  changesSince,
  createChannelPeople,
  createMessageActions,
  maxSeekPages,
  messagesOfRows,
  samePlace,
  saveMessages,
  withSaved,
} from "./chatServices.ts";
import { coalesced } from "./coalesced.ts";
import type { SavedMark } from "./savedMarks.ts";
import {
  type ActionResult,
  type WorkspaceBinding,
  sameBinding,
  switchedProblem,
} from "./workspaceController.ts";

/**
 * One thread on screen: its parent, its replies, whether the person
 * follows it, its own draft, and its replies not yet sent. Bound and
 * checked as the channel controller is (see `channelController.ts`).
 *
 * A parent deleted while its thread has replies stays, as a tombstone:
 * the replies are still read and replied to. A thread that is gone (its
 * parent deleted with no reply left, so the server answers
 * `MessageNotFound`) can take no reply: if the box held a draft then, it
 * is kept as `rescuedDraft`, for Copy, so what the person typed is never
 * lost without a word.
 *
 * Opened at a reply (a search hit), it reads older pages after the newest
 * one until it holds that reply, as the channel controller does; the
 * reply's sequence tells it when it has read back past a reply since
 * deleted.
 */

export interface ThreadChatSnapshot {
  /** `gone` once the thread can no longer be read; `closed` once the account or workspace changed. */
  readonly status: "loading" | "ready" | "gone" | "closed";
  readonly parent: Message | null;
  /** Oldest first. */
  readonly replies: ReadonlyArray<Message>;
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  readonly following: boolean;
  readonly unsent: ReadonlyArray<QueuedMessage>;
  /** The box's draft, or `null` until it was read. */
  readonly draft: string | null;
  /** What the box held when the thread went: shown with Copy and Dismiss until dismissed. */
  readonly rescuedDraft: string | null;
  /** The channel's people, for the `@` picker. */
  readonly people: ChannelPeople | null;
  readonly slackSearch: ReadonlyArray<ChannelSlackPerson>;
  readonly connected: boolean;
  readonly problem: string | null;
  /** The reply (or parent) the screen was opened at, or `null`. */
  readonly target: MessageTarget | null;
}

const initialSnapshot: ThreadChatSnapshot = {
  status: "loading",
  parent: null,
  replies: [],
  hasOlder: false,
  loadingOlder: false,
  following: false,
  unsent: [],
  draft: null,
  rescuedDraft: null,
  people: null,
  slackSearch: [],
  connected: false,
  problem: null,
  target: null,
};

export const createThreadController = (
  services: ChatServices,
  channelId: string,
  parentMessageId: string,
  options: {
    readonly targetMessageId?: string | null;
    /** The target reply's sequence, when known. */
    readonly targetSequence?: number | null;
  } = {},
) => {
  const { api, workspace, queue } = services;
  const targetMessageId = options.targetMessageId ?? null;
  const targetSequence = options.targetSequence ?? null;
  let snapshot: ThreadChatSnapshot = {
    ...initialSnapshot,
    target: targetMessageId === null ? null : { messageId: targetMessageId, status: "seeking" },
  };
  let place: WorkspaceBinding | null = null;
  let binding: WorkspaceBinding | null = null;
  let generation = 0;
  /** Furthest change number for which every channel change up to it has been fetched. */
  let syncedChange = 0;
  /** Whether the first newest-page fetch has baselined the thread against the server. */
  let baselined = false;
  /** Whether a change notice arrived while `loadLatest` was still establishing the baseline. */
  let pendingChanges = false;
  /** Messages confirmed deleted (with their deletion change), so delayed pages never restore them. */
  const dropped = new Map<string, number>();
  let typingSentAt = Number.NEGATIVE_INFINITY;
  let typingSent = false;
  /** The older page on its way, for the generation that asked: a second ask waits for it. */
  let olderLoad: { readonly started: number; readonly done: Promise<void> } | null = null;
  /** The generation whose seek for the target is running, so a second one never starts. */
  let seekingIn: number | null = null;
  let detach: (() => void) | null = null;
  let stopMarks: (() => void) | null = null;
  let stopQueue: (() => void) | null = null;
  let stopSent: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const update = (change: Partial<ThreadChatSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) {
      listener();
    }
  };

  const current = (started: number) => (started === generation ? binding : null);

  const placeOf = (bound: WorkspaceBinding) => ({
    accountId: bound.accountId,
    workspaceId: bound.workspaceId,
    channelId,
  });

  const draftPlace = (bound: WorkspaceBinding) => ({ ...placeOf(bound), parentMessageId });

  const isReplyHere = (message: Message) => message.reply?.parentMessageId === parentMessageId;

  const unsentOf = (entries: ReadonlyArray<QueuedMessage>, replies: ReadonlyArray<Message>) =>
    stillUnsent(
      entries.filter(
        (entry) => entry.channelId === channelId && entry.parentMessageId === parentMessageId,
      ),
      replies,
    );

  /**
   * The thread went: nothing more can be replied. A draft in the box is
   * kept aside, so the person can copy it.
   */
  const threadGone = () => {
    const draft = snapshot.draft ?? "";
    update({
      status: "gone",
      problem: null,
      rescuedDraft: draft.trim() === "" ? snapshot.rescuedDraft : draft,
      draft: "",
    });
  };

  /** Shows `parent` and `replies`, and whether the person follows the thread now. */
  const show = (parent: Message | null, replies: ReadonlyArray<Message>) => {
    if (parent !== null && isDroppedMessage(parent)) {
      threadGone();
      return;
    }
    update({
      parent,
      replies,
      following: parent?.thread?.following ?? snapshot.following,
      unsent: unsentOf(queue.getSnapshot().entries, replies),
    });
  };

  const noteDropped = (messages: ReadonlyArray<Message>) => {
    for (const message of messages) {
      if (isDroppedMessage(message)) {
        dropped.set(message.id, Math.max(dropped.get(message.id) ?? 0, message.change ?? 0));
      }
    }
  };

  /** Reads the server's messages into the thread and saves only accepted copies to the cache. */
  const apply = (started: number, messages: ReadonlyArray<Message>) => {
    const bound = current(started);
    if (bound === null) {
      return;
    }
    noteDropped(messages);
    let parent = snapshot.parent;
    for (const message of messages) {
      if (message.id === parentMessageId) {
        parent = parent === null ? message : newerCopy(parent, message);
      }
    }
    const replies = mergeMessages(
      snapshot.replies,
      messages.filter((message) => message.id !== parentMessageId),
      isReplyHere,
      dropped,
    );
    // A reply carries its parent's newest summary.
    const withSummary =
      parent === null
        ? parent
        : (mergeMessages([parent], messages.filter(isReplyHere), () => false, dropped)[0] ??
          parent);
    show(withSummary, replies);
    const acceptedById = new Map<string, Message>([
      ...(withSummary === null ? [] : ([[withSummary.id, withSummary]] as const)),
      ...replies.map((reply) => [reply.id, reply] as const),
    ]);
    const toSave: Array<Message> = [];
    const seen = new Set<string>();
    for (const message of messages) {
      if (seen.has(message.id)) {
        continue;
      }
      seen.add(message.id);
      if (isDroppedMessage(message)) {
        toSave.push(message);
      } else {
        const accepted = acceptedById.get(message.id);
        if (accepted !== undefined) {
          toSave.push(accepted);
        }
      }
    }
    if (withSummary !== null && !seen.has(withSummary.id) && messages.some(isReplyHere)) {
      toSave.push(withSummary);
    }
    void saveMessages(services.cache(), placeOf(bound), toSave);
  };

  const markSeen = async () => {
    const started = generation;
    const bound = binding;
    const thread = snapshot.parent?.thread;
    if (bound === null || thread === null || thread === undefined) {
      return;
    }
    if ((thread.lastSeenSequence ?? 0) >= thread.lastReplySequence) {
      return;
    }
    const result = await api.markThreadRead(
      bound.token,
      bound.workspaceId,
      channelId,
      parentMessageId,
      thread.lastReplySequence,
    );
    const parent = snapshot.parent;
    if (current(started) === null || !result.ok || parent === null || parent.thread === null) {
      return;
    }
    const seen = Math.max(parent.thread.lastSeenSequence ?? 0, result.value.lastSeenSequence);
    update({ parent: { ...parent, thread: { ...parent.thread, lastSeenSequence: seen } } });
  };

  const readPage = (started: number, page: ThreadPage, replace: boolean) => {
    if (replace) {
      const first = page.replies[0]?.sequence ?? Number.POSITIVE_INFINITY;
      const last = Math.max(
        page.parent.thread?.lastReplySequence ?? 0,
        page.replies.at(-1)?.sequence ?? 0,
      );
      const pageIds = new Set(page.replies.map(({ id }) => id));
      const gone = snapshot.replies
        .filter(
          (reply) => reply.sequence >= first && reply.sequence <= last && !pageIds.has(reply.id),
        )
        .map(({ id }) => id);
      for (const id of gone) {
        dropped.set(id, Math.max(dropped.get(id) ?? 0, page.latestChange ?? 0));
      }
      // On the initial replace after cache hydration, drop older cached replies below the page
      // so syncedChange can baseline directly from `page.latestChange` without a full history scan.
      const keepOlder = baselined;
      const kept = snapshot.replies.filter(
        (reply) =>
          (keepOlder && reply.sequence < first) || reply.sequence > last || pageIds.has(reply.id),
      );
      const hasKeptOlder = kept.some((reply) => reply.sequence < first);
      show(snapshot.parent, kept);
      update({ hasOlder: hasKeptOlder || page.hasMore });
      if (!baselined) {
        syncedChange = Math.max(syncedChange, page.latestChange ?? 0);
        baselined = true;
      } else if (!hasKeptOlder) {
        syncedChange = Math.max(syncedChange, page.latestChange ?? 0);
      }
      const bound = current(started);
      if (bound !== null && gone.length > 0) {
        void saveMessages(services.cache(), placeOf(bound), [], gone);
      }
    }
    apply(started, [page.parent, ...page.replies]);
  };

  /** Ends a seek for the target that is still running. */
  const settleTarget = (status: MessageTarget["status"]) => {
    const target = snapshot.target;
    if (target !== null && target.status === "seeking") {
      update({ target: { ...target, status } });
    }
  };

  /** Reads the replies before the oldest one held. */
  const readOlder = async (started: number, bound: WorkspaceBinding, oldest: number) => {
    update({ loadingOlder: true });
    const result = await api.listReplies(
      bound.token,
      bound.workspaceId,
      channelId,
      parentMessageId,
      { before: oldest },
    );
    if (current(started) === null) {
      return;
    }
    if (!result.ok) {
      update({ loadingOlder: false, problem: failureSentence(result.error) });
      return;
    }
    update({ loadingOlder: false, hasOlder: result.value.hasMore });
    readPage(started, result.value, false);
  };

  const loadOlder = (): Promise<void> => {
    const started = generation;
    if (olderLoad !== null && olderLoad.started === started) {
      return olderLoad.done;
    }
    const bound = binding;
    const oldest = snapshot.replies[0]?.sequence;
    if (bound === null || !snapshot.hasOlder || oldest === undefined) {
      return Promise.resolve();
    }
    const done = readOlder(started, bound, oldest).finally(() => {
      if (olderLoad?.done === done) {
        olderLoad = null;
      }
    });
    olderLoad = { started, done };
    return done;
  };

  /** Whether the target is held: the parent, or a reply. */
  const holdsTarget = (messageId: string) =>
    messageId === parentMessageId
      ? snapshot.parent !== null
      : snapshot.replies.some(({ id }) => id === messageId);

  /**
   * Reads older replies until the target is held, the replies held reach
   * back past its sequence (it was deleted), every page is read, or
   * {@link maxSeekPages} were read; a page that cannot be read ends it.
   */
  const seekTarget = async (started: number) => {
    if (seekingIn === started) {
      return;
    }
    seekingIn = started;
    try {
      for (let pages = 0; ; pages += 1) {
        const target = snapshot.target;
        if (current(started) === null || target === null || target.status !== "seeking") {
          return;
        }
        if (snapshot.status === "gone") {
          settleTarget("missing");
          return;
        }
        if (holdsTarget(target.messageId)) {
          settleTarget("found");
          return;
        }
        const oldest = snapshot.replies[0]?.sequence;
        if (
          !snapshot.hasOlder ||
          target.messageId === parentMessageId ||
          (targetSequence !== null && oldest !== undefined && oldest <= targetSequence)
        ) {
          settleTarget("missing");
          return;
        }
        if (pages === maxSeekPages) {
          settleTarget("far");
          return;
        }
        await loadOlder();
        if (current(started) === null) {
          return;
        }
        if (snapshot.hasOlder && snapshot.replies[0]?.sequence === oldest) {
          settleTarget("failed");
          return;
        }
      }
    } finally {
      if (seekingIn === started) {
        seekingIn = null;
      }
    }
  };

  /** The parent and the newest replies. */
  const loadLatest = async () => {
    const started = generation;
    const bound = binding;
    if (bound === null || snapshot.status === "gone") {
      return;
    }
    const result = await api.listReplies(
      bound.token,
      bound.workspaceId,
      channelId,
      parentMessageId,
    );
    if (current(started) === null) {
      return;
    }
    if (!result.ok) {
      const { error } = result;
      if (error.kind === "unauthorized") {
        services.onSessionEnded(bound.accountId);
      }
      if (
        error.kind === "refused" &&
        (error.tag === "MessageNotFound" || error.tag === "ChannelNotFound")
      ) {
        threadGone();
        settleTarget("missing");
      } else {
        update({ status: "ready", problem: failureSentence(error) });
        settleTarget("failed");
      }
      return;
    }
    update({ status: "ready", problem: null });
    readPage(started, result.value, true);
    void seekTarget(started);
    if (pendingChanges) {
      pendingChanges = false;
      void readChanges();
    }
    if (snapshot.status === "ready") {
      await markSeen();
    }
  };

  const loadChanges = async () => {
    const started = generation;
    const bound = binding;
    if (bound === null || snapshot.status === "gone") {
      return;
    }
    if (!baselined) {
      pendingChanges = true;
      return;
    }
    pendingChanges = false;
    const result = await changesSince(api, bound, channelId, syncedChange);
    if (current(started) === null) {
      return;
    }
    if (!result.ok) {
      pendingChanges = true;
      return;
    }
    syncedChange = Math.max(syncedChange, result.value.latest);
    const heldReplyIds = new Set(snapshot.replies.map(({ id }) => id));
    // Deleted replies arrive with `reply: null`, so match held reply IDs too.
    const mine = result.value.messages.filter(
      (message) =>
        message.id === parentMessageId || isReplyHere(message) || heldReplyIds.has(message.id),
    );
    apply(started, mine);
    if (result.value.hasMore) {
      void readChanges();
    }
  };

  let refreshLatest = coalesced(loadLatest);
  let readChanges = coalesced(loadChanges);

  const hydrate = async (started: number, bound: WorkspaceBinding) => {
    const cache = services.cache();
    if (cache === null) {
      update({ draft: "" });
      return;
    }
    const [parentRow, rows, draft] = await Promise.all([
      cache.getMessage(bound.accountId, parentMessageId).catch(() => undefined),
      cache.listReplies(placeOf(bound), parentMessageId).catch(() => []),
      cache.getDraft(draftPlace(bound)).catch(() => undefined),
    ]);
    if (current(started) === null) {
      return;
    }
    const [parent] = parentRow === undefined ? [] : messagesOfRows([parentRow]);
    if (snapshot.status === "loading" && parent !== undefined && parent.channelId === channelId) {
      show(
        parent,
        messagesOfRows(rows).filter((reply) => !isDroppedMessage(reply)),
      );
      update({ status: "ready" });
    }
    update({ draft: snapshot.draft ?? draft ?? "" });
  };

  const stopTyping = () => {
    if (typingSent) {
      typingSent = false;
      workspace.sendLive({ _tag: "ThreadTyping", channelId, parentMessageId, typing: false });
    }
  };

  const findMessage = (messageId: string) =>
    messageId === parentMessageId
      ? (snapshot.parent ?? undefined)
      : snapshot.replies.find(({ id }) => id === messageId);

  const people = createChannelPeople({
    services,
    channelId,
    bound: () => (binding === null ? null : { binding, started: generation }),
    isCurrent: (started) => current(started) !== null,
    people: () => snapshot.people,
    show: (change) => update(change),
  });

  const actions = createMessageActions({
    services,
    channelId,
    bound: () => (binding === null ? null : { binding, started: generation }),
    isCurrent: (started) => current(started) !== null,
    find: findMessage,
    apply: (messages) => apply(generation, messages),
    showLocal: (message) => {
      if (message.id === parentMessageId) {
        show(message, snapshot.replies);
      } else {
        show(
          snapshot.parent,
          snapshot.replies.map((reply) => (reply.id === message.id ? message : reply)),
        );
      }
    },
    resync: () => {
      void readChanges();
    },
  });

  /** A save or unsave of the parent or a reply, from any screen: shown on the copy held. */
  const marked = (mark: SavedMark) => {
    if (mark.channelId !== channelId || binding === null) {
      return;
    }
    const held = findMessage(mark.messageId);
    if (held === undefined || (held.isSaved === true) === mark.isSaved) {
      return;
    }
    const next = withSaved(held, mark.isSaved);
    if (held.id === parentMessageId) {
      show(next, snapshot.replies);
    } else {
      show(
        snapshot.parent,
        snapshot.replies.map((reply) => (reply.id === held.id ? next : reply)),
      );
    }
  };

  /**
   * Re-reads the parent and every held reply's page for the reader's saved
   * marks so changes from another device reach scrolled-back replies too.
   */
  const loadSaved = async () => {
    const started = generation;
    const bound = binding;
    if (bound === null || snapshot.status !== "ready") {
      return;
    }
    const oldest = snapshot.replies[0]?.sequence;
    let before: number | undefined = undefined;
    while (true) {
      const result = await api.listReplies(
        bound.token,
        bound.workspaceId,
        channelId,
        parentMessageId,
        before === undefined ? {} : { before },
      );
      if (current(started) === null || !result.ok) {
        return;
      }
      const page = result.value;
      apply(started, before === undefined ? [page.parent, ...page.replies] : page.replies);
      const firstSequence = page.replies[0]?.sequence;
      if (
        oldest === undefined ||
        !page.hasMore ||
        firstSequence === undefined ||
        (before !== undefined && firstSequence >= before) ||
        firstSequence <= oldest
      ) {
        return;
      }
      before = firstSequence;
    }
  };

  let readSaved = coalesced(loadSaved);

  const heard = (notice: LiveNotice) => {
    // A save takes no `change`: another device's reaches the thread by reading held pages again.
    if (notice["_tag"] === "SavedItemsChanged") {
      if (binding !== null && snapshot.status === "ready") {
        void readSaved();
      }
      return;
    }
    if (!("channelId" in notice) || notice.channelId !== channelId || binding === null) {
      return;
    }
    switch (notice["_tag"]) {
      case "ChannelMessage":
        if (notice.isReply !== false) {
          void refreshLatest();
        }
        return;
      case "MessagesChanged":
        void readChanges();
        return;
      case "ThreadFollow":
        if (notice.parentMessageId === parentMessageId) {
          void refreshLatest();
        }
        return;
      default:
        return;
    }
  };

  const liveStatus = (status: LiveStatus) => {
    const reconnected = status === "connected" && !snapshot.connected;
    update({ connected: status === "connected" });
    if (reconnected && binding !== null && snapshot.status === "ready") {
      void refreshLatest().then(() => readChanges());
    }
  };

  const bind = (next: WorkspaceBinding | null) => {
    if (sameBinding(binding, next)) {
      return;
    }
    generation += 1;
    const started = generation;
    baselined = false;
    pendingChanges = false;
    refreshLatest = coalesced(loadLatest);
    readChanges = coalesced(loadChanges);
    readSaved = coalesced(loadSaved);
    if (snapshot.loadingOlder) {
      update({ loadingOlder: false });
    }
    if (binding !== null) {
      workspace.stopViewing(channelId);
    }
    binding = next;
    if (next === null) {
      return;
    }
    // Closed for good: the screen goes back, and never shows another place's messages.
    if (snapshot.status === "closed" || !samePlace(place, next)) {
      binding = null;
      update({ ...initialSnapshot, status: "closed", draft: "" });
      return;
    }
    place = next;
    // A thread of a public channel the person is not in hears its replies only while viewed.
    workspace.setViewing(channelId);
    void hydrate(started, next).then(async () => {
      if (current(started) !== null) {
        await Promise.all([refreshLatest(), people.load()]);
      }
    });
  };

  const saveDraftText = async (text: string) => {
    const bound = binding;
    if (bound !== null) {
      await services
        .cache()
        ?.saveDraft(draftPlace(bound), text, services.now())
        .catch(() => undefined);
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
      if (detach !== null) {
        return;
      }
      stopQueue = queue.subscribe(() => {
        update({ unsent: unsentOf(queue.getSnapshot().entries, snapshot.replies) });
      });
      stopSent = queue.onSent(({ message }) => {
        if (message.channelId === channelId && isReplyHere(message) && binding !== null) {
          apply(generation, [message]);
        }
      });
      stopMarks = services.savedMarks.subscribe(marked);
      detach = workspace.attach({ bind, heard, liveStatus });
      void queue.flush();
    },

    stop: () => {
      stopTyping();
      if (binding !== null) {
        workspace.stopViewing(channelId);
      }
      detach?.();
      stopMarks?.();
      stopMarks = null;
      stopQueue?.();
      stopSent?.();
      detach = null;
      stopQueue = null;
      stopSent = null;
      generation += 1;
      binding = null;
    },

    loadOlder,

    refresh: async () => {
      const target = snapshot.target;
      if (target !== null && target.status === "failed") {
        update({ target: { ...target, status: "seeking" } });
      }
      await refreshLatest();
      await readChanges();
    },

    saveDraft: async (text: string) => {
      if (snapshot.status === "closed") {
        return;
      }
      if (snapshot.status === "gone") {
        // A debounced composer flush on unmount can arrive right after `threadGone()`
        // removes the composer: promote those final characters into the rescue copy.
        if (text.trim() !== "") {
          update({ rescuedDraft: text });
          await saveDraftText(text);
        }
        return;
      }
      update({ draft: text });
      if (text.trim() === "") {
        stopTyping();
      } else if (services.now() - typingSentAt >= liveTypingRepeatSeconds * 1000) {
        if (
          workspace.sendLive({ _tag: "ThreadTyping", channelId, parentMessageId, typing: true })
        ) {
          typingSent = true;
          typingSentAt = services.now();
        }
      }
      await saveDraftText(text);
    },

    /**
     * Sends a reply (as sent: tokens included) with its completed `files`,
     * also to the channel with `alsoInChannel`. With files the text may be empty.
     */
    reply: async (
      text: string,
      alsoInChannel: boolean,
      files: ReadonlyArray<MessageFile> = [],
    ): Promise<ActionResult> => {
      if (snapshot.status === "gone") {
        return { ok: false, problem: "This thread isn't available any more." };
      }
      stopTyping();
      const draftBefore = snapshot.draft;
      const result = await queue.enqueue({
        channelId,
        text,
        parentMessageId,
        alsoInChannel,
        files,
      });
      if (!result.ok) {
        return result;
      }
      if (snapshot.draft === draftBefore) {
        update({ draft: "" });
        await saveDraftText("");
      }
      return { ok: true, value: undefined };
    },

    /** Follows the thread, or stops following it. */
    toggleFollow: async (): Promise<ActionResult> => {
      const started = generation;
      const bound = binding;
      if (bound === null || snapshot.status !== "ready") {
        return { ok: false, problem: "Wait a moment and try again." };
      }
      const following = !snapshot.following;
      update({ following });
      const result = await api.setThreadFollow(
        bound.token,
        bound.workspaceId,
        channelId,
        parentMessageId,
        following,
      );
      if (current(started) === null) {
        return { ok: false, problem: switchedProblem };
      }
      if (!result.ok) {
        update({ following: !following });
        if (result.error.kind === "unauthorized") {
          services.onSessionEnded(bound.accountId);
        }
        return { ok: false, problem: messageFailureSentence(result.error) };
      }
      const parent = snapshot.parent;
      update({
        following: result.value.following,
        ...(parent === null || parent.thread === null
          ? {}
          : {
              parent: {
                ...parent,
                thread: {
                  ...parent.thread,
                  following: result.value.following,
                  lastSeenSequence: result.value.lastSeenSequence,
                },
              },
            }),
      });
      return { ok: true, value: undefined };
    },

    /** Forgets the rescued draft, once the person copied it or let it go. */
    dismissRescue: async () => {
      update({ rescuedDraft: null });
      await saveDraftText("");
    },

    /** Searches a synced channel's Slack-only people for the picker, when it has more than listed. */
    searchSlackPeople: people.search,

    retryUnsent: (clientMessageId: string) => queue.retry(clientMessageId),

    discardUnsent: (clientMessageId: string) => queue.discard(clientMessageId),

    editMessage: actions.editMessage,
    deleteMessage: actions.deleteMessage,
    toggleReaction: actions.toggleReaction,
    retrySlack: actions.retrySlack,
    /** Pins (`true`) or unpins the parent or a reply. */
    setPinned: actions.setPinned,
  };
};
