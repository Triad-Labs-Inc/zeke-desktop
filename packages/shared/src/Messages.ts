import { Schema } from "effect";
import { ChannelId, channelPath } from "./Channels.ts";
import { formatCharacterCount, messageMaxLength, messageTextProblem } from "./messageText.ts";
import { workspacePath } from "./Workspaces.ts";

/**
 * The server path for a channel's messages: `POST` sends one, `GET` reads
 * a page of them. Build a `GET` with {@link messagesBeforePath} or
 * {@link messagesAfterPath}, never by hand: the server refuses any query it
 * does not expect.
 */
export const channelMessagesPath = (workspaceId: string, channelId: string) =>
  `${channelPath(workspaceId, channelId)}/messages`;

/** How many messages a page holds when the request names no `limit`. */
export const messagePageSize = 50;

/** The largest `limit` a page request may name. A larger one is refused, not cut down. */
export const messagePageMaxLimit = 100;

/** `path` with the query `parameters` holds, leaving out the ones that are `undefined`. */
const withQuery = (path: string, parameters: Record<string, number | undefined>) => {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(parameters)) {
    if (value !== undefined) {
      query.set(name, String(value));
    }
  }
  const text = query.toString();
  return text === "" ? path : `${path}?${text}`;
};

/**
 * `GET` the page of messages just before sequence `before`, or the newest
 * page when `before` is left out. Scrolling back asks again with `before`
 * set to the first sequence of the page it has. See {@link MessagePage}.
 */
export const messagesBeforePath = (
  workspaceId: string,
  channelId: string,
  options: { readonly before?: number; readonly limit?: number } = {},
) =>
  withQuery(channelMessagesPath(workspaceId, channelId), {
    before: options.before,
    limit: options.limit,
  });

/**
 * `GET` the page of messages just after sequence `after`, to catch up from
 * the last message the app has (`after: 0` reads from the start). See
 * {@link MessagePage}.
 */
export const messagesAfterPath = (
  workspaceId: string,
  channelId: string,
  options: { readonly after: number; readonly limit?: number },
) =>
  withQuery(channelMessagesPath(workspaceId, channelId), {
    after: options.after,
    limit: options.limit,
  });

/** A message id: a UUID the server gives each message it saves. */
const MessageId = Schema.String.check(Schema.isUUID());

type MessageId = typeof MessageId.Type;

/**
 * The id the desktop app gives a message before sending it: a random UUID.
 * Sending the same id again, in the same channel as the same person,
 * answers the message already saved and saves nothing new, so a retry after
 * a lost answer never posts a message twice.
 */
export const ClientMessageId = Schema.String.check(Schema.isUUID());

export type ClientMessageId = typeof ClientMessageId.Type;

/**
 * A message's place in its channel: 1 for the first message, then each
 * message one more than the one before, with no gaps. Postgres gives it out
 * when it saves the message.
 */
const MessageSequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** A channel's latest sequence: 0 when it has no message yet. */
const LatestSequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** What each problem of `messageText.ts` says when the server refuses a text. */
const problemMessages = {
  empty: "A message needs at least one character that is not a space.",
  "too-long": `A message holds at most ${formatCharacterCount(messageMaxLength)} characters.`,
  "not-storable": "A message cannot hold a NUL character or a lone surrogate.",
} as const;

/**
 * The text of a message being sent: Markdown, exactly as typed. See
 * `messageText.ts` for the rule; nothing is trimmed or normalised.
 */
export const MessageText = Schema.String.check(
  Schema.makeFilter((text: string) => {
    const problem = messageTextProblem(text);
    return problem === undefined ? undefined : problemMessages[problem];
  }),
);

/** The JSON body of `POST /api/workspaces/<id>/channels/<channelId>/messages`. */
export const SendMessageRequest = Schema.Struct({
  clientMessageId: ClientMessageId,
  text: MessageText,
});

export type SendMessageRequest = typeof SendMessageRequest.Type;

/**
 * The person who wrote a message, with the name and picture their account
 * has now. It is a tagged struct on purpose: agents will write messages
 * too, and their author will be a second member of a union with this one.
 */
export const MessageAuthor = Schema.TaggedStruct("Person", {
  userId: Schema.String,
  name: Schema.String,
  image: Schema.NullOr(Schema.String),
});

export type MessageAuthor = typeof MessageAuthor.Type;

/** A person a history line names, with the name their account has now. */
export const MessageEventPerson = Schema.Struct({
  userId: Schema.String,
  name: Schema.String,
});

export type MessageEventPerson = typeof MessageEventPerson.Type;

/**
 * What an entry that is not a written message says. Today one kind: the
 * history line of a conversation, "Ada added Linus and Grace", written by
 * the server when people are added (the author is who added them), in the
 * new conversation and in the one it was made from. `people` are the added
 * people whose accounts still exist; `sharedHistory` says whether the new
 * conversation got a copy of the earlier messages. Only the server writes
 * one: no send request can.
 */
export const MessageEvent = Schema.TaggedStruct("PeopleAdded", {
  people: Schema.Array(MessageEventPerson),
  sharedHistory: Schema.Boolean,
});

export type MessageEvent = typeof MessageEvent.Type;

/**
 * A message in a channel. Messages are only ever added: none is edited or
 * deleted. A message stays when its author leaves the channel or the
 * workspace, still with their name.
 */
export const Message = Schema.TaggedStruct("Message", {
  id: MessageId,
  channelId: ChannelId,
  sequence: MessageSequence,
  clientMessageId: ClientMessageId,
  /** `null` when the account that wrote it no longer exists. */
  author: Schema.NullOr(MessageAuthor),
  /**
   * The Markdown exactly as it was sent. A plain string here, not
   * `MessageText`, so a message saved under an older rule still reads.
   */
  text: Schema.String,
  /** When the server saved it, by Postgres' clock. */
  createdAt: Schema.DateTimeUtcFromString,
  /**
   * `null` for a written message. For a history line ({@link MessageEvent})
   * what it says, and `text` is empty.
   */
  event: Schema.NullOr(MessageEvent),
});

export type Message = typeof Message.Type;

/**
 * `GET /api/workspaces/<id>/channels/<channelId>/messages`: one page of a
 * channel's messages.
 *
 * - `messages` is always in ascending order of sequence, whichever way the
 *   page was read.
 * - `latestSequence` is the channel's latest sequence when the page was
 *   read, 0 when it has no message. It is never less than the largest
 *   sequence in `messages`.
 * - `hasMore`, for the newest page and a `before` page: whether older
 *   messages exist before the first message of this page. For an `after`
 *   page: whether more messages exist after the last message of this page,
 *   so the caller asks again with `after` set to that last sequence until
 *   `hasMore` is false.
 */
export const MessagePage = Schema.TaggedStruct("MessagePage", {
  messages: Schema.Array(Message),
  latestSequence: LatestSequence,
  hasMore: Schema.Boolean,
});

export type MessagePage = typeof MessagePage.Type;

/**
 * The answer to sending a message: the saved message (the one saved before,
 * for a retry with the same `clientMessageId`) and the channel's latest
 * sequence, which can be past the message's own when others posted since.
 */
export const MessageSent = Schema.TaggedStruct("MessageSent", {
  message: Message,
  latestSequence: LatestSequence,
});

export type MessageSent = typeof MessageSent.Type;

/**
 * `GET` the latest sequence of each channel the signed-in person is in, in
 * one workspace: what the desktop app asks after every reconnect, to learn
 * which channels moved on while it was away. See {@link ChannelSequences}.
 */
export const channelSequencesPath = (workspaceId: string) =>
  `${workspacePath(workspaceId)}/channel-sequences`;

/** One channel's latest sequence: 0 when it has no message yet. */
export const ChannelSequence = Schema.Struct({
  channelId: ChannelId,
  latestSequence: LatestSequence,
});

export type ChannelSequence = typeof ChannelSequence.Type;

/**
 * `GET /api/workspaces/<id>/channel-sequences`: every channel the person
 * is in and every conversation in their list, as `GET …/channels` lists
 * them, each with its latest sequence. Public channels they only see are
 * left out: the app keeps no copy of those, and reads one again when it is
 * opened. `unlistedConversationIds` are as in `ChannelList`: reachable,
 * out of the list, not lost.
 */
export const ChannelSequences = Schema.TaggedStruct("ChannelSequences", {
  channels: Schema.Array(ChannelSequence),
  unlistedConversationIds: Schema.Array(ChannelId),
});

export type ChannelSequences = typeof ChannelSequences.Type;
