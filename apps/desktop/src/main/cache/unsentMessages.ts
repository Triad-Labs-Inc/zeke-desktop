import { type Message, type MessageFile } from "@zeke/shared";
import { excerptOfParent, noParentText, type ParentText } from "@zeke/shared/mentionClaims";
import type { ChannelKey } from "../channelKey.ts";

/**
 * The messages a person wrote that the server has not saved yet, as the
 * local cache keeps them: the send queue. Plain values and pure functions;
 * the queue keeper (`queueKeeper.ts`) holds one list per account in memory,
 * `Cache.ts` writes every change to the account's file (the
 * `unsent_messages` table, see `cacheDatabase.ts`), and `Messages` sends
 * them by the rules of sending (`messages/sendQueue.ts`).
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
 * - `archived`: 403, the channel is archived and read-only.
 * - `invalid`: 400, the server refused the text.
 * - `gone`: the channel or the workspace is gone for the person (a 404 to
 *   its send, or the server said so another way: see {@link withGone}).
 *   Shown only in "Messages not sent", since no channel on screen holds it.
 * - `was-gone`: it was `gone`, and the person has the channel again (see
 *   {@link withChannelList}): an ordinary "Not sent" message of that
 *   channel again, which says why it did not go.
 * - `not-done`: the app could not send it: the server kept giving answers
 *   the app does not expect, or the app could not build the request.
 * - `person-left`: 403 in a conversation: a one-to-one whose other person
 *   is no longer in the workspace takes no new message.
 * - `thread-gone`: 404 `MessageNotFound` to a reply: the server finds no
 *   message of that channel to reply to. Only that reply is refused; the
 *   channel is not gone.
 * - `cannot-reply`: 403 `ReplyNotAllowed` to a reply: the message it
 *   replies to is itself a reply, or a history line, which have no thread.
 * - `files-gone`: 404 `FileNotFound` or 409 `FileNotReady` to a message
 *   with files: one of its files is no longer an upload of the person's
 *   ready to send there; in practice the server removed it, as it removes
 *   an upload never sent a day after it started, so a message that waited
 *   longer than that (offline) cannot go with them.
 *
 * - `slack-account`: in a channel synced with Slack, the person's own Slack
 *   account is not connected there (what they write goes to Slack as them).
 * - `slack-too-long`: in a channel synced with Slack, longer than Slack's
 *   4,000 characters.
 *
 * An older app reads a problem it does not know as `not-done`.
 */
export type UnsentProblem =
  | "not-in-channel"
  | "archived"
  | "invalid"
  | "gone"
  | "was-gone"
  | "not-done"
  | "person-left"
  | "thread-gone"
  | "cannot-reply"
  | "files-gone"
  | "slack-account"
  | "slack-too-long";

export const unsentProblems: ReadonlyArray<UnsentProblem> = [
  "not-in-channel",
  "archived",
  "invalid",
  "gone",
  "was-gone",
  "not-done",
  "person-left",
  "thread-gone",
  "cannot-reply",
  "files-gone",
  "slack-account",
  "slack-too-long",
];

/**
 * What makes a queued message a reply: the thread it was written in, the
 * start of the parent's text (`parentExcerpt`, for the window to show a
 * queued reply in the main list; empty when the parent was not on this
 * computer, and once it is deleted; an edit of the parent rewrites it:
 * {@link withParentTexts}) and whether that cut the text (`parentExcerptCut`, as
 * `excerptOf` cuts it), and whether it is to show in the main list too
 * ("Also send to"). Kept on the disk with the message, so it survives a
 * restart.
 */
export interface UnsentReply {
  readonly parentMessageId: string;
  readonly parentExcerpt: string;
  readonly parentExcerptCut: boolean;
  readonly alsoInChannel: boolean;
}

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
  /** `null` for a message of the channel; for a reply, its thread. */
  readonly reply: UnsentReply | null;
  /**
   * The files it carries, already uploaded and ready on the server, in the
   * order sent; missing for a message with none. Every send of it, a retry
   * too, names the same files (`fileIds`).
   */
  readonly files?: ReadonlyArray<MessageFile>;
  /**
   * The draft it was written as (`drafts/draftBook.ts`), if any: every send
   * names it, and the server ends it with the message. On the disk with the
   * message, so neither a crash nor a restart leaves a message going out
   * whose draft stays behind.
   */
  readonly draftId?: string;
}

/** The drafts the messages of `queue` were written as, each by its box and id. */
export const draftsOf = (queue: ReadonlyArray<UnsentMessage>) =>
  queue.flatMap(({ accountId, workspaceId, channelId, reply, draftId }) =>
    draftId === undefined
      ? []
      : [
          {
            accountId,
            workspaceId,
            channelId,
            parentMessageId: reply?.parentMessageId ?? null,
            draftId,
          },
        ],
  );

/** Whether `entry` is in `workspaceId`, or in the channel `channelId` of it. */
export const isUnsentIn = (entry: UnsentMessage, workspaceId: string, channelId?: string) =>
  entry.workspaceId === workspaceId && (channelId === undefined || entry.channelId === channelId);

/**
 * Whether `entry`'s channel or workspace is gone for the person: it can be
 * shown only in "Messages not sent", and does not count toward the caps.
 */
export const isGone = (entry: UnsentMessage) =>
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

/**
 * Whether `entry` is a queued reply in the channel `key`, of the account
 * `key.accountId`, to one of the parents `texts` names (by id) whose
 * excerpt is not yet the one of that parent's text now.
 */
export const hasOlderExcerpt = (
  entry: UnsentMessage,
  key: ChannelKey,
  texts: ReadonlyMap<string, ParentText>,
): boolean => {
  if (
    entry.reply === null ||
    entry.accountId !== key.accountId ||
    !isUnsentIn(entry, key.workspaceId, key.channelId)
  ) {
    return false;
  }
  const parent = texts.get(entry.reply.parentMessageId);
  if (parent === undefined) {
    return false;
  }
  const { excerpt, cut } = excerptOfParent(parent);
  return entry.reply.parentExcerpt !== excerpt || entry.reply.parentExcerptCut !== cut;
};

/**
 * `queue` after parents of the channel `key` were edited or deleted
 * (`texts`, each parent's text now and its Slack names by its id, empty
 * for a deleted one):
 * each queued reply to one of them shows the excerpt of that text, so a
 * parent's earlier text stays nowhere. The same list when nothing changes.
 */
export const withParentTexts = (
  queue: ReadonlyArray<UnsentMessage>,
  key: ChannelKey,
  texts: ReadonlyMap<string, ParentText>,
): ReadonlyArray<UnsentMessage> =>
  queue.some((entry) => hasOlderExcerpt(entry, key, texts))
    ? queue.map((entry) => {
        if (entry.reply === null || !hasOlderExcerpt(entry, key, texts)) {
          return entry;
        }
        const { excerpt, cut } = excerptOfParent(
          texts.get(entry.reply.parentMessageId) ?? noParentText,
        );
        return {
          ...entry,
          reply: { ...entry.reply, parentExcerpt: excerpt, parentExcerptCut: cut },
        };
      })
    : queue;

/**
 * The text each queued reply of the channel `key` in `queue` should take
 * its parent's excerpt from, by parent id, once the app no longer knows
 * which of the channel's parents were deleted (a saved run emptied, or
 * replaced): the text in `known` (messages just
 * read), else empty, as for a deleted parent. For {@link withParentTexts}.
 */
export const queuedParentTexts = (
  queue: ReadonlyArray<UnsentMessage>,
  key: ChannelKey,
  known: ReadonlyMap<string, ParentText>,
): ReadonlyMap<string, ParentText> =>
  new Map(
    queue.flatMap((entry) =>
      entry.reply !== null &&
      entry.accountId === key.accountId &&
      isUnsentIn(entry, key.workspaceId, key.channelId)
        ? [
            [
              entry.reply.parentMessageId,
              known.get(entry.reply.parentMessageId) ?? noParentText,
            ] as const,
          ]
        : [],
    ),
  );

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

/** `entry` marked gone, or `entry` itself when it is already. */
const markedGone = (entry: UnsentMessage): UnsentMessage =>
  isGone(entry) ? entry : { ...entry, status: "not-sent", problem: "gone" };

/**
 * `queue` with every message of `workspaceId`, or of its channel
 * `channelId`, marked gone, waiting or not sent for another reason alike:
 * the server confirmed it is gone for the person, so none of them can be
 * sent, and "Messages not sent" is where they show. The same list when
 * there is nothing to mark.
 */
export const withGone = (
  queue: ReadonlyArray<UnsentMessage>,
  workspaceId: string,
  channelId?: string,
): ReadonlyArray<UnsentMessage> =>
  queue.some((entry) => isUnsentIn(entry, workspaceId, channelId) && !isGone(entry))
    ? queue.map((entry) => (isUnsentIn(entry, workspaceId, channelId) ? markedGone(entry) : entry))
    : queue;

/**
 * `queue` after the server listed the only workspaces the person is in
 * (`workspaceIds`): the messages of any other workspace are gone. The same
 * list when there is nothing to mark.
 */
export const withWorkspaceList = (
  queue: ReadonlyArray<UnsentMessage>,
  workspaceIds: ReadonlySet<string>,
): ReadonlyArray<UnsentMessage> =>
  queue.some((entry) => !workspaceIds.has(entry.workspaceId) && !isGone(entry))
    ? queue.map((entry) => (workspaceIds.has(entry.workspaceId) ? entry : markedGone(entry)))
    : queue;

/**
 * `queue` after the server listed the only channels the person is in, in
 * `workspaceId` (`channelIds`: a channel list, or the latest sequences),
 * and the conversations they can reach that the list leaves out
 * (`unlistedIds`, in practice hidden): the messages of any channel in
 * neither are gone, and a gone message of a listed channel is the
 * person's again, an ordinary "Not sent" message of that channel
 * (`was-gone`), which they may send again or delete there. The messages
 * of an unlisted conversation stay as they are: it is out of the list,
 * not lost, so a waiting one is sent by itself, which brings the
 * conversation back. The same list when nothing changes.
 *
 * Two exceptions: a message refused with `not-in-channel` or `archived`
 * stays as it is. Those 403s said the person can still see its channel (a
 * public one they are not in, or an archived channel hidden from the active
 * list); a 404 for that channel later makes it gone ({@link withGone}).
 */
export const withChannelList = (
  queue: ReadonlyArray<UnsentMessage>,
  workspaceId: string,
  channelIds: ReadonlySet<string>,
  unlistedIds: ReadonlySet<string>,
): ReadonlyArray<UnsentMessage> => {
  const next = (entry: UnsentMessage): UnsentMessage => {
    if (entry.workspaceId !== workspaceId || unlistedIds.has(entry.channelId)) {
      return entry;
    }
    if (!channelIds.has(entry.channelId)) {
      return entry.problem === "not-in-channel" || entry.problem === "archived"
        ? entry
        : markedGone(entry);
    }
    return isGone(entry) ? { ...entry, problem: "was-gone" } : entry;
  };
  return queue.some((entry) => next(entry) !== entry) ? queue.map(next) : queue;
};
