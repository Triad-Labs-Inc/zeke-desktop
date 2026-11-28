import type { Message } from "@zeke/shared";
import type { ChannelKey } from "../channelKey.ts";

/**
 * The messages a person wrote that the server has not saved yet, as the
 * local cache keeps them: the send queue. Plain values and pure functions;
 * `Cache.ts` holds one list per account in memory (`makeQueueMemory`) and
 * writes every change to the account's file (the `unsent_messages` table,
 * see `cacheDatabase.ts`), and `Messages` sends them.
 *
 * It is the one thing in the cache that only this computer has: the
 * server never saw these messages. So no clean-up of server copies
 * touches it, no recovery path deletes it, and losing a token does not
 * delete it either (see `Cache.ts`).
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
 * Why a message was not sent, as stored; `Messages` turns it into a
 * sentence for people.
 *
 * - `not-in-channel`: 403, the person is not in the channel.
 * - `invalid`: 400, the server refused the text.
 * - `gone`: 404, the channel or the workspace is gone for the person.
 * - `not-done`: the app could not send it: the server kept giving answers
 *   the app does not expect, or the app could not build the request.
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
  /** Why it was not sent; `null` while `waiting`. */
  readonly problem: UnsentProblem | null;
  /**
   * The workspace's and the channel's names when it was written, to name
   * them once they are gone ("Messages not sent"); empty for a message
   * written by an app that did not keep them.
   */
  readonly workspaceName: string;
  readonly channelName: string;
}

/** Whether `entry` is in `workspaceId`, or in the channel `channelId` of it. */
export const isUnsentIn = (entry: UnsentMessage, workspaceId: string, channelId?: string) =>
  entry.workspaceId === workspaceId && (channelId === undefined || entry.channelId === channelId);

/**
 * Whether `entry` was refused because its channel or its workspace is
 * gone for the person: it can be shown only in "Messages not sent", and
 * does not count toward the caps.
 */
export const isUnavailable = (entry: UnsentMessage) =>
  entry.status === "not-sent" && entry.problem === "gone";

/**
 * The ids of the messages of `messages` (from the server) that the account
 * `key.accountId` wrote in the channel `key`: a queued message of that
 * channel with one of these ids is saved now, and leaves the queue.
 */
export const ownClientIds = (key: ChannelKey, messages: ReadonlyArray<Message>) =>
  new Set(
    messages
      .filter(
        (message) =>
          message.channelId === key.channelId && message.author?.userId === key.accountId,
      )
      .map((message) => message.clientMessageId),
  );

/** Whether `entry` is in the channel `key` with one of the ids `saved` (see {@link ownClientIds}). */
export const isSavedIn = (entry: UnsentMessage, key: ChannelKey, saved: ReadonlySet<string>) =>
  entry.accountId === key.accountId &&
  isUnsentIn(entry, key.workspaceId, key.channelId) &&
  saved.has(entry.clientMessageId);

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

/** `queue` without the messages that `remove` picks; the same list when it picks none. */
export const withoutUnsent = (
  queue: ReadonlyArray<UnsentMessage>,
  remove: (message: UnsentMessage) => boolean,
): ReadonlyArray<UnsentMessage> =>
  queue.some(remove) ? queue.filter((entry) => !remove(entry)) : queue;

/**
 * An older queue merged with a newer one: the older's messages first (they
 * were written before), then the newer's that the older does not hold.
 * Each id once; for an id in both, the newer's copy (a later change).
 * Used for a file's queue and the one in memory, and for files kept aside.
 */
export const mergeQueues = (
  older: ReadonlyArray<UnsentMessage>,
  newer: ReadonlyArray<UnsentMessage>,
): ReadonlyArray<UnsentMessage> => {
  const newerById = new Map(newer.map((entry) => [entry.clientMessageId, entry] as const));
  const known = new Set(older.map((entry) => entry.clientMessageId));
  return [
    ...older.map((entry) => newerById.get(entry.clientMessageId) ?? entry),
    ...newer.filter((entry) => !known.has(entry.clientMessageId)),
  ];
};

/**
 * The send queues in memory, one per account, shared by the real cache and
 * `Cache.disabled`. Every change that leaves a queue different runs
 * `onChange`, which `Cache` uses to tell its followers (`followUnsent`).
 */
export const makeQueueMemory = (onChange: () => void) => {
  const queues = new Map<string, ReadonlyArray<UnsentMessage>>();
  const queueOf = (accountId: string): ReadonlyArray<UnsentMessage> => queues.get(accountId) ?? [];
  const setQueue = (accountId: string, queue: ReadonlyArray<UnsentMessage>) => {
    if (queue === queueOf(accountId) || (queue.length === 0 && !queues.has(accountId))) {
      return;
    }
    if (queue.length === 0) {
      queues.delete(accountId);
    } else {
      queues.set(accountId, queue);
    }
    onChange();
  };
  return {
    queueOf,
    setQueue,
    forget: (accountId: string) => setQueue(accountId, []),
    all: (): ReadonlyArray<UnsentMessage> => [...queues.values()].flat(),
    accounts: () => [...queues.keys()],
  };
};
