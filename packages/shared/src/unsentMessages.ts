/**
 * The caps of the queue of messages the desktop app has not sent yet, in a
 * file that imports nothing, so the window can stop the text box at a cap
 * without bundling Effect. The desktop main process enforces them too
 * (`apps/desktop/src/main/messages/sendQueue.ts`, which says why they exist).
 */

/** The most unsent messages one channel may hold, waiting or not sent. */
export const maxUnsentPerChannel = 100;

/** The most unsent messages one account may hold over all its channels. */
export const maxUnsentPerAccount = 500;
