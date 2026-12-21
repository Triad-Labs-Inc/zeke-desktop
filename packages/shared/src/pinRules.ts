/**
 * Pinned messages' limits, without Effect, so the desktop window and the
 * mobile app read them too. The Schemas are in `Pins.ts`.
 *
 * Whoever can read a channel or conversation sees its pins, someone who
 * only views a public channel too. Whoever is in it pins and unpins while
 * it is not archived; in a named channel the workspace's owners and admins
 * also unpin. A deleted message, or one past what the channel keeps ("Keep
 * messages"), is never listed, counted, or pinned.
 */

/** The most messages one channel or conversation keeps pinned. */
export const maxPinnedMessagesPerChannel = 100;

/** How many pins one page holds when the request does not say. */
export const pinnedMessagesPageSize = 50;

/** The most pins one page may hold. */
export const pinnedMessagesMaxLimit = 100;

/** The refusal of a pin past {@link maxPinnedMessagesPerChannel}. */
export const pinLimitRefusal = `A channel keeps at most ${maxPinnedMessagesPerChannel} pinned messages. Unpin one first.`;

/** The refusal of a pin of an entry that is not a written message. */
export const messageNotPinnableRefusal = "Only a message can be pinned.";

/** The refusal of a pin or unpin by someone who is not in the channel. */
export const pinJoinFirstRefusal = "Join this channel before you pin or unpin messages.";
