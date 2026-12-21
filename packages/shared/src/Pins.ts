import { Schema } from "effect";
import { ChannelId, channelPath } from "./Channels.ts";
import { MessageFile } from "./MessageFiles.ts";
import {
  DocSharedCard,
  MessageAuthor,
  MessageId,
  MessageMentions,
  MessagePin,
  messagePath,
  SlackAuthor,
} from "./Messages.ts";
import { maxFilesPerMessage } from "./messageFileRules.ts";
import { pinnedMessagesMaxLimit } from "./pinRules.ts";

/**
 * Pinned messages (`pinRules.ts` holds the limits and who may pin, without
 * Effect).
 *
 * A pin belongs to the channel, not to a person: everyone who can read the
 * channel sees the same pins, with who pinned each. Pinning or unpinning
 * stamps the message's `change`, so every app's change catch-up brings the
 * message with its `pinned` state, and the channel's room hears
 * `PinsChanged` with the channel's new count. Pins live in Zeke only:
 * nothing goes to Slack.
 */

export { MessagePin };

const Sequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const Position = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * `GET` a page of the channel's pins ({@link PinnedMessagesList}), newest
 * pin first: `limit` is 1 to {@link pinnedMessagesMaxLimit}, `cursor` the
 * `nextCursor` of the page before. Whoever can read the channel may,
 * someone who only views a public channel too. Anything else in the query
 * is a 400.
 */
export const channelPinsPath = (
  workspaceId: string,
  channelId: string,
  options: { readonly limit?: number; readonly cursor?: string } = {},
) => {
  const query = new URLSearchParams();
  if (options.limit !== undefined) {
    query.set("limit", String(options.limit));
  }
  if (options.cursor !== undefined) {
    query.set("cursor", options.cursor);
  }
  const text = query.toString();
  const path = `${channelPath(workspaceId, channelId)}/pins`;
  return text === "" ? path : `${path}?${text}`;
};

/**
 * `PUT` pins the message, `DELETE` unpins it; both answer
 * {@link PinMessageResult} and change nothing when it already is (or is
 * not) pinned. Only whoever is in the channel, while it is not archived
 * (403 `ChannelArchived`); in a named channel the workspace's owners and
 * admins may also unpin. Someone who only views a public channel is told
 * to join first (403 `WorkspaceActionNotAllowed`). A message that is not a
 * message of this channel, deleted, or past what the channel keeps is the
 * one 404 `MessageNotFound`; a history line is 400 {@link MessageNotPinnable};
 * a pin past `maxPinnedMessagesPerChannel` is 409 {@link PinLimitReached}.
 */
export const messagePinPath = (workspaceId: string, channelId: string, messageId: string) =>
  `${messagePath(workspaceId, channelId, messageId)}/pin`;

/**
 * One pinned message, with what a pinned card shows and what a jump to it
 * needs: its place (`sequence`, `position`, and for a reply its thread's
 * `parentMessageId`), its text with what it mentions (names now), author
 * as `Message` has them, when it was written and last edited, its replies
 * and files, its doc card for a card (`docShared`, else `null`), who pinned
 * it and when, and whether the person reading saved it (`isSaved`).
 */
export const PinnedMessageItem = Schema.Struct({
  id: MessageId,
  channelId: ChannelId,
  sequence: Sequence,
  position: Position,
  parentMessageId: Schema.NullOr(MessageId),
  text: Schema.String,
  mentions: Schema.NullOr(MessageMentions),
  author: Schema.NullOr(MessageAuthor),
  slackAuthor: Schema.NullOr(SlackAuthor),
  createdAt: Schema.DateTimeUtcFromString,
  editedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  replyCount: Count,
  files: Schema.Array(MessageFile).check(Schema.isMaxLength(maxFilesPerMessage)),
  docShared: Schema.NullOr(DocSharedCard),
  pinnedByUserId: Schema.NullOr(Schema.String),
  pinnedByName: Schema.NullOr(Schema.String),
  pinnedAt: Schema.DateTimeUtcFromString,
  isSaved: Schema.Boolean,
});

export type PinnedMessageItem = typeof PinnedMessageItem.Type;

/**
 * A page of the channel's pins, newest pin first. `totalCount` is how many
 * pins the channel shows now (the same count as `Channel.pinnedCount`),
 * whatever the page; `nextCursor` is where the next page starts, `null` on
 * the last. Hand it back unchanged.
 */
export const PinnedMessagesList = Schema.TaggedStruct("PinnedMessagesList", {
  items: Schema.Array(PinnedMessageItem).check(Schema.isMaxLength(pinnedMessagesMaxLimit)),
  totalCount: Count,
  nextCursor: Schema.NullOr(Schema.String),
});

export type PinnedMessagesList = typeof PinnedMessagesList.Type;

/**
 * The answer to a pin or an unpin: whether the message is pinned now, the
 * channel's count of shown pins, and the pin (`null` when unpinned).
 */
export const PinMessageResult = Schema.TaggedStruct("PinMessageResult", {
  pinned: Schema.Boolean,
  pinnedCount: Count,
  pin: Schema.NullOr(MessagePin),
});

export type PinMessageResult = typeof PinMessageResult.Type;

/**
 * A pin past `maxPinnedMessagesPerChannel` (`pinLimitRefusal`). The server
 * answers 409.
 */
export class PinLimitReached extends Schema.TaggedError<
  PinLimitReached,
  { readonly brand: unique symbol }
>()("PinLimitReached", { message: Schema.String }) {}

/**
 * The entry is not a message that can be pinned: a conversation's history
 * line or a Slack link's line (`messageNotPinnableRefusal`). The server
 * answers 400.
 */
export class MessageNotPinnable extends Schema.TaggedError<
  MessageNotPinnable,
  { readonly brand: unique symbol }
>()("MessageNotPinnable", { message: Schema.String }) {}
