import type { ApiClient, ApiFailure, ApiResult } from "../lib/apiClient.ts";
import type { CacheDb, CachedMessage, ChannelPlace } from "../lib/cacheDb.ts";
import { messageFailureSentence, pinFailureSentence } from "../lib/failureCopy.ts";
import type { SetTimer } from "../lib/liveRoom.ts";
import { isDeleted, isDroppedMessage, toggledReactions } from "../lib/messageModel.ts";
import {
  type ChannelMember,
  type ChannelSlackPerson,
  type Message,
  type MessagePin,
  type PinMessageResult,
  readMessage,
  readMessagePin,
  type WorkspaceRole,
} from "../lib/wire.ts";
import type { DraftsController } from "./draftsController.ts";
import type { FileAccess } from "./fileAccess.ts";
import type { SavedMarks } from "./savedMarks.ts";
import type { SendQueue } from "./sendQueue.ts";
import type { UploadController } from "./uploadController.ts";
import {
  type ActionResult,
  type WorkspaceBinding,
  type WorkspaceController,
  switchedProblem,
} from "./workspaceController.ts";

/**
 * What the conversation, thread, Threads and Search controllers share: their
 * services, the cache's message rows, the catch-up on changed messages,
 * and the actions on one message (edit, delete, react, Slack retry), each
 * checked against the binding it started in.
 */

/** The workspace controller as the chat controllers use it. */
export type WorkspaceHub = Pick<
  WorkspaceController,
  | "attach"
  | "getSnapshot"
  | "subscribe"
  | "sendLive"
  | "setViewing"
  | "stopViewing"
  | "noteChannelRead"
  | "noteChannelUnread"
  | "refresh"
  | "setPinnedCount"
>;

export interface ChatServices {
  readonly api: ApiClient;
  readonly cache: () => CacheDb | null;
  readonly now: () => number;
  readonly newId: () => string;
  readonly workspace: WorkspaceHub;
  readonly queue: SendQueue;
  /** What is written in the message boxes and not sent. */
  readonly drafts: DraftsController;
  /** The files attached in the message boxes, and their uploads. */
  readonly uploads: UploadController;
  /** The files of messages, read onto the phone. */
  readonly files: FileAccess;
  readonly onSessionEnded: (accountId: string) => void;
  /** The person's role in the workspace they are in, or `null` while unknown (Search's `in:`). */
  readonly workspaceRole: () => WorkspaceRole | null;
  /** Search's typing pause. */
  readonly setTimer: SetTimer;
  /** Saves and unsaves, told to every open conversation and thread. */
  readonly savedMarks: SavedMarks;
  /** Tells the Inbox the server took a change of a saved message, by its message. */
  readonly reminderSettled: (messageId: string) => void;
}

/** How many messages a page asks for. */
export const chatPageSize = 50;

/** How many older pages a screen reads looking for its target before it stops. */
export const maxSeekPages = 20;

/** The account and workspace a controller was opened in: it never shows another's. */
export const samePlace = (place: WorkspaceBinding | null, binding: WorkspaceBinding) =>
  place === null ||
  (place.accountId === binding.accountId && place.workspaceId === binding.workspaceId);

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** `message` with its pin and saved state as the cache's columns hold them. */
const withMarks = (message: Message, row: CachedMessage): Message => {
  const { pinned: _pinned, isSaved: _isSaved, ...rest } = message;
  const pin =
    row.pinned === undefined
      ? message.pinned
      : row.pinned === null
        ? undefined
        : readMessagePin(parseJson(row.pinned));
  const isSaved = row.isSaved === undefined ? message.isSaved === true : row.isSaved;
  return {
    ...rest,
    ...(pin === undefined || pin === null ? {} : { pinned: pin }),
    ...(isSaved ? { isSaved: true } : {}),
  };
};

/** The messages of cache rows; a row this app can no longer read is skipped. */
export const messagesOfRows = (rows: ReadonlyArray<CachedMessage>): Array<Message> =>
  rows.flatMap((row) => {
    const message = readMessage(parseJson(row.payload));
    return message === undefined ? [] : [withMarks(message, row)];
  });

/** A message's row: its pin and saved state go in their own columns, not the payload. */
const rowOf = (message: Message): CachedMessage | undefined => {
  if (message.position === undefined) {
    return undefined;
  }
  const { pinned, isSaved, ...payload } = message;
  return {
    messageId: message.id,
    sequence: message.sequence,
    position: message.position,
    parentMessageId: message.reply?.parentMessageId ?? null,
    payload: JSON.stringify(payload),
    pinned: pinned === undefined || pinned === null ? null : JSON.stringify(pinned),
    isSaved: isSaved === true,
  };
};

/** Keeps what the server answered: each message's row, and none for a dropped one. */
export const saveMessages = async (
  cache: CacheDb | null,
  place: ChannelPlace,
  messages: ReadonlyArray<Message>,
  gone: ReadonlyArray<string> = [],
) => {
  if (cache === null || (messages.length === 0 && gone.length === 0)) {
    return;
  }
  const dropped = [...gone, ...messages.filter(isDroppedMessage).map(({ id }) => id)];
  const rows = messages.flatMap((message) => {
    const row = isDroppedMessage(message) ? undefined : rowOf(message);
    return row === undefined ? [] : [row];
  });
  await cache.saveMessages(place, rows).catch(() => undefined);
  if (dropped.length > 0) {
    await cache.removeMessages(place.accountId, dropped).catch(() => undefined);
  }
};

/** The most pages of changes one catch-up reads before it stops. */
const maxChangePages = 20;

/**
 * Every message of the channel changed after change `after`, page after
 * page, with the furthest change actually fetched (`latest`): an edit, a
 * reaction, a delete (dropped ones too, which is how a list learns one is
 * gone), a thread's new summary. When the 20-page cap stops while more
 * changes remain (`hasMore: true`), `latest` stops at the last fetched
 * row rather than jumping to the channel ceiling.
 */
export const changesSince = async (
  api: ApiClient,
  bound: WorkspaceBinding,
  channelId: string,
  after: number,
): Promise<
  ApiResult<{
    readonly messages: ReadonlyArray<Message>;
    readonly latest: number;
    readonly hasMore: boolean;
  }>
> => {
  const messages: Array<Message> = [];
  let from = after;
  let latest = after;
  let hasMore = false;
  for (let page = 0; page < maxChangePages; page += 1) {
    const result = await api.listMessageChanges(bound.token, bound.workspaceId, channelId, from);
    if (!result.ok) {
      return result;
    }
    messages.push(...result.value.messages);
    const last = result.value.messages.at(-1)?.change;
    if (!result.value.hasMore) {
      latest = Math.max(latest, result.value.latestChange, last ?? 0);
      hasMore = false;
      break;
    }
    if (last === undefined || last === null || last <= from) {
      hasMore = false;
      break;
    }
    latest = Math.max(latest, last);
    from = last;
    hasMore = true;
  }
  return { ok: true, value: { messages, latest, hasMore } };
};

/** `message` pinned with `pin`, or not pinned with `null`. */
export const withPin = (message: Message, pin: MessagePin | null): Message => {
  const { pinned: _pinned, ...rest } = message;
  return pin === null ? rest : { ...rest, pinned: pin };
};

/** `message` saved for later, or not; a deleted message is never marked saved. */
export const withSaved = (message: Message, isSaved: boolean): Message => {
  const { isSaved: _isSaved, ...rest } = message;
  return isSaved && !isDeleted(message) ? { ...rest, isSaved: true } : rest;
};

/** What the message actions need of the controller that holds the messages. */
export interface MessageActionsHost {
  readonly services: ChatServices;
  readonly channelId: string;
  /** The binding now, with the generation it belongs to, or `null` while unbound. */
  readonly bound: () => { readonly binding: WorkspaceBinding; readonly started: number } | null;
  readonly isCurrent: (started: number) => boolean;
  readonly find: (messageId: string) => Message | undefined;
  /** Reads the server's answer into the list (and the cache). */
  readonly apply: (messages: ReadonlyArray<Message>) => void;
  /** Shows a local change at once, such as a reaction not yet answered. */
  readonly showLocal: (message: Message) => void;
  /** Reads the channel's changes again: after a message was found gone. */
  readonly resync: () => void;
}

/** Edit, delete, react and Slack retry on the messages a controller holds. */
export const createMessageActions = (host: MessageActionsHost) => {
  const { services, channelId } = host;
  /** The edit id of an edit not yet answered, by message: the same text tried again keeps it. */
  const edits = new Map<string, { readonly text: string; readonly editId: string }>();
  const reacting = new Set<string>();

  /** What a failure means beyond its sentence; the sentence for the screen. */
  const failed = (binding: WorkspaceBinding, failure: ApiFailure): ActionResult<never> => {
    if (failure.kind === "unauthorized") {
      services.onSessionEnded(binding.accountId);
    }
    if (failure.kind === "refused" && failure.tag === "MessageNotFound") {
      host.resync();
    }
    return { ok: false, problem: messageFailureSentence(failure) };
  };

  return {
    /** Saves a message's new text (as sent: tokens included). */
    editMessage: async (messageId: string, text: string): Promise<ActionResult> => {
      const now = host.bound();
      if (now === null) {
        return { ok: false, problem: switchedProblem };
      }
      const pending = edits.get(messageId);
      const editId = pending?.text === text ? pending.editId : services.newId();
      edits.set(messageId, { text, editId });
      const { binding, started } = now;
      const result = await services.api.editMessage(
        binding.token,
        binding.workspaceId,
        channelId,
        messageId,
        { text, editId },
      );
      if (!host.isCurrent(started)) {
        return { ok: false, problem: switchedProblem };
      }
      if (!result.ok) {
        return failed(binding, result.error);
      }
      edits.delete(messageId);
      host.apply([result.value.message]);
      return { ok: true, value: undefined };
    },

    deleteMessage: async (messageId: string): Promise<ActionResult> => {
      const now = host.bound();
      if (now === null) {
        return { ok: false, problem: switchedProblem };
      }
      const { binding, started } = now;
      const result = await services.api.deleteMessage(
        binding.token,
        binding.workspaceId,
        channelId,
        messageId,
      );
      if (!host.isCurrent(started)) {
        return { ok: false, problem: switchedProblem };
      }
      if (!result.ok) {
        return failed(binding, result.error);
      }
      host.apply(result.value.messages);
      return { ok: true, value: undefined };
    },

    /**
     * Adds or takes back the reader's `emoji` at once, then asks the
     * server; a refusal takes the change back. One request per message and
     * emoji at a time.
     */
    toggleReaction: async (messageId: string, emoji: string): Promise<ActionResult> => {
      const now = host.bound();
      const message = host.find(messageId);
      const key = `${messageId} ${emoji}`;
      if (now === null || message === undefined || reacting.has(key)) {
        return { ok: false, problem: "Wait a moment and try again." };
      }
      const add = !(message.reactions ?? []).some(
        (reaction) => reaction.emoji === emoji && reaction.reacted,
      );
      const { binding, started } = now;
      reacting.add(key);
      host.showLocal({
        ...message,
        reactions: toggledReactions(message.reactions ?? [], emoji, add),
      });
      const result = await services.api.setReaction(
        binding.token,
        binding.workspaceId,
        channelId,
        messageId,
        emoji,
        add,
      );
      reacting.delete(key);
      if (!host.isCurrent(started)) {
        return { ok: false, problem: switchedProblem };
      }
      if (!result.ok) {
        const shown = host.find(messageId);
        if (shown !== undefined) {
          host.showLocal({
            ...shown,
            reactions: toggledReactions(shown.reactions ?? [], emoji, !add),
          });
        }
        return failed(binding, result.error);
      }
      host.apply([result.value.message]);
      return { ok: true, value: undefined };
    },

    /**
     * Pins the message (`true`) or unpins it: shown at once on the copy
     * held, then the server's answer; the channel's count follows it. The
     * message's change catch-up brings its pin to every copy.
     */
    setPinned: async (
      messageId: string,
      pinned: boolean,
    ): Promise<ActionResult<PinMessageResult>> => {
      const now = host.bound();
      if (now === null) {
        return { ok: false, problem: switchedProblem };
      }
      const { binding, started } = now;
      const before = host.find(messageId);
      if (before !== undefined) {
        host.showLocal(
          withPin(
            before,
            pinned
              ? (before.pinned ?? {
                  pinnedByUserId: binding.accountId,
                  pinnedByName: null,
                  pinnedAt: new Date(services.now()).toISOString(),
                })
              : null,
          ),
        );
      }
      const result = await services.api.setMessagePinned(
        binding.token,
        binding.workspaceId,
        channelId,
        messageId,
        pinned,
      );
      if (!host.isCurrent(started)) {
        return { ok: false, problem: switchedProblem };
      }
      const shown = host.find(messageId);
      if (!result.ok) {
        if (shown !== undefined && before !== undefined) {
          host.showLocal(withPin(shown, before.pinned ?? null));
        }
        if (result.error.kind === "unauthorized") {
          services.onSessionEnded(binding.accountId);
        }
        if (result.error.kind === "refused" && result.error.tag === "MessageNotFound") {
          host.resync();
        }
        return { ok: false, problem: pinFailureSentence(result.error) };
      }
      if (shown !== undefined) {
        host.showLocal(withPin(shown, result.value.pin));
      }
      services.workspace.setPinnedCount(channelId, result.value.pinnedCount);
      host.resync();
      return { ok: true, value: result.value };
    },

    /** Try again for what did not reach Slack; the message comes back through the change catch-up. */
    retrySlack: async (messageId: string): Promise<ActionResult> => {
      const now = host.bound();
      const message = host.find(messageId);
      if (now === null || message === undefined) {
        return { ok: false, problem: switchedProblem };
      }
      const { binding, started } = now;
      host.showLocal({ ...message, slackPending: true });
      const result = await services.api.retrySlack(
        binding.token,
        binding.workspaceId,
        channelId,
        messageId,
      );
      if (!host.isCurrent(started)) {
        return { ok: false, problem: switchedProblem };
      }
      host.resync();
      return result.ok ? { ok: true, value: undefined } : failed(binding, result.error);
    },
  };
};

export interface ChannelPeople {
  readonly members: ReadonlyArray<ChannelMember>;
  readonly slackPeople: ReadonlyArray<ChannelSlackPerson>;
  /** More Slack-only people than listed: the picker searches them as the person types. */
  readonly slackPeopleHasMore: boolean;
}

/** What the people of a channel's `@` picker need of the controller that shows them. */
export interface PeopleHost {
  readonly services: ChatServices;
  readonly channelId: string;
  readonly bound: () => { readonly binding: WorkspaceBinding; readonly started: number } | null;
  readonly isCurrent: (started: number) => boolean;
  readonly people: () => ChannelPeople | null;
  readonly show: (change: {
    readonly people?: ChannelPeople;
    readonly slackSearch?: ReadonlyArray<ChannelSlackPerson>;
  }) => void;
}

/**
 * A channel's people for the `@` picker: its members and the Slack-only
 * people its messages may mention, and a live search of the rest when
 * the channel has more than its list holds. A conversation has its
 * people already, and never asks.
 */
export const createChannelPeople = (host: PeopleHost) => {
  const { services, channelId } = host;
  let asked = 0;
  const isConversation = () => {
    const lists = services.workspace.getSnapshot();
    return [...lists.conversations, ...lists.hiddenConversations].some(
      ({ id }) => id === channelId,
    );
  };
  return {
    load: async () => {
      const now = host.bound();
      if (now === null || isConversation()) {
        return;
      }
      const { binding, started } = now;
      const result = await services.api.listChannelMembers(
        binding.token,
        binding.workspaceId,
        channelId,
      );
      if (!host.isCurrent(started) || !result.ok) {
        return;
      }
      host.show({
        people: {
          members: result.value.members,
          slackPeople: result.value.slackPeople ?? [],
          slackPeopleHasMore: result.value.slackPeopleHasMore === true,
        },
      });
    },

    /** Searches Slack-only people matching `query`; only the newest search's answer is kept. */
    search: async (query: string) => {
      const now = host.bound();
      const trimmed = query.trim();
      asked += 1;
      const mine = asked;
      if (now === null || host.people()?.slackPeopleHasMore !== true || trimmed === "") {
        host.show({ slackSearch: [] });
        return;
      }
      const { binding, started } = now;
      const result = await services.api.searchChannelSlackPeople(
        binding.token,
        binding.workspaceId,
        channelId,
        trimmed,
      );
      if (!host.isCurrent(started) || mine !== asked || !result.ok) {
        return;
      }
      host.show({ slackSearch: result.value.slackPeople });
    },
  };
};
