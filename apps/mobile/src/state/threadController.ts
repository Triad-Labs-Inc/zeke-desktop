import type { QueuedMessage } from "../lib/cacheDb.ts";
import { failureSentence, messageFailureSentence } from "../lib/failureCopy.ts";
import { liveTypingRepeatSeconds, type LiveNotice } from "../lib/liveNotices.ts";
import type { LiveStatus } from "../lib/liveRoom.ts";
import { isDroppedMessage, mergeMessages, newerCopy, stillUnsent } from "../lib/messageModel.ts";
import type { ChannelSlackPerson, Message, ThreadPage } from "../lib/wire.ts";
import {
  type ChannelPeople,
  type ChatServices,
  changesSince,
  createChannelPeople,
  createMessageActions,
  messagesOfRows,
  samePlace,
  saveMessages,
} from "./chatServices.ts";
import { coalesced } from "./coalesced.ts";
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
};

export const createThreadController = (
  services: ChatServices,
  channelId: string,
  parentMessageId: string,
) => {
  const { api, workspace, queue } = services;
  let snapshot: ThreadChatSnapshot = initialSnapshot;
  let place: WorkspaceBinding | null = null;
  let binding: WorkspaceBinding | null = null;
  let generation = 0;
  let latestChange = 0;
  let typingSentAt = Number.NEGATIVE_INFINITY;
  let typingSent = false;
  let detach: (() => void) | null = null;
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

  /** Reads the server's messages into the thread and the cache. */
  const apply = (started: number, messages: ReadonlyArray<Message>) => {
    const bound = current(started);
    if (bound === null) {
      return;
    }
    let parent = snapshot.parent;
    for (const message of messages) {
      latestChange = Math.max(latestChange, message.change ?? 0);
      if (message.id === parentMessageId) {
        parent = parent === null ? message : newerCopy(parent, message);
      }
    }
    const replies = mergeMessages(
      snapshot.replies,
      messages.filter((message) => message.id !== parentMessageId),
      isReplyHere,
    );
    // A reply carries its parent's newest summary.
    const withSummary =
      parent === null
        ? parent
        : (mergeMessages([parent], messages.filter(isReplyHere), () => false)[0] ?? parent);
    show(withSummary, replies);
    void saveMessages(services.cache(), placeOf(bound), messages);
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
    latestChange = Math.max(latestChange, page.latestChange ?? 0);
    if (replace) {
      // Replies outside the page's window stay: older pages already loaded, and
      // newer replies arrived while the page was in flight.
      const first = page.replies[0]?.sequence ?? Number.POSITIVE_INFINITY;
      const last = Math.max(
        page.parent.thread?.lastReplySequence ?? 0,
        page.replies.at(-1)?.sequence ?? 0,
      );
      const pageIds = new Set(page.replies.map(({ id }) => id));
      const kept = snapshot.replies.filter(
        (reply) => reply.sequence < first || reply.sequence > last || pageIds.has(reply.id),
      );
      show(snapshot.parent, kept);
      update({ hasOlder: kept.some((reply) => reply.sequence < first) || page.hasMore });
    }
    apply(started, [page.parent, ...page.replies]);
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
      } else {
        update({ status: "ready", problem: failureSentence(error) });
      }
      return;
    }
    update({ status: "ready", problem: null });
    readPage(started, result.value, true);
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
    const result = await changesSince(api, bound, channelId, latestChange);
    if (current(started) === null || !result.ok) {
      return;
    }
    latestChange = Math.max(latestChange, result.value.latest);
    const mine = result.value.messages.filter(
      (message) => message.id === parentMessageId || isReplyHere(message),
    );
    apply(started, mine);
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

  const heard = (notice: LiveNotice) => {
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
    refreshLatest = coalesced(loadLatest);
    readChanges = coalesced(loadChanges);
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
      detach = workspace.attach({ bind, heard, liveStatus });
      void queue.flush();
    },

    stop: () => {
      stopTyping();
      if (binding !== null) {
        workspace.stopViewing(channelId);
      }
      detach?.();
      stopQueue?.();
      stopSent?.();
      detach = null;
      stopQueue = null;
      stopSent = null;
      generation += 1;
      binding = null;
    },

    loadOlder: async () => {
      const started = generation;
      const bound = binding;
      const oldest = snapshot.replies[0]?.sequence;
      if (bound === null || snapshot.loadingOlder || !snapshot.hasOlder || oldest === undefined) {
        return;
      }
      update({ loadingOlder: true });
      const result = await api.listReplies(
        bound.token,
        bound.workspaceId,
        channelId,
        parentMessageId,
        {
          before: oldest,
        },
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
    },

    refresh: async () => {
      await refreshLatest();
      await readChanges();
    },

    saveDraft: async (text: string) => {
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

    /** Sends a reply (as sent: tokens included), also to the channel with `alsoInChannel`. */
    reply: async (text: string, alsoInChannel: boolean): Promise<ActionResult> => {
      if (snapshot.status === "gone") {
        return { ok: false, problem: "This thread isn't available any more." };
      }
      stopTyping();
      const result = await queue.enqueue({ channelId, text, parentMessageId, alsoInChannel });
      if (!result.ok) {
        return result;
      }
      update({ draft: "" });
      await saveDraftText("");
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
  };
};
