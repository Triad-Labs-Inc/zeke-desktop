import type { MessageViewEncoded } from "@zeke/shared";
import { type ChannelKey, isSameChannel } from "../channelKey.ts";
import { withSavedFlag } from "./messageViews.ts";
import type { MessagesState } from "./messagesState.ts";

/**
 * The person's own marks on a message of the channel on screen, shown at
 * once: saved for later (which takes no `change`, so nothing else would
 * bring it) and pinned (whose `change` the catch-up brings soon after; this
 * only spares the wait). Plain values and pure functions.
 */

/** `messages` with `update` applied to the one `messageId` names; the very same list when unchanged. */
const updatedIn = (
  messages: ReadonlyArray<MessageViewEncoded>,
  messageId: string,
  update: (message: MessageViewEncoded) => MessageViewEncoded,
) => {
  const index = messages.findIndex((message) => message.id === messageId);
  const found = messages[index];
  if (found === undefined) {
    return messages;
  }
  const next = update(found);
  if (next === found) {
    return messages;
  }
  const copy = [...messages];
  copy[index] = next;
  return copy;
};

/**
 * `state` with `update` applied to message `messageId` of channel `key`,
 * in the main list and the open thread (its parent or a reply), when `key`
 * is on screen; the very same state when nothing changes.
 */
export const withMessageOnScreen = (
  state: MessagesState,
  key: ChannelKey,
  messageId: string,
  update: (message: MessageViewEncoded) => MessageViewEncoded,
): MessagesState => {
  const { channel, thread } = state;
  if (channel === undefined || !isSameChannel(channel.target, key)) {
    return state;
  }
  const messages = updatedIn(channel.messages, messageId, update);
  const parent =
    thread?.parent !== undefined && thread.parent.id === messageId
      ? update(thread.parent)
      : thread?.parent;
  const replies = thread === undefined ? undefined : updatedIn(thread.replies, messageId, update);
  const threadChanged =
    thread !== undefined && (parent !== thread.parent || replies !== thread.replies);
  if (messages === channel.messages && !threadChanged) {
    return state;
  }
  return {
    ...state,
    channel: messages === channel.messages ? channel : { ...channel, messages },
    thread:
      thread === undefined || !threadChanged
        ? thread
        : { ...thread, parent, replies: replies ?? thread.replies },
  };
};

/** `message` saved for later or not; deleted messages are never saved. */
export const savedAs =
  (saved: boolean) =>
  (message: MessageViewEncoded): MessageViewEncoded =>
    message.deleted ? message : withSavedFlag(message, saved);

/** A pin as the window's view encodes it: who pinned it, by name, and when (ISO). */
export type PinMark = NonNullable<MessageViewEncoded["pinned"]>;

/** `message` pinned with `pin`, or not pinned (`null`); deleted messages are never pinned. */
export const pinnedAs =
  (pin: PinMark | null) =>
  (message: MessageViewEncoded): MessageViewEncoded => {
    if (message.deleted) {
      return message;
    }
    if (pin === null) {
      if (message.pinned === undefined) {
        return message;
      }
      const { pinned: _dropped, ...rest } = message;
      return rest;
    }
    return message.pinned?.pinnedAt === pin.pinnedAt &&
      message.pinned.pinnedByName === pin.pinnedByName
      ? message
      : { ...message, pinned: pin };
  };

/**
 * `state` with each message in `savedById` updated to its fresh `isSaved`
 * state on screen (main list, open thread parent, and open thread replies).
 */
export const withSavedFlagsOnScreen = (
  state: MessagesState,
  key: ChannelKey,
  savedById: ReadonlyMap<string, boolean>,
): MessagesState => {
  const { channel, thread } = state;
  if (channel === undefined || !isSameChannel(channel.target, key) || savedById.size === 0) {
    return state;
  }
  const updateOne = (message: MessageViewEncoded): MessageViewEncoded => {
    const saved = savedById.get(message.id);
    return saved === undefined ? message : savedAs(saved)(message);
  };
  let messagesChanged = false;
  const messages = channel.messages.map((message) => {
    const next = updateOne(message);
    if (next !== message) {
      messagesChanged = true;
    }
    return next;
  });
  const parent = thread?.parent === undefined ? undefined : updateOne(thread.parent);
  let repliesChanged = false;
  const replies = thread?.replies.map((reply) => {
    const next = updateOne(reply);
    if (next !== reply) {
      repliesChanged = true;
    }
    return next;
  });
  const threadChanged = thread !== undefined && (parent !== thread.parent || repliesChanged);
  if (!messagesChanged && !threadChanged) {
    return state;
  }
  return {
    ...state,
    channel: messagesChanged ? { ...channel, messages } : channel,
    thread:
      thread === undefined || !threadChanged
        ? thread
        : { ...thread, parent, replies: replies ?? thread.replies },
  };
};

/** The sequence of message `messageId` of the channel on screen, if the state holds it. */
export const sequenceOnScreen = (
  state: MessagesState,
  key: ChannelKey,
  messageId: string,
): number | undefined => {
  const { channel, thread } = state;
  if (channel === undefined || !isSameChannel(channel.target, key)) {
    return undefined;
  }
  return (
    channel.messages.find((message) => message.id === messageId) ??
    (thread?.parent?.id === messageId ? thread.parent : undefined) ??
    thread?.replies.find((message) => message.id === messageId)
  )?.sequence;
};
