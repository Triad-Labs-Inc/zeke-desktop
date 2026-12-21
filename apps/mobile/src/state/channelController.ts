import type { QueuedMessage } from "../lib/cacheDb.ts";
import { failureSentence, messageFailureSentence } from "../lib/failureCopy.ts";
import { liveTypingRepeatSeconds, type LiveNotice } from "../lib/liveNotices.ts";
import type { LiveStatus } from "../lib/liveRoom.ts";
import {
  isDroppedMessage,
  isMainListMessage,
  type MessageTarget,
  mergeMessages,
  stillUnsent,
} from "../lib/messageModel.ts";
import type { Channel, ChannelSlackPerson, Message, MessageFile } from "../lib/wire.ts";
import {
  type ChannelPeople,
  type ChatServices,
  changesSince,
  chatPageSize,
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
 * One channel or conversation on screen: its main list, its draft, its
 * unsent messages, and its people for the `@` picker. Plain TypeScript,
 * driven in Vitest with a fake server and a real SQLite cache.
 *
 * It opens in the account and workspace of its first binding and never
 * shows another's: a binding of another account or workspace closes it
 * (`closed`). Every rebind grows `generation`, and every answer and cache
 * read is checked against the generation it started in.
 *
 * It opens from the cache at once, then reads the newest page by position
 * from the server, which replaces what the cache said; older pages are
 * read by position as the person scrolls up. While it is open, the room's
 * notices for its channel bring the messages after the newest one held
 * (`afterPosition`) and the changed ones (`changedAfter`), and a
 * reconnect does both.
 *
 * Opened at a message (a search hit), it reads older pages after the
 * newest one until it holds that message, the same contiguous pages the
 * person scrolls through, so the cache and the paging never skip a gap.
 */

export interface ChannelChatSnapshot {
  /**
   * `loading` until the cache or the server first answered; `gone` when the
   * channel is no longer one the person can see; `closed` once the
   * account or workspace changed under it.
   */
  readonly status: "loading" | "ready" | "gone" | "closed";
  /** The main list, oldest first. */
  readonly messages: ReadonlyArray<Message>;
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  /** The read position when it opened: the unread line goes after it. `null` for none. */
  readonly unreadAfterSequence: number | null;
  /** The messages written here and not yet saved, oldest first. */
  readonly unsent: ReadonlyArray<QueuedMessage>;
  /** The box's draft, or `null` until it was read. */
  readonly draft: string | null;
  readonly people: ChannelPeople | null;
  /** A live search's Slack-only people, for the picker. */
  readonly slackSearch: ReadonlyArray<ChannelSlackPerson>;
  /** A public channel the person views without being in it, found in Browse's list. */
  readonly viewedChannel: Channel | null;
  readonly joining: boolean;
  /** Whether the room is connected: an unsent message says "Sending…" rather than "Waiting to send". */
  readonly connected: boolean;
  readonly problem: string | null;
  /** The message the screen was opened at, or `null`. */
  readonly target: MessageTarget | null;
}

const initialSnapshot: ChannelChatSnapshot = {
  status: "loading",
  messages: [],
  hasOlder: false,
  loadingOlder: false,
  unreadAfterSequence: null,
  unsent: [],
  draft: null,
  people: null,
  slackSearch: [],
  viewedChannel: null,
  joining: false,
  connected: false,
  problem: null,
  target: null,
};

/** How many cached rows the screen opens with: replies among them are left out of the main list. */
const cachedRowsOnOpen = 200;

/** How many pages after the newest one held a catch-up reads before it reads the newest page instead. */
const maxCatchUpPages = 5;

export const createChannelController = (
  services: ChatServices,
  channelId: string,
  options: { readonly targetMessageId?: string | null } = {},
) => {
  const { api, workspace, queue } = services;
  const targetMessageId = options.targetMessageId ?? null;
  let snapshot: ChannelChatSnapshot = {
    ...initialSnapshot,
    target: targetMessageId === null ? null : { messageId: targetMessageId, status: "seeking" },
  };
  /** The account and workspace it opened in, fixed by its first binding. */
  let place: WorkspaceBinding | null = null;
  let binding: WorkspaceBinding | null = null;
  let generation = 0;
  /** Furthest change number for which every channel change up to it has been fetched. */
  let syncedChange = 0;
  /** Whether `loadLatest` has established the change baseline for this binding. */
  let baselined = false;
  /** Whether a change notice arrived while `loadLatest` was still establishing the baseline. */
  let pendingChanges = false;
  /** Furthest position for which every channel message up to it has been fetched contiguously. */
  let catchUpPosition = 0;
  /** Messages confirmed deleted (with their deletion change), so delayed pages never restore them. */
  const dropped = new Map<string, number>();
  /** The largest sequence this phone told the server it read. */
  let markedRead = 0;
  /** Whether the channel screen is currently focused; read marks wait while a thread covers it. */
  let focused = true;
  /** Whether the screen shows its messages rather than its Docs tab; read marks wait while it does not. */
  let messagesVisible = true;
  /** Marked unread from a message: no read position moves until the person sends or opens it again. */
  let holdRead = false;
  let joined = false;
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

  const update = (change: Partial<ChannelChatSnapshot>) => {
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

  /** Where the channel is in the person's lists: a channel they are in, or a conversation. */
  const listed = () => {
    const lists = workspace.getSnapshot();
    const channel = lists.channels.find(({ id }) => id === channelId);
    const conversation = [...lists.conversations, ...lists.hiddenConversations].find(
      ({ id }) => id === channelId,
    );
    return { channel, conversation };
  };

  /** Whether the person is in the channel, so it has a read position and takes their posts. */
  const isMember = () => {
    const { channel, conversation } = listed();
    return (
      joined ||
      conversation !== undefined ||
      (channel !== undefined && channel.isInChannel !== false)
    );
  };

  const unsentOf = (entries: ReadonlyArray<QueuedMessage>, messages: ReadonlyArray<Message>) =>
    stillUnsent(
      entries.filter((entry) => entry.channelId === channelId && entry.parentMessageId === null),
      messages,
    );

  const setMessages = (messages: ReadonlyArray<Message>) => {
    update({ messages, unsent: unsentOf(queue.getSnapshot().entries, messages) });
  };

  const noteDropped = (messages: ReadonlyArray<Message>) => {
    for (const message of messages) {
      if (isDroppedMessage(message)) {
        dropped.set(message.id, Math.max(dropped.get(message.id) ?? 0, message.change ?? 0));
      }
    }
  };

  /** Reads the server's messages into the main list and saves only accepted copies to the cache. */
  const apply = (started: number, messages: ReadonlyArray<Message>) => {
    const bound = current(started);
    if (bound === null) {
      return;
    }
    noteDropped(messages);
    const next = mergeMessages(snapshot.messages, messages, isMainListMessage, dropped);
    setMessages(next);
    const acceptedById = new Map(next.map((message) => [message.id, message]));
    const toSave: Array<Message> = [];
    const seen = new Set<string>();
    const include = (message: Message) => {
      if (!seen.has(message.id)) {
        seen.add(message.id);
        toSave.push(message);
      }
    };
    for (const message of messages) {
      if (isDroppedMessage(message)) {
        include(message);
      } else {
        const accepted = acceptedById.get(message.id);
        if (accepted !== undefined) {
          include(accepted);
        } else {
          const droppedAt = dropped.get(message.id);
          if (droppedAt === undefined || (message.change ?? 0) > droppedAt) {
            // Plain replies or edits to rows outside the held window still update the cache.
            include(message);
          }
        }
      }
      const parentId = message.reply?.parentMessageId;
      const parent = parentId === undefined ? undefined : acceptedById.get(parentId);
      if (parent !== undefined) {
        include(parent);
      }
    }
    void saveMessages(services.cache(), placeOf(bound), toSave);
  };

  const failed = (started: number, problem: string, gone: boolean, unauthorized: boolean) => {
    const bound = current(started);
    if (bound === null) {
      return;
    }
    if (unauthorized) {
      services.onSessionEnded(bound.accountId);
    }
    update(gone ? { status: "gone", problem: null } : { status: "ready", problem });
  };

  /** The largest main-list sequence held: how far the person has read by looking. */
  const readableSequence = () =>
    snapshot.messages.reduce((largest, message) => Math.max(largest, message.sequence), 0);

  const markRead = async () => {
    const started = generation;
    const bound = binding;
    const sequence = readableSequence();
    if (
      bound === null ||
      !focused ||
      !messagesVisible ||
      holdRead ||
      sequence <= markedRead ||
      !isMember()
    ) {
      return;
    }
    markedRead = sequence;
    const result = await api.markChannelRead(bound.token, bound.workspaceId, channelId, sequence);
    if (current(started) === null) {
      return;
    }
    if (result.ok) {
      workspace.noteChannelRead(channelId, result.value.lastReadSequence);
    } else {
      markedRead = 0;
      if (result.error.kind === "unauthorized") {
        services.onSessionEnded(bound.accountId);
      }
    }
  };

  /** Ends a seek for the target that is still running. */
  const settleTarget = (status: MessageTarget["status"]) => {
    const target = snapshot.target;
    if (target !== null && target.status === "seeking") {
      update({ target: { ...target, status } });
    }
  };

  /** Reads the page before the oldest message held, by position. */
  const readOlder = async (started: number, bound: WorkspaceBinding, oldest: number) => {
    update({ loadingOlder: true });
    const result = await api.listMessages(bound.token, bound.workspaceId, channelId, {
      beforePosition: oldest,
      limit: chatPageSize,
    });
    if (current(started) === null) {
      return;
    }
    if (!result.ok) {
      update({ loadingOlder: false, problem: failureSentence(result.error) });
      return;
    }
    update({ loadingOlder: false, hasOlder: result.value.hasMore, problem: null });
    apply(started, result.value.messages);
  };

  const loadOlder = (): Promise<void> => {
    const started = generation;
    if (olderLoad !== null && olderLoad.started === started) {
      return olderLoad.done;
    }
    const bound = binding;
    const oldest = snapshot.messages[0]?.position;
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

  /**
   * Reads older pages until the target is held, every page is read, or
   * {@link maxSeekPages} were read; a page that cannot be read ends it.
   * A rebind (another token, or another place) ends it unfinished: the new
   * binding's newest page starts it again.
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
        if (snapshot.messages.some(({ id }) => id === target.messageId)) {
          settleTarget("found");
          return;
        }
        if (!snapshot.hasOlder) {
          settleTarget("missing");
          return;
        }
        if (pages === maxSeekPages) {
          settleTarget("far");
          return;
        }
        const oldest = snapshot.messages[0]?.position;
        await loadOlder();
        if (current(started) === null) {
          return;
        }
        if (snapshot.hasOlder && snapshot.messages[0]?.position === oldest) {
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

  /** The newest page by position, which replaces the main list. */
  const loadLatest = async () => {
    const started = generation;
    const bound = binding;
    if (bound === null) {
      return;
    }
    const result = await api.listMessages(bound.token, bound.workspaceId, channelId, {
      limit: chatPageSize,
    });
    if (current(started) === null) {
      return;
    }
    if (!result.ok) {
      const { error } = result;
      failed(
        started,
        failureSentence(error),
        error.kind === "refused" && error.tag === "ChannelNotFound",
        error.kind === "unauthorized",
      );
      settleTarget("failed");
      return;
    }
    const page = result.value;
    noteDropped(page.messages);
    const kept = page.messages.filter((message) => !isDroppedMessage(message));
    const keptIds = new Set(kept.map(({ id }) => id));
    const first = kept[0]?.position;
    const pageCeiling = Math.max(page.latestPosition ?? 0, kept.at(-1)?.position ?? 0);
    // Main-list rows inside this page's window that the server no longer returns are gone;
    // rows newer than the page arrived while it was in flight and stay.
    const gone = snapshot.messages
      .filter(
        (message) =>
          (first === undefined || (message.position ?? 0) >= first) &&
          (message.position ?? 0) <= pageCeiling &&
          !keptIds.has(message.id),
      )
      .map(({ id }) => id);
    for (const id of gone) {
      dropped.set(id, Math.max(dropped.get(id) ?? 0, page.latestChange ?? 0));
    }
    const preserved = snapshot.messages.filter(
      (message) => keptIds.has(message.id) || (message.position ?? 0) > pageCeiling,
    );
    const next = mergeMessages(preserved, kept, isMainListMessage, dropped);
    syncedChange = Math.max(syncedChange, page.latestChange ?? 0);
    baselined = true;
    catchUpPosition = Math.max(catchUpPosition, pageCeiling);
    setMessages(next);
    update({ status: "ready", hasOlder: page.hasMore, problem: null });
    void seekTarget(started);
    await saveMessages(services.cache(), placeOf(bound), next, gone);
    if (pendingChanges) {
      pendingChanges = false;
      void readChanges();
    }
    await markRead();
  };

  /** The messages after the newest one held, replies included, then the changed ones. */
  const catchUp = async () => {
    const started = generation;
    const bound = binding;
    if (bound === null || snapshot.status === "gone") {
      return;
    }
    if (catchUpPosition === 0 || !baselined) {
      await loadLatest();
      return;
    }
    for (let page = 0; ; page += 1) {
      if (page === maxCatchUpPages) {
        await loadLatest();
        return;
      }
      const result = await api.listMessages(bound.token, bound.workspaceId, channelId, {
        afterPosition: catchUpPosition,
        limit: chatPageSize,
      });
      if (current(started) === null) {
        return;
      }
      if (!result.ok) {
        failed(
          started,
          failureSentence(result.error),
          result.error.kind === "refused" && result.error.tag === "ChannelNotFound",
          result.error.kind === "unauthorized",
        );
        return;
      }
      apply(started, result.value.messages);
      const pageLast = result.value.messages.reduce(
        (largest, message) => Math.max(largest, message.position ?? 0),
        0,
      );
      if (!result.value.hasMore) {
        catchUpPosition = Math.max(catchUpPosition, result.value.latestPosition ?? 0, pageLast);
        break;
      }
      if (pageLast <= catchUpPosition || result.value.messages.length === 0) {
        break;
      }
      catchUpPosition = pageLast;
    }
    await readChanges();
    await markRead();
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
    apply(started, result.value.messages);
    if (result.value.hasMore) {
      void readChanges();
    }
  };

  /**
   * Re-reads every held message's page for the reader's saved marks: a save
   * takes no `change`, so another device's reaches scrolled-back rows only by
   * paging through the held span. Nothing held is dropped.
   */
  const loadSaved = async () => {
    const started = generation;
    const bound = binding;
    if (bound === null || snapshot.status !== "ready" || snapshot.messages.length === 0) {
      return;
    }
    const oldest = snapshot.messages[0]?.position;
    if (oldest === undefined) {
      return;
    }
    let beforePosition: number | undefined = undefined;
    while (true) {
      const result = await api.listMessages(bound.token, bound.workspaceId, channelId, {
        ...(beforePosition === undefined ? {} : { beforePosition }),
        limit: chatPageSize,
      });
      if (current(started) === null || !result.ok) {
        return;
      }
      const page = result.value.messages;
      apply(started, page);
      const firstPosition = page[0]?.position;
      if (
        !result.value.hasMore ||
        firstPosition === undefined ||
        (beforePosition !== undefined && firstPosition >= beforePosition) ||
        firstPosition <= oldest
      ) {
        return;
      }
      beforePosition = firstPosition;
    }
  };

  let runCatchUp = coalesced(catchUp);
  let readChanges = coalesced(loadChanges);
  let readSaved = coalesced(loadSaved);

  /** Finds a public channel the person views without being in it, for its header and Join bar. */
  const findViewedChannel = async () => {
    const started = generation;
    const bound = binding;
    const { channel, conversation } = listed();
    if (
      bound === null ||
      conversation !== undefined ||
      (channel !== undefined && channel.isInChannel !== false)
    ) {
      return;
    }
    const result = await api.listPublicChannels(bound.token, bound.workspaceId);
    if (current(started) === null || !result.ok) {
      return;
    }
    const found = result.value.channels.find(({ id }) => id === channelId) ?? null;
    update({ viewedChannel: found });
  };

  /** Draws the channel from the cache, if it still has nothing newer from the server. */
  const hydrate = async (started: number, bound: WorkspaceBinding) => {
    const cache = services.cache();
    if (cache === null) {
      update({ draft: "" });
      return;
    }
    const [rows, draft] = await Promise.all([
      cache.listMessages(placeOf(bound), { limit: cachedRowsOnOpen }).catch(() => []),
      cache.getDraft({ ...placeOf(bound), parentMessageId: null }).catch(() => undefined),
    ]);
    if (current(started) === null) {
      return;
    }
    const messages = messagesOfRows(rows)
      .filter((message) => isMainListMessage(message) && !isDroppedMessage(message))
      .reverse();
    if (snapshot.status === "loading" && messages.length > 0) {
      for (const message of messages) {
        catchUpPosition = Math.max(catchUpPosition, message.position ?? 0);
      }
      setMessages(mergeMessages([], messages, () => true, dropped));
      update({ status: "ready", hasOlder: true });
    }
    update({ draft: snapshot.draft ?? draft ?? "" });
  };

  const stopTyping = () => {
    if (typingSent) {
      typingSent = false;
      workspace.sendLive({ _tag: "Typing", channelId, typing: false });
    }
  };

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
    find: (messageId) => snapshot.messages.find(({ id }) => id === messageId),
    apply: (messages) => apply(generation, messages),
    showLocal: (message) => {
      setMessages(snapshot.messages.map((held) => (held.id === message.id ? message : held)));
    },
    resync: () => {
      void readChanges();
    },
  });

  /** A save or unsave of a message here, from any screen: shown on the copy held. */
  const marked = (mark: SavedMark) => {
    if (mark.channelId !== channelId || binding === null) {
      return;
    }
    const held = snapshot.messages.find(({ id }) => id === mark.messageId);
    if (held !== undefined && (held.isSaved === true) !== mark.isSaved) {
      setMessages(
        snapshot.messages.map((message) =>
          message.id === mark.messageId ? withSaved(message, mark.isSaved) : message,
        ),
      );
    }
  };

  const heard = (notice: LiveNotice) => {
    if (notice["_tag"] === "SavedItemsChanged") {
      if (binding !== null) {
        void readSaved();
      }
      return;
    }
    if (!("channelId" in notice) || notice.channelId !== channelId || binding === null) {
      return;
    }
    if (notice["_tag"] === "ChannelMessage") {
      void runCatchUp();
    } else if (notice["_tag"] === "MessagesChanged") {
      void readChanges();
    } else if (notice["_tag"] === "PinsChanged") {
      const viewed = snapshot.viewedChannel;
      if (viewed !== null && viewed.pinnedCount !== notice.pinnedCount) {
        update({ viewedChannel: { ...viewed, pinnedCount: notice.pinnedCount } });
      }
    }
  };

  const liveStatus = (status: LiveStatus) => {
    const reconnected = status === "connected" && !snapshot.connected;
    update({ connected: status === "connected" });
    if (reconnected && binding !== null && snapshot.status === "ready") {
      void runCatchUp();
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
    runCatchUp = coalesced(catchUp);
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
    if (place === null) {
      place = next;
      const readState = workspace.getSnapshot().readState.get(channelId);
      update({
        unreadAfterSequence:
          readState !== undefined &&
          readState.lastReadSequence !== null &&
          readState.latestSequence > readState.lastReadSequence
            ? readState.lastReadSequence
            : null,
      });
    }
    markedRead = 0;
    workspace.setViewing(channelId);
    void hydrate(started, next).then(async () => {
      if (current(started) === null) {
        return;
      }
      await Promise.all([loadLatest(), people.load(), findViewedChannel()]);
    });
  };

  return {
    getSnapshot: () => snapshot,

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /** Joins the workspace's live room and send queue; call once the screen shows. */
    start: () => {
      if (detach !== null) {
        return;
      }
      stopQueue = queue.subscribe(() => {
        update({ unsent: unsentOf(queue.getSnapshot().entries, snapshot.messages) });
      });
      stopSent = queue.onSent(({ message }) => {
        if (message.channelId === channelId && binding !== null) {
          apply(generation, [message]);
        }
      });
      stopMarks = services.savedMarks.subscribe(marked);
      detach = workspace.attach({ bind, heard, liveStatus });
      void queue.flush();
    },

    /** Lets go of the room and the queue when the screen goes away. */
    stop: () => {
      stopTyping();
      if (binding !== null) {
        workspace.stopViewing(channelId);
      }
      detach?.();
      stopMarks?.();
      stopQueue?.();
      stopSent?.();
      detach = null;
      stopMarks = null;
      stopQueue = null;
      stopSent = null;
      generation += 1;
      binding = null;
    },

    /** Gates read marks on whether the channel screen is focused (e.g., not covered by a thread). */
    setFocused: (next: boolean) => {
      const returned = next && !focused;
      focused = next;
      if (!next) {
        stopTyping();
      } else if (returned && binding !== null && snapshot.status === "ready") {
        void runCatchUp();
      }
    },

    /**
     * Gates read marks on whether the screen shows its messages (Messages,
     * not Docs). Messages that arrived while hidden are marked read when
     * they show again, unless the person marked the channel unread.
     */
    setMessagesVisible: (next: boolean) => {
      const returned = next && !messagesVisible;
      messagesVisible = next;
      if (!next) {
        stopTyping();
      } else if (returned && binding !== null && snapshot.status === "ready") {
        void markRead();
      }
    },

    /** Reads the page before the oldest message held, by position. */
    loadOlder,

    /** Seeks to `messageId` inside this open channel without unmounting it (e.g. a pin jump). */
    seekToMessage: (messageId: string) => {
      if (snapshot.messages.some(({ id }) => id === messageId)) {
        update({ target: { messageId, status: "found" } });
        return;
      }
      update({ target: { messageId, status: "seeking" } });
      if (binding !== null && snapshot.status === "ready") {
        void seekTarget(generation);
      }
    },

    /** Loads the newest page again: pull to refresh, or Try again. */
    refresh: async () => {
      const target = snapshot.target;
      if (target !== null && target.status === "failed") {
        update({ target: { ...target, status: "seeking" } });
      }
      await loadLatest();
      await readChanges();
    },

    /** Keeps the box's text as its draft, and tells the room the person is typing. */
    saveDraft: async (text: string) => {
      if (snapshot.status === "closed" || snapshot.status === "gone") {
        return;
      }
      const bound = binding;
      update({ draft: text });
      if (text.trim() === "") {
        stopTyping();
      } else if (isMember() && services.now() - typingSentAt >= liveTypingRepeatSeconds * 1000) {
        if (workspace.sendLive({ _tag: "Typing", channelId, typing: true })) {
          typingSent = true;
          typingSentAt = services.now();
        }
      }
      if (bound !== null) {
        await services
          .cache()
          ?.saveDraft({ ...placeOf(bound), parentMessageId: null }, text, services.now())
          .catch(() => undefined);
      }
    },

    /**
     * Sends `text` (as sent: tokens included) and its completed `files`
     * through the queue, and clears the draft. With files the text may be empty.
     */
    send: async (text: string, files: ReadonlyArray<MessageFile> = []): Promise<ActionResult> => {
      stopTyping();
      const draftBefore = snapshot.draft;
      const result = await queue.enqueue({
        channelId,
        text,
        parentMessageId: null,
        alsoInChannel: false,
        files,
      });
      if (!result.ok) {
        return result;
      }
      holdRead = false;
      const bound = binding;
      if (snapshot.draft === draftBefore) {
        update({ draft: "" });
        if (bound !== null) {
          await services
            .cache()
            ?.saveDraft({ ...placeOf(bound), parentMessageId: null }, "", services.now())
            .catch(() => undefined);
        }
      }
      return { ok: true, value: undefined };
    },

    retryUnsent: (clientMessageId: string) => queue.retry(clientMessageId),

    discardUnsent: (clientMessageId: string) => queue.discard(clientMessageId),

    editMessage: actions.editMessage,
    deleteMessage: actions.deleteMessage,
    toggleReaction: actions.toggleReaction,
    retrySlack: actions.retrySlack,
    /** Pins (`true`) or unpins a message of this channel. */
    setPinned: actions.setPinned,

    /** Marks the channel unread from `messageId`: the unread line moves there, and no read is marked until the person sends. */
    markUnreadFrom: async (messageId: string): Promise<ActionResult> => {
      const started = generation;
      const bound = binding;
      if (bound === null || !isMember()) {
        return { ok: false, problem: "Join the channel to keep your place in it." };
      }
      const result = await api.markChannelUnread(bound.token, bound.workspaceId, channelId, {
        messageId,
        markId: services.newId(),
      });
      if (current(started) === null) {
        return { ok: false, problem: switchedProblem };
      }
      if (!result.ok) {
        if (result.error.kind === "unauthorized") {
          services.onSessionEnded(bound.accountId);
        }
        return { ok: false, problem: messageFailureSentence(result.error) };
      }
      const { lastReadSequence, latestSequence, unreadCount, mentionCount } = result.value;
      holdRead = true;
      markedRead = lastReadSequence;
      update({ unreadAfterSequence: lastReadSequence });
      workspace.noteChannelUnread(channelId, {
        lastReadSequence,
        latestSequence,
        unreadCount,
        mentionCount,
      });
      return { ok: true, value: undefined };
    },

    /** Joins the public channel on screen, so the person can post and keep their place. */
    join: async (): Promise<ActionResult> => {
      const started = generation;
      const bound = binding;
      if (bound === null || snapshot.joining) {
        return { ok: false, problem: "Wait a moment and try again." };
      }
      update({ joining: true });
      const result = await api.joinChannel(bound.token, bound.workspaceId, channelId);
      if (current(started) === null) {
        return { ok: false, problem: switchedProblem };
      }
      if (!result.ok) {
        update({ joining: false });
        if (result.error.kind === "unauthorized") {
          services.onSessionEnded(bound.accountId);
        }
        return { ok: false, problem: failureSentence(result.error) };
      }
      joined = true;
      const viewed = snapshot.viewedChannel;
      update({
        joining: false,
        viewedChannel: viewed === null ? null : { ...viewed, isInChannel: true },
      });
      void workspace.refresh();
      void people.load();
      await markRead();
      return { ok: true, value: undefined };
    },

    /** Searches a synced channel's Slack-only people for the picker, when it has more than listed. */
    searchSlackPeople: people.search,
  };
};

export type ChannelController = ReturnType<typeof createChannelController>;
