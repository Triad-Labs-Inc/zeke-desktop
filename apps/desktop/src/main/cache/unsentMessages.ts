import type { ChannelKey } from "../channelKey.ts";

/**
 * The messages a person wrote that the server has not saved yet, as the
 * local cache keeps them: the send queue. Plain values and pure functions;
 * `Cache.ts` holds one list per account in memory and writes every change
 * to the account's file (the `unsent_messages` table, see
 * `cacheDatabase.ts`), and `Messages` sends them.
 *
 * It is the one thing in the cache that only this computer has: the
 * server never saw these messages. So no clean-up of server copies
 * touches it, and no recovery path deletes it (see `Cache.ts`).
 *
 * The list of an account is in the order the messages were written, all
 * channels together; a channel's messages are sent in that order.
 */

/**
 * Where an unsent message stands on the disk. While one is being sent it
 * is still `waiting` here: only `Messages` knows a send is out, and a send
 * the app quit during goes again at the next start.
 */
export type UnsentStatus = "waiting" | "not-sent";

/**
 * Why the server refused a message, as stored; `Messages` turns it into a
 * sentence for people.
 *
 * - `not-in-channel`: 403, the person is not in the channel.
 * - `invalid`: 400, the server refused the text.
 * - `gone`: 404, the channel or the workspace is gone for the person.
 * - `not-done`: the app could not send it at all (a bug).
 */
export type UnsentProblem = "not-in-channel" | "invalid" | "gone" | "not-done";

export const unsentProblems: ReadonlyArray<UnsentProblem> = [
  "not-in-channel",
  "invalid",
  "gone",
  "not-done",
];

/** One message of the queue, of the account `accountId`. */
export interface UnsentMessage extends ChannelKey {
  /** Made by the main process when the person sent it; the server saves it at most once. */
  readonly clientMessageId: string;
  readonly text: string;
  readonly status: UnsentStatus;
  /** Why it was refused; `null` while `waiting`. */
  readonly problem: UnsentProblem | null;
}

/** `queue` with `message` at its end, or in its place when its id is there already. */
export const withUnsent = (
  queue: ReadonlyArray<UnsentMessage>,
  message: UnsentMessage,
): ReadonlyArray<UnsentMessage> =>
  queue.some((entry) => entry.clientMessageId === message.clientMessageId)
    ? queue.map((entry) => (entry.clientMessageId === message.clientMessageId ? message : entry))
    : [...queue, message];

/** `queue` with the message `clientMessageId` given `status` and `problem`; the same list when it is not there. */
export const withStatus = (
  queue: ReadonlyArray<UnsentMessage>,
  clientMessageId: string,
  status: UnsentStatus,
  problem: UnsentProblem | null,
): ReadonlyArray<UnsentMessage> =>
  queue.some((entry) => entry.clientMessageId === clientMessageId)
    ? queue.map((entry) =>
        entry.clientMessageId === clientMessageId ? { ...entry, status, problem } : entry,
      )
    : queue;

/** `queue` without the messages that `remove` picks. */
export const withoutUnsent = (
  queue: ReadonlyArray<UnsentMessage>,
  remove: (message: UnsentMessage) => boolean,
): ReadonlyArray<UnsentMessage> => queue.filter((entry) => !remove(entry));

/**
 * The queue read from the file merged with the one in memory: the file's
 * messages first (they were written before this run's), then the memory's
 * that the file does not hold. Each id once; for an id in both, the
 * memory's copy, which is the newer (a change this run could not write).
 */
export const mergeQueues = (
  fromFile: ReadonlyArray<UnsentMessage>,
  inMemory: ReadonlyArray<UnsentMessage>,
): ReadonlyArray<UnsentMessage> => {
  const memoryById = new Map(inMemory.map((entry) => [entry.clientMessageId, entry] as const));
  const known = new Set(fromFile.map((entry) => entry.clientMessageId));
  return [
    ...fromFile.map((entry) => memoryById.get(entry.clientMessageId) ?? entry),
    ...inMemory.filter((entry) => !known.has(entry.clientMessageId)),
  ];
};
