import type { InboxItem } from "@zeke/shared";
import { inboxItemKeyOf } from "@zeke/shared/inboxFilters";

/**
 * Inbox items as the server encodes them, for the tests of the Inbox in
 * the main process and in the window (the fake server's routes are in
 * `inboxRoutes.ts`, which the window's tests cannot import).
 */

export type InboxItemEncoded = typeof InboxItem.Encoded;
type Encoded = InboxItemEncoded;
export type MentionEncoded = Extract<Encoded, { readonly _tag: "InboxMention" }>;
export type ThreadEncoded = Extract<Encoded, { readonly _tag: "InboxThread" }>;
export type ReactionEncoded = Extract<Encoded, { readonly _tag: "InboxReaction" }>;

/** A UUID, as ids are, from a small number. */
export const inboxUuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const grace = { _tag: "Person", userId: "u-grace", name: "Grace Hopper", image: null } as const;

/** Where an item is: a public channel by default. */
export const placeIn = (channelId: string, channelName: string | null = "general") =>
  ({
    channelId,
    channelKind: channelName === null ? "conversation" : "channel",
    channelName,
    channelVisibility: channelName === null ? "private" : "public",
    people: [],
    slackPeople: [],
  }) as const;

export const mentionItem = (
  messageId: string,
  channelId: string,
  extra: Partial<MentionEncoded> = {},
): MentionEncoded => ({
  _tag: "InboxMention",
  itemKey: inboxItemKeyOf("mention", messageId),
  activityAt: "2026-12-07T10:00:00.000Z",
  isUnread: true,
  ...placeIn(channelId),
  messageId,
  sequence: 4,
  parentMessageId: null,
  mentionKind: "direct",
  author: grace,
  slackAuthor: null,
  excerpt: "Can you look at the plan?",
  excerptCut: false,
  createdAt: "2026-12-07T10:00:00.000Z",
  fileCount: 0,
  ...extra,
});

export type SavedReminderEncoded = Extract<Encoded, { readonly _tag: "InboxSavedReminder" }>;

/** Grace's message the person saved, whose reminder fired, unread, unless `extra` says otherwise. */
export const savedReminderItem = (
  messageId: string,
  channelId: string,
  extra: Partial<SavedReminderEncoded> = {},
): SavedReminderEncoded => ({
  _tag: "InboxSavedReminder",
  itemKey: inboxItemKeyOf("saved_reminder", messageId),
  activityAt: "2026-12-07T11:00:00.000Z",
  isUnread: true,
  ...placeIn(channelId),
  savedItemId: inboxUuid(700),
  messageId,
  sequence: 4,
  parentMessageId: null,
  author: grace,
  slackAuthor: null,
  excerpt: "Can you check the pricing page?",
  excerptCut: false,
  createdAt: "2026-12-04T10:00:00.000Z",
  fileCount: 0,
  docShared: null,
  ...extra,
});

export const threadItem = (
  parentMessageId: string,
  channelId: string,
  extra: Partial<ThreadEncoded> = {},
): ThreadEncoded => ({
  _tag: "InboxThread",
  itemKey: inboxItemKeyOf("thread", parentMessageId),
  activityAt: "2026-12-07T09:00:00.000Z",
  isUnread: true,
  ...placeIn(channelId),
  parentMessageId,
  parentSequence: 2,
  parentAuthor: grace,
  parentSlackAuthor: null,
  parentExcerpt: "Shall we ship it?",
  parentExcerptCut: false,
  parentCreatedAt: "2026-12-07T08:30:00.000Z",
  parentFileCount: 0,
  replyCount: 2,
  lastReplyAt: "2026-12-07T09:00:00.000Z",
  lastReplySequence: 12,
  lastSeenSequence: 11,
  recentRepliers: [{ userId: grace.userId, name: grace.name }],
  latestReply: {
    messageId: inboxUuid(912),
    sequence: 12,
    author: grace,
    slackAuthor: null,
    excerpt: "Ship it Friday",
    excerptCut: false,
    createdAt: "2026-12-07T09:00:00.000Z",
    fileCount: 0,
  },
  ...extra,
});

export const reactionItem = (
  messageId: string,
  channelId: string,
  extra: Partial<ReactionEncoded> = {},
): ReactionEncoded => ({
  _tag: "InboxReaction",
  itemKey: inboxItemKeyOf("reaction", messageId),
  activityAt: "2026-12-07T08:00:00.000Z",
  isUnread: true,
  ...placeIn(channelId),
  messageId,
  messageSequence: 1,
  parentMessageId: null,
  messageExcerpt: "Release notes are up",
  messageExcerptCut: false,
  messageFileCount: 0,
  emojis: [
    { emoji: "🎉", count: 2 },
    { emoji: "👍", count: 1 },
  ],
  reactors: [
    { userId: grace.userId, name: grace.name },
    { userId: "u-alan", name: "Alan Turing" },
  ],
  totalReactorCount: 3,
  lastReactedAt: "2026-12-07T08:00:00.000Z",
  ...extra,
});

export type DocCommentEncoded = Extract<Encoded, { readonly _tag: "InboxDocComment" }>;

/** Grace's comment on a doc that mentions the person, unread, unless `extra` says otherwise. */
export const docCommentItem = (
  commentId: string,
  docId: string,
  extra: Partial<DocCommentEncoded> = {},
): DocCommentEncoded => ({
  _tag: "InboxDocComment",
  itemKey: inboxItemKeyOf("doc_comment", commentId),
  activityAt: "2026-12-07T09:00:00.000Z",
  isUnread: true,
  docId,
  docTitle: "Board update",
  commentId,
  reason: "mention",
  author: grace,
  quote: "Beta activation",
  excerpt: "@Ada Lovelace is this the 7-day number?",
  excerptCut: false,
  replyCount: 0,
  ...extra,
});

export type DocPublicLinkEncoded = Extract<Encoded, { readonly _tag: "InboxDocPublicLink" }>;

/** Grace turned on the public link of the person's doc, unread, unless `extra` says otherwise. */
export const docPublicLinkItem = (
  docId: string,
  extra: Partial<DocPublicLinkEncoded> = {},
): DocPublicLinkEncoded => ({
  _tag: "InboxDocPublicLink",
  itemKey: inboxItemKeyOf("doc_public_link", docId),
  activityAt: "2026-12-07T09:30:00.000Z",
  isUnread: true,
  docId,
  docTitle: "Board update",
  enabledBy: grace,
  ...extra,
});
