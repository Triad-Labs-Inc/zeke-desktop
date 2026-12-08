import { Schema } from "effect";
import { ChannelId } from "./Channels.ts";
import { inboxFilterValues, inboxItemKinds, inboxReactorsNamed } from "./inboxFilters.ts";
import {
  MessageAuthor,
  MessageId,
  MessageReactionPerson,
  ShownEmoji,
  SlackAuthor,
} from "./Messages.ts";
import { placeFields, threadPreviewFields } from "./Threads.ts";
import { workspacePath } from "./Workspaces.ts";

/**
 * The Inbox: one list, newest first, of what concerns the person across a
 * workspace, and what they have read of it.
 *
 * - A mention: a message that counts as a mention for them (`@name`,
 *   `@channel` or `@here`, as `message_mentions` counts it).
 * - A thread: a thread they follow (`Threads.ts`) with a reply by someone
 *   else, by its last reply.
 * - A reaction: someone else's reactions to one of their own messages,
 *   grouped per message, by the newest.
 *
 * Only what they may read now, never in a channel they muted, never a
 * deleted message or their own. Read state (`isUnread`) follows what they
 * read elsewhere: a mention is read once the channel (or its thread) is
 * read past it, a thread once its replies are seen, and any item once
 * marked read here or covered by "Mark all as read". Reading the Inbox
 * never moves a channel's read position, and a reaction never counts as
 * unread anywhere else.
 */

const Sequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const SeenSequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** What the Inbox lists (`inboxFilterValues`). */
export const InboxFilter = Schema.Literals(inboxFilterValues);

export type InboxFilter = typeof InboxFilter.Type;

/** The kind of an Inbox item (`inboxItemKinds`). */
export const InboxItemKind = Schema.Literals(inboxItemKinds);

export type InboxItemKind = typeof InboxItemKind.Type;

/**
 * Where a page of the Inbox continues: the last item of the page before,
 * by its activity time exactly as the server stored it (to the
 * microsecond, which a `Date` would cut) and its key. Hand back the
 * `nextBefore` of the page before, unchanged.
 */
export const InboxCursor = Schema.Struct({
  activityAt: Schema.String,
  itemKey: Schema.String,
});

export type InboxCursor = typeof InboxCursor.Type;

/**
 * `GET` a page of the person's Inbox in the workspace ({@link InboxPage}),
 * newest activity first. `filter` keeps one kind (`all` by default);
 * `unreadsOnly` keeps the unread items; `limit` is 1 to `inboxMaxLimit`
 * (`inboxPageSize` by default); `before` is the `nextBefore` of the page
 * before. Anything else in the query is a 400.
 */
export const workspaceInboxPath = (
  workspaceId: string,
  options: {
    readonly filter?: InboxFilter;
    readonly unreadsOnly?: boolean;
    readonly limit?: number;
    readonly before?: InboxCursor;
  } = {},
) => {
  const query = new URLSearchParams();
  if (options.filter !== undefined && options.filter !== "all") {
    query.set("filter", options.filter);
  }
  if (options.unreadsOnly === true) {
    query.set("unreadsOnly", "1");
  }
  if (options.limit !== undefined) {
    query.set("limit", String(options.limit));
  }
  if (options.before !== undefined) {
    query.set("beforeActivityAt", options.before.activityAt);
    query.set("beforeItemKey", options.before.itemKey);
  }
  const text = query.toString();
  const path = `${workspacePath(workspaceId)}/inbox`;
  return text === "" ? path : `${path}?${text}`;
};

/**
 * `POST` one item read ({@link MarkInboxItemReadRequest}), answered with
 * {@link InboxItemRead}. Whoever can read the item's channel may. The
 * person's own connections in the workspace then hear `InboxChanged`.
 */
export const workspaceInboxReadPath = (workspaceId: string) =>
  `${workspacePath(workspaceId)}/inbox/read`;

/**
 * `POST`, with no body: every item of the Inbox read now, answered with
 * {@link InboxMarkedAllRead}. Later activity is unread again. The
 * person's own connections in the workspace then hear `InboxChanged`.
 */
export const workspaceInboxMarkAllReadPath = (workspaceId: string) =>
  `${workspacePath(workspaceId)}/inbox/mark-all-read`;

/**
 * What every item has: its key (`inboxItemKeyOf`), the time it is ordered
 * by, whether it is unread for the person, and where it is
 * (`placeFields`).
 */
const itemFields = {
  itemKey: Schema.String,
  activityAt: Schema.DateTimeUtcFromString,
  isUnread: Schema.Boolean,
  ...placeFields,
};

/** How a message mentions the person: by name, `@channel`, or `@here`. */
export const InboxMentionKind = Schema.Literals(["direct", "channel", "here"]);

export type InboxMentionKind = typeof InboxMentionKind.Type;

/**
 * A message that mentions the person. `activityAt` is when it was sent.
 * `parentMessageId` is its thread's parent for a reply, else `null`.
 * `author`/`slackAuthor` follow `Message`'s rule; `excerpt` is the start
 * of its text (`threadExcerptLength`), `excerptCut` whether there is more.
 */
export const InboxMention = Schema.TaggedStruct("InboxMention", {
  ...itemFields,
  messageId: MessageId,
  sequence: Sequence,
  parentMessageId: Schema.NullOr(MessageId),
  mentionKind: InboxMentionKind,
  author: Schema.NullOr(MessageAuthor),
  slackAuthor: Schema.NullOr(SlackAuthor),
  excerpt: Schema.String,
  excerptCut: Schema.Boolean,
  createdAt: Schema.DateTimeUtcFromString,
  fileCount: Count,
});

export type InboxMention = typeof InboxMention.Type;

/**
 * A thread the person follows with a reply by someone else. `activityAt`
 * is its last reply's time. The rest is as `FollowedThreadItem` has it
 * (`threadPreviewFields`); `isUnread` is `threadHasNewReplies`' answer,
 * unless the Inbox marked it read since.
 */
export const InboxThread = Schema.TaggedStruct("InboxThread", {
  ...itemFields,
  ...threadPreviewFields,
});

export type InboxThread = typeof InboxThread.Type;

/** One emoji of a reaction item: how many people other than the person reacted with it. */
export const InboxReactionEmoji = Schema.Struct({
  emoji: ShownEmoji,
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});

export type InboxReactionEmoji = typeof InboxReactionEmoji.Type;

/**
 * Other people's reactions to one of the person's own messages.
 * `activityAt` is the newest reaction's time (`lastReactedAt`). `emojis`
 * are in the order they were first used; `reactors` names up to
 * `inboxReactorsNamed` of the people, newest first, as reactions name
 * them (someone only in Slack is `slack:` and their Slack person's id);
 * `totalReactorCount` counts them all.
 */
export const InboxReaction = Schema.TaggedStruct("InboxReaction", {
  ...itemFields,
  messageId: MessageId,
  messageSequence: Sequence,
  parentMessageId: Schema.NullOr(MessageId),
  messageExcerpt: Schema.String,
  messageExcerptCut: Schema.Boolean,
  messageFileCount: Count,
  emojis: Schema.Array(InboxReactionEmoji),
  reactors: Schema.Array(MessageReactionPerson).check(Schema.isMaxLength(inboxReactorsNamed)),
  totalReactorCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  lastReactedAt: Schema.DateTimeUtcFromString,
});

export type InboxReaction = typeof InboxReaction.Type;

/** One item of the Inbox. */
export const InboxItem = Schema.Union([InboxMention, InboxThread, InboxReaction]);

export type InboxItem = typeof InboxItem.Type;

/**
 * A page of the Inbox, newest activity first. `hasMore` says whether
 * older items follow, from `nextBefore` (`null` on the last page).
 * `unreadCount` is how many items of the whole Inbox are unread, whatever
 * page or filter was asked, up to `unreadCountCap`, so the app can badge
 * the Inbox.
 */
export const InboxPage = Schema.TaggedStruct("InboxPage", {
  items: Schema.Array(InboxItem),
  hasMore: Schema.Boolean,
  nextBefore: Schema.NullOr(InboxCursor),
  unreadCount: Count,
});

export type InboxPage = typeof InboxPage.Type;

/**
 * The JSON body of `POST …/inbox/read`: the item, by its kind, channel,
 * and message (a thread's parent). For a thread, `lastReplySequence` is
 * the last reply the person saw (the item's), so a reply that came since
 * stays new; left out, the thread's last reply. Other fields are ignored.
 */
export const MarkInboxItemReadRequest = Schema.Struct({
  kind: InboxItemKind,
  channelId: ChannelId,
  messageId: MessageId,
  lastReplySequence: Schema.optionalKey(SeenSequence),
});

export type MarkInboxItemReadRequest = typeof MarkInboxItemReadRequest.Type;

/** The answer to marking one item read, with the Inbox's unread count after it. */
export const InboxItemRead = Schema.TaggedStruct("InboxItemRead", {
  kind: InboxItemKind,
  channelId: ChannelId,
  messageId: MessageId,
  unreadCount: Count,
});

export type InboxItemRead = typeof InboxItemRead.Type;

/**
 * The answer to "Mark all as read": the time stored (activity until then
 * is read), and the Inbox's unread count after it, 0 unless something
 * newer arrived meanwhile.
 */
export const InboxMarkedAllRead = Schema.TaggedStruct("InboxMarkedAllRead", {
  markedAllReadAt: Schema.DateTimeUtcFromString,
  unreadCount: Count,
});

export type InboxMarkedAllRead = typeof InboxMarkedAllRead.Type;
