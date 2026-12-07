import { Schema } from "effect";
import {
  ChannelId,
  ChannelKind,
  channelPath,
  ChannelVisibility,
  ConversationPerson,
  ConversationSlackPerson,
} from "./Channels.ts";
import { MessageAuthor, MessageId, SlackAuthor, ThreadReplier } from "./Messages.ts";
import { maxRecentRepliers } from "./threadSummaries.ts";
import { workspacePath } from "./Workspaces.ts";

/**
 * Following threads, and the workspace's list of the threads a person
 * follows (the "Threads" view).
 *
 * A person follows a thread when they wrote its parent, replied in it, a
 * reply named them, or they chose to follow it; they may stop following
 * any of these, and only their own reply or following again turns it back
 * on (a later mention leaves it off).
 */

const SeenSequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Sequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const FileCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * `PUT` whether the person follows the thread of message `parentMessageId`
 * ({@link SetThreadFollowRequest}), answered with {@link ThreadFollowState}.
 * Whoever can read the channel may, someone who only views a public
 * channel too. A message that is not a thread parent of this channel (a
 * reply, a history line, a deleted message whose thread is gone, an id
 * that is not one) is the one 404 `MessageNotFound`. The person's other
 * computers hear `ThreadFollow`.
 */
export const threadFollowPath = (workspaceId: string, channelId: string, parentMessageId: string) =>
  `${channelPath(workspaceId, channelId)}/threads/${encodeURIComponent(parentMessageId)}/follow`;

/** The JSON body of `PUT …/threads/<parentMessageId>/follow`. Other fields are ignored. */
export const SetThreadFollowRequest = Schema.Struct({
  following: Schema.Boolean,
});

export type SetThreadFollowRequest = typeof SetThreadFollowRequest.Type;

/**
 * The answer to following or unfollowing a thread: whether the person
 * follows it now, and the seen position stored, 0 when not following.
 * Following moves the seen position to the thread's last reply, so
 * nothing already there shows as new.
 */
export const ThreadFollowState = Schema.TaggedStruct("ThreadFollowState", {
  channelId: ChannelId,
  parentMessageId: MessageId,
  following: Schema.Boolean,
  lastSeenSequence: SeenSequence,
});

export type ThreadFollowState = typeof ThreadFollowState.Type;

/** How many followed threads one page holds when the request does not say. */
export const followedThreadsPageSize = 30;

/** The most followed threads one page may hold. */
export const followedThreadsMaxLimit = 100;

/**
 * Where a page of followed threads continues: the last thread of the page
 * before, by its last reply's time exactly as the server stored it (to the
 * microsecond, which a `Date` would cut) and its parent's id. Hand back
 * the `nextBefore` of the page before, unchanged.
 */
export const FollowedThreadsCursor = Schema.Struct({
  lastReplyAt: Schema.String,
  parentMessageId: MessageId,
});

export type FollowedThreadsCursor = typeof FollowedThreadsCursor.Type;

/**
 * `GET` a page of the threads the person follows across the workspace
 * ({@link FollowedThreadList}), newest last reply first: the threads of
 * the channels and conversations they are in, and for anyone but a guest,
 * of the public channels they can read. `unreadsOnly` keeps only the
 * threads with a reply they have not seen (see `threadHasNewReplies`);
 * `limit` is 1 to {@link followedThreadsMaxLimit}
 * ({@link followedThreadsPageSize} by default); `before` is the
 * `nextBefore` of the page before. Anything else in the query is a 400.
 */
export const workspaceThreadsPath = (
  workspaceId: string,
  options: {
    readonly unreadsOnly?: boolean;
    readonly limit?: number;
    readonly before?: FollowedThreadsCursor;
  } = {},
) => {
  const query = new URLSearchParams();
  if (options.unreadsOnly === true) {
    query.set("unreadsOnly", "1");
  }
  if (options.limit !== undefined) {
    query.set("limit", String(options.limit));
  }
  if (options.before !== undefined) {
    query.set("beforeLastReplyAt", options.before.lastReplyAt);
    query.set("beforeParentId", options.before.parentMessageId);
  }
  const text = query.toString();
  const path = `${workspacePath(workspaceId)}/threads`;
  return text === "" ? path : `${path}?${text}`;
};

/**
 * A followed thread's newest reply that is not deleted, for the list's
 * preview. `excerpt` is the start of its text (`threadExcerptLength`) and
 * `excerptCut` whether the text is longer; a reply sent with files only
 * has an empty excerpt and `fileCount` above 0. `author` and
 * `slackAuthor` follow `Message`'s rule: a member, or someone only in
 * Slack, or neither for a deleted account.
 */
export const FollowedThreadLatestReply = Schema.Struct({
  messageId: MessageId,
  sequence: Sequence,
  author: Schema.NullOr(MessageAuthor),
  slackAuthor: Schema.NullOr(SlackAuthor),
  excerpt: Schema.String,
  excerptCut: Schema.Boolean,
  createdAt: Schema.DateTimeUtcFromString,
  fileCount: FileCount,
});

export type FollowedThreadLatestReply = typeof FollowedThreadLatestReply.Type;

/**
 * Where a thread (or an Inbox item) is: `channelName` for a channel
 * (`null` for a conversation), and for a conversation its `people` and
 * `slackPeople`, as `Conversation` has them, so its title is
 * `conversationTitleOf`'s.
 */
export const placeFields = {
  channelId: ChannelId,
  channelKind: ChannelKind,
  channelName: Schema.NullOr(Schema.String),
  channelVisibility: ChannelVisibility,
  people: Schema.Array(ConversationPerson),
  slackPeople: Schema.Array(ConversationSlackPerson),
};

/**
 * What the Threads view and the Inbox both show of a thread:
 *
 * - its parent: `parentAuthor`/`parentSlackAuthor` as `Message` names an
 *   author, the start of its text, and its file count;
 * - the thread: its summary as `ThreadSummary` has it, and what the
 *   person has seen (`lastSeenSequence`); `latestReply` is `null` only
 *   when no reply is shown.
 */
export const threadPreviewFields = {
  parentMessageId: MessageId,
  parentSequence: Sequence,
  parentAuthor: Schema.NullOr(MessageAuthor),
  parentSlackAuthor: Schema.NullOr(SlackAuthor),
  parentExcerpt: Schema.String,
  parentExcerptCut: Schema.Boolean,
  parentCreatedAt: Schema.DateTimeUtcFromString,
  parentFileCount: FileCount,
  replyCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  lastReplyAt: Schema.DateTimeUtcFromString,
  lastReplySequence: Sequence,
  lastSeenSequence: SeenSequence,
  recentRepliers: Schema.Array(ThreadReplier).check(Schema.isMaxLength(maxRecentRepliers)),
  latestReply: Schema.NullOr(FollowedThreadLatestReply),
};

/**
 * One thread the person follows, with what the list shows of it: where it
 * is ({@link placeFields}), the thread ({@link threadPreviewFields}), and
 * `hasNew`, `threadHasNewReplies`' answer for them.
 */
export const FollowedThreadItem = Schema.Struct({
  ...placeFields,
  ...threadPreviewFields,
  following: Schema.Boolean,
  hasNew: Schema.Boolean,
});

export type FollowedThreadItem = typeof FollowedThreadItem.Type;

/**
 * A page of the threads the person follows, newest last reply first.
 * `hasMore` says whether older ones follow, from `nextBefore` (`null` on
 * the last page). `hasUnread` says whether any thread they follow in the
 * workspace has news for them, whatever page or filter was asked, so the
 * app can mark the Threads view.
 */
export const FollowedThreadList = Schema.TaggedStruct("FollowedThreadList", {
  threads: Schema.Array(FollowedThreadItem),
  hasMore: Schema.Boolean,
  hasUnread: Schema.Boolean,
  nextBefore: Schema.NullOr(FollowedThreadsCursor),
});

export type FollowedThreadList = typeof FollowedThreadList.Type;
