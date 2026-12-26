import { Schema } from "effect";
import { ChannelId } from "./Channels.ts";
import { DocCommentId } from "./DocComments.ts";
import { type DocKind, docKindsQueryName } from "./docRules.ts";
import { DocId } from "./Docs.ts";
import {
  docCommentInboxReasons,
  inboxFilterValues,
  inboxItemKinds,
  inboxMessageItemKinds,
  inboxReactorsNamed,
} from "./inboxFilters.ts";
import {
  DocSharedCard,
  MessageAuthor,
  MessageId,
  MessageReactionPerson,
  ShownEmoji,
  SlackAuthor,
} from "./Messages.ts";
import { SavedItemId, SavedReminderAt } from "./SavedItems.ts";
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
 * - A doc comment: someone else's comment or reply that concerns them,
 *   grouped per comment, by the newest: a mention of them, a comment on
 *   their doc, or a reply in a comment they own or wrote in. Only while
 *   they have `comment` or `edit` on the doc now (never a viewer); marked
 *   read by the comment, so a newer reply is unread again.
 * - A doc public link: someone else turned on the public link of a doc
 *   the person owns. Only while the link is on; turning it on again is
 *   unread again.
 * - A saved reminder: a message the person saved whose reminder has fired
 *   (`SavedItems.ts`), by when it fired, until they complete, archive or
 *   remove it or set a new reminder, which is unread again once it fires.
 *
 * Only what they may read now, never in a channel they muted, never a
 * deleted message or their own (a reminder they asked for shows for both a
 * muted channel and their own message). Read state (`isUnread`) follows what they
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

/** The kind of an Inbox item about a message (`inboxMessageItemKinds`). */
export const InboxMessageItemKind = Schema.Literals(inboxMessageItemKinds);

export type InboxMessageItemKind = typeof InboxMessageItemKind.Type;

/** Why a doc comment is in the Inbox (`docCommentInboxReasons`). */
export const DocCommentInboxReason = Schema.Literals(docCommentInboxReasons);

export type DocCommentInboxReason = typeof DocCommentInboxReason.Type;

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
 * `unreadsOnly` keeps the unread items; `includeDocs` adds doc comment
 * items, `includePublicDocLinks` doc public link items and
 * `includeSavedReminders` saved reminder items to the page and
 * the unread count (builds from before each kind decode `InboxPage`
 * strictly, so the server leaves each out unless asked); doc comment
 * items are only on docs of `kinds` (prose docs only when left out);
 * `limit` is 1 to `inboxMaxLimit`
 * (`inboxPageSize` by default); `before` is the `nextBefore` of the page
 * before. Anything else in the query is a 400.
 */
export const workspaceInboxPath = (
  workspaceId: string,
  options: {
    readonly filter?: InboxFilter;
    readonly unreadsOnly?: boolean;
    readonly includeDocs?: boolean;
    readonly includePublicDocLinks?: boolean;
    readonly includeSavedReminders?: boolean;
    /** The doc kinds the client can open; prose docs only when left out. */
    readonly kinds?: ReadonlyArray<DocKind>;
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
  if (options.includeDocs === true) {
    query.set("includeDocs", "1");
  }
  if (options.includePublicDocLinks === true) {
    query.set("includePublicDocLinks", "1");
  }
  if (options.includeSavedReminders === true) {
    query.set("includeSavedReminders", "1");
  }
  if (options.kinds !== undefined) {
    query.set(docKindsQueryName, options.kinds.join(","));
  }
  const text = query.toString();
  const path = `${workspacePath(workspaceId)}/inbox`;
  return text === "" ? path : `${path}?${text}`;
};

/**
 * `POST` one item read ({@link MarkInboxItemReadRequest}), answered with
 * {@link InboxItemRead}. Whoever can read the item's channel may; a doc
 * comment item, whoever has `comment` or `edit` on its doc; a doc public
 * link item, the doc's owner. The
 * person's own connections in the workspace then hear `InboxChanged`.
 */
export const workspaceInboxReadPath = (workspaceId: string) =>
  `${workspacePath(workspaceId)}/inbox/read`;

/**
 * `POST`, with no body: every item of the Inbox read now, answered with
 * {@link InboxMarkedAllRead}. Later activity is unread again. The
 * person's own connections in the workspace then hear `InboxChanged`.
 * With `includeDocs` the unread count answered counts doc comments, with
 * `includePublicDocLinks` doc public links, and with
 * `includeSavedReminders` saved reminders, as `workspaceInboxPath` does.
 */
export const workspaceInboxMarkAllReadPath = (
  workspaceId: string,
  options: {
    readonly includeDocs?: boolean;
    readonly includePublicDocLinks?: boolean;
    readonly includeSavedReminders?: boolean;
    readonly kinds?: ReadonlyArray<DocKind>;
  } = {},
) => {
  const query = new URLSearchParams();
  if (options.includeDocs === true) {
    query.set("includeDocs", "1");
  }
  if (options.includePublicDocLinks === true) {
    query.set("includePublicDocLinks", "1");
  }
  if (options.includeSavedReminders === true) {
    query.set("includeSavedReminders", "1");
  }
  if (options.kinds !== undefined) {
    query.set(docKindsQueryName, options.kinds.join(","));
  }
  const text = query.toString();
  const path = `${workspacePath(workspaceId)}/inbox/mark-all-read`;
  return text === "" ? path : `${path}?${text}`;
};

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

/**
 * A comment on a doc, with its replies, that concerns the person (see the
 * top of this file). `activityAt` is the newest such comment or reply;
 * `reason` and `author` are that one's, and `excerpt` the start of its
 * text (`threadExcerptLength`), `excerptCut` whether there is more.
 * `quote` is the start of the text the comment is on (`""` for none);
 * `replyCount` counts every reply. It has no channel: it opens the doc.
 */
export const InboxDocComment = Schema.TaggedStruct("InboxDocComment", {
  itemKey: Schema.String,
  activityAt: Schema.DateTimeUtcFromString,
  isUnread: Schema.Boolean,
  docId: DocId,
  docTitle: Schema.String,
  commentId: DocCommentId,
  reason: DocCommentInboxReason,
  author: MessageAuthor,
  quote: Schema.String,
  excerpt: Schema.String,
  excerptCut: Schema.Boolean,
  replyCount: Count,
});

export type InboxDocComment = typeof InboxDocComment.Type;

/**
 * Someone else turned on the public link of a doc the person owns, so
 * anyone with its address can read it. `activityAt` is when they turned
 * it on; `enabledBy` is who. Gone once the link is off, the doc deleted or
 * made Private. It has no channel: it opens the doc.
 */
export const InboxDocPublicLink = Schema.TaggedStruct("InboxDocPublicLink", {
  itemKey: Schema.String,
  activityAt: Schema.DateTimeUtcFromString,
  isUnread: Schema.Boolean,
  docId: DocId,
  docTitle: Schema.String,
  enabledBy: MessageAuthor,
});

export type InboxDocPublicLink = typeof InboxDocPublicLink.Type;

/**
 * A message the person saved whose reminder has fired. `activityAt` is
 * when it fired. `savedItemId` is what completing it or a new reminder
 * changes (`savedItemPath`). The message is as `InboxMention` has it, with
 * its doc card for a card (`docShared`, else `null`), whose text is empty.
 */
export const InboxSavedReminder = Schema.TaggedStruct("InboxSavedReminder", {
  ...itemFields,
  savedItemId: SavedItemId,
  messageId: MessageId,
  sequence: Sequence,
  parentMessageId: Schema.NullOr(MessageId),
  author: Schema.NullOr(MessageAuthor),
  slackAuthor: Schema.NullOr(SlackAuthor),
  excerpt: Schema.String,
  excerptCut: Schema.Boolean,
  createdAt: Schema.DateTimeUtcFromString,
  fileCount: Count,
  docShared: Schema.NullOr(DocSharedCard),
});

export type InboxSavedReminder = typeof InboxSavedReminder.Type;

/** One item of the Inbox. */
export const InboxItem = Schema.Union([
  InboxMention,
  InboxThread,
  InboxReaction,
  InboxDocComment,
  InboxDocPublicLink,
  InboxSavedReminder,
]);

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
 * The JSON body of `POST …/inbox/read` for an item about a message: its
 * kind, channel, and message (a thread's parent). For a thread,
 * `lastReplySequence` is the last reply the person saw (the item's), so a
 * reply that came since stays new; left out, the thread's last reply.
 * For a saved reminder, `remindedAt` is when the one the person saw fired
 * (the item's `activityAt`), so one that fired since stays unread; left
 * out, the last. Only a client that shows saved reminders marks one, so the unread count
 * answered to that always counts them.
 */
export const MarkInboxMessageItemReadRequest = Schema.Struct({
  kind: InboxMessageItemKind,
  channelId: ChannelId,
  messageId: MessageId,
  lastReplySequence: Schema.optionalKey(SeenSequence),
  remindedAt: Schema.optionalKey(SavedReminderAt),
  /** Whether the unread count answered counts doc comments (`workspaceInboxPath`). */
  includeDocs: Schema.optionalKey(Schema.Boolean),
  /** Whether the unread count answered counts doc public links (`workspaceInboxPath`). */
  includePublicDocLinks: Schema.optionalKey(Schema.Boolean),
  /** Whether the unread count answered counts saved reminders (`workspaceInboxPath`). */
  includeSavedReminders: Schema.optionalKey(Schema.Boolean),
});

export type MarkInboxMessageItemReadRequest = typeof MarkInboxMessageItemReadRequest.Type;

/**
 * The JSON body of `POST …/inbox/read` for a doc comment item: its doc
 * and comment, read up to now, so a newer reply is unread again. Only a
 * client that shows doc comments sends one, so the unread count answered
 * always counts them; doc public links only with `includePublicDocLinks`.
 */
export const MarkInboxDocCommentReadRequest = Schema.Struct({
  kind: Schema.Literal("doc_comment"),
  docId: DocId,
  commentId: DocCommentId,
  /** Whether the unread count answered counts doc public links (`workspaceInboxPath`). */
  includePublicDocLinks: Schema.optionalKey(Schema.Boolean),
  /** Whether the unread count answered counts saved reminders (`workspaceInboxPath`). */
  includeSavedReminders: Schema.optionalKey(Schema.Boolean),
});

export type MarkInboxDocCommentReadRequest = typeof MarkInboxDocCommentReadRequest.Type;

/**
 * The JSON body of `POST …/inbox/read` for a doc public link item: its
 * doc. Only its owner has one, and only a client that shows doc public
 * links sends one, so the unread count answered always counts them; doc
 * comments unless `includeDocs` is `false` (every such client shows them).
 */
export const MarkInboxDocPublicLinkReadRequest = Schema.Struct({
  kind: Schema.Literal("doc_public_link"),
  docId: DocId,
  /** Whether the unread count answered counts doc comments; `true` when left out. */
  includeDocs: Schema.optionalKey(Schema.Boolean),
  /** Whether the unread count answered counts saved reminders (`workspaceInboxPath`). */
  includeSavedReminders: Schema.optionalKey(Schema.Boolean),
});

export type MarkInboxDocPublicLinkReadRequest = typeof MarkInboxDocPublicLinkReadRequest.Type;

/** The JSON body of `POST …/inbox/read`: one item, by its kind. Other fields are ignored. */
export const MarkInboxItemReadRequest = Schema.Union([
  MarkInboxMessageItemReadRequest,
  MarkInboxDocCommentReadRequest,
  MarkInboxDocPublicLinkReadRequest,
]);

export type MarkInboxItemReadRequest = typeof MarkInboxItemReadRequest.Type;

/** The answer to marking an item about a message read, with the Inbox's unread count after it. */
export const InboxMessageItemRead = Schema.TaggedStruct("InboxItemRead", {
  kind: InboxMessageItemKind,
  channelId: ChannelId,
  messageId: MessageId,
  unreadCount: Count,
});

/** The answer to marking a doc comment item read, with the Inbox's unread count after it. */
export const InboxDocCommentRead = Schema.TaggedStruct("InboxItemRead", {
  kind: Schema.Literal("doc_comment"),
  docId: DocId,
  commentId: DocCommentId,
  unreadCount: Count,
});

/** The answer to marking a doc public link item read, with the Inbox's unread count after it. */
export const InboxDocPublicLinkRead = Schema.TaggedStruct("InboxItemRead", {
  kind: Schema.Literal("doc_public_link"),
  docId: DocId,
  unreadCount: Count,
});

/** The answer to marking one item read: as the request named it, with the unread count after it. */
export const InboxItemRead = Schema.Union([
  InboxMessageItemRead,
  InboxDocCommentRead,
  InboxDocPublicLinkRead,
]);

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
