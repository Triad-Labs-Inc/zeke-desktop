/**
 * The caps of the queue of messages the desktop app has not sent yet, and
 * the wording both sides share, in a file that imports nothing, so the
 * window can stop the text box at a cap without bundling Effect. The
 * desktop main process enforces the caps too
 * (`apps/desktop/src/main/messages/sendQueue.ts`, which says why they exist).
 */

/** The most unsent messages one channel may hold, waiting or not sent. */
export const maxUnsentPerChannel = 100;

/** The most unsent messages one account may hold over all its channels. */
export const maxUnsentPerAccount = 500;

/**
 * The most messages one request of "Messages not sent" may delete: the
 * window sends more in batches of this many, and the main process refuses
 * a longer list. Messages whose channel is gone do not count toward the
 * caps, so there can be more of them than an account may queue.
 */
export const goneDeleteBatch = 500;

/**
 * "1 message", "2 messages": how the window and the main process count
 * messages in a sentence.
 */
export const messagesCount = (count: number): string =>
  count === 1 ? "1 message" : `${count} messages`;
