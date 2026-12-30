import { Effect, Schema } from "effect";
import { ChannelId, channelPath } from "./Channels.ts";
import {
  excerptOf,
  formatCharacterCount,
  messageMaxLength,
  messageTextProblem,
  threadExcerptLength,
} from "./messageText.ts";
import { docAccessRoles } from "./docRules.ts";
import { maxMentionedPeople } from "./mentionTokens.ts";
import { isReactionEmoji, isShownEmoji } from "./reactionEmoji.ts";
import { fileNameMaxLength, maxFilesPerMessage } from "./messageFileRules.ts";
import { slackFileLinkMaxLength, slackFilesPerMessage, slackFileStates } from "./slackFiles.ts";
import { FileId, MessageFile } from "./MessageFiles.ts";
import { LinkPreviews } from "./LinkPreviews.ts";
import type { LinkPreviewPicture } from "./linkPreviewRules.ts";
import { maxRecentRepliers } from "./threadSummaries.ts";
import { ChannelNotify } from "./NotificationSettings.ts";
import { agentNameMaxLength, isAgentName } from "./sentByAgent.ts";
import { unreadCountCap } from "./unreadCounts.ts";
import { slackMessageRefusal } from "./workspacePermissions.ts";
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
 * `GET` the page of main-list messages just before sequence `before`, or
 * the newest page when `before` is left out. Neither holds plain replies
 * (replies not sent with `alsoInChannel`): those are read through
 * {@link threadRepliesPath} or a {@link messagesAfterPath} page. Scrolling
 * back asks again with `before` set to the first sequence of the page it
 * has. See {@link MessagePage}.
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
 * what the app has (`after: 0` reads from the start). Unlike the other two
 * pages it holds every message, replies included, so a reply that arrived
 * while the app was away is read here with its parent's thread summary.
 * Its only missing sequences are deleted messages an app drops
 * ({@link isDroppedMessage}), which no page holds. See {@link MessagePage}.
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

/**
 * `GET` the messages of a channel changed after change number
 * `changedAfter` (0 reads every change), to catch up with the changes to
 * messages the app already holds (an edit, today). See
 * {@link MessageChanges}. With `positions`, each message carries its
 * `position` (see {@link messagesByPositionPath}).
 */
export const messagesChangedAfterPath = (
  workspaceId: string,
  channelId: string,
  options: { readonly changedAfter: number; readonly limit?: number; readonly positions?: boolean },
) =>
  withQuery(channelMessagesPath(workspaceId, channelId), {
    positions: options.positions === true ? 1 : undefined,
    changedAfter: options.changedAfter,
    limit: options.limit,
  });

/**
 * `GET` a page of a channel's messages by position (`positions=1`), the
 * pages of an app that draws a channel by time, with Slack's copied
 * history among the channel's own messages: the newest main-list page
 * with neither option, the main-list page just before `beforePosition`,
 * or every message just after `afterPosition` (`afterPosition: 0` reads
 * from the start), as {@link messagesBeforePath} and
 * {@link messagesAfterPath} are by sequence. Their messages carry
 * `position` (and a reply `parentPosition`), are in ascending order of
 * position, and the page carries `latestPosition`. Only these pages hold
 * the line of a Slack link to an existing channel ({@link SlackLinkedEvent}).
 * A position never names a sequence: the server refuses a query that
 * mixes `beforePosition` or `afterPosition` with `before` or `after`.
 */
export const messagesByPositionPath = (
  workspaceId: string,
  channelId: string,
  options:
    | { readonly beforePosition?: number; readonly limit?: number }
    | { readonly afterPosition: number; readonly limit?: number } = {},
) =>
  withQuery(channelMessagesPath(workspaceId, channelId), {
    positions: 1,
    beforePosition: "beforePosition" in options ? options.beforePosition : undefined,
    afterPosition: "afterPosition" in options ? options.afterPosition : undefined,
    limit: options.limit,
  });

/**
 * `POST` a message ({@link SendMessageRequest}) to the channel, answered
 * with {@link MessageSent}: with `positions`, the answer's message carries
 * its `position` and the answer `latestPosition`.
 */
export const sendMessagePath = (
  workspaceId: string,
  channelId: string,
  options: { readonly positions?: boolean } = {},
) =>
  withQuery(channelMessagesPath(workspaceId, channelId), {
    positions: options.positions === true ? 1 : undefined,
  });

/**
 * `GET` the message the signed-in person sent to the channel with this `clientMessageId`, answered
 * with {@link SentMessageFound}: whether a send that nobody answered arrived.
 */
export const sentMessagePath = (workspaceId: string, channelId: string, clientMessageId: string) =>
  `${channelPath(workspaceId, channelId)}/sent-messages/${encodeURIComponent(clientMessageId)}`;

/**
 * The most changed messages one {@link MessageChanges} answer holds, and
 * its `limit` when the request names none. A larger `limit` is refused.
 */
export const messageChangesMaxLimit = 100;

/**
 * The server path of one message: `PATCH` edits its text
 * ({@link EditMessageRequest}), answered with {@link MessageEdited};
 * `DELETE` deletes it (no body, but still `content-type:
 * application/json`), answered with {@link MessageDeleted}. With
 * `positions`, the answer's messages carry their `position` (and a reply
 * `parentPosition`), as a page by position's do.
 */
export const messagePath = (
  workspaceId: string,
  channelId: string,
  messageId: string,
  options: { readonly positions?: boolean } = {},
) =>
  withQuery(`${channelMessagesPath(workspaceId, channelId)}/${encodeURIComponent(messageId)}`, {
    positions: options.positions === true ? 1 : undefined,
  });

/**
 * `POST` with `{ "url": "…" }` (`RemoveLinkPreviewRequest`): the author
 * hides the preview of one link of their message for everyone; `POST` to
 * {@link showLinkPreviewsPath} with `{}` brings back every one they
 * removed. Both answer {@link MessageLinkPreviewsChanged}; with
 * `positions`, its message carries its position and its previews.
 */
export const removeLinkPreviewPath = (
  workspaceId: string,
  channelId: string,
  messageId: string,
  options: { readonly positions?: boolean } = {},
) => linkPreviewsPathOf(workspaceId, channelId, messageId, "remove", options);

/** See {@link removeLinkPreviewPath}. */
export const showLinkPreviewsPath = (
  workspaceId: string,
  channelId: string,
  messageId: string,
  options: { readonly positions?: boolean } = {},
) => linkPreviewsPathOf(workspaceId, channelId, messageId, "show", options);

const linkPreviewsPathOf = (
  workspaceId: string,
  channelId: string,
  messageId: string,
  action: "remove" | "show",
  options: { readonly positions?: boolean },
) =>
  withQuery(`${messagePath(workspaceId, channelId, messageId)}/link-previews/${action}`, {
    positions: options.positions === true ? 1 : undefined,
  });

/**
 * `GET`: the picture of the message's preview at `position` (its
 * `LinkPreview.position`), its page's image or its site's icon, fetched
 * by the server and answered as PNG, JPEG, GIF or WebP, or the one 404
 * `FileNotFound`.
 */
export const linkPreviewPicturePath = (
  workspaceId: string,
  channelId: string,
  messageId: string,
  position: number,
  picture: LinkPreviewPicture,
) =>
  `${messagePath(workspaceId, channelId, messageId)}/link-previews/${String(position)}/${picture}`;

/**
 * The server path of the reader's reaction `emoji` on one message: `PUT`
 * adds it, `DELETE` takes it back, both with no body but still
 * `content-type: application/json`, and both answered with
 * {@link MessageReactionChanged}. Each is idempotent: adding a reaction the
 * person already has, or taking back one they do not have, changes nothing
 * and is answered the same. `emoji` must be one RGI emoji
 * (`reactionEmojiOf` in `reactionEmoji.ts`), percent-encoded here. With
 * `positions`, the answer's message carries its `position` (and a reply
 * `parentPosition`).
 */
export const messageReactionPath = (
  workspaceId: string,
  channelId: string,
  messageId: string,
  emoji: string,
  options: { readonly positions?: boolean } = {},
) =>
  withQuery(
    `${messagePath(workspaceId, channelId, messageId)}/reactions/${encodeURIComponent(emoji)}`,
    { positions: options.positions === true ? 1 : undefined },
  );

/**
 * `POST` it, with no body but `content-type: application/json`: Try again
 * for what the person wrote about the message that did not reach Slack
 * (`Message.slackNotSent`). Answers {@link SlackSyncRetried}.
 */
export const messageSlackRetryPath = (workspaceId: string, channelId: string, messageId: string) =>
  `${messagePath(workspaceId, channelId, messageId)}/slack-retry`;

/** A message id: a UUID the server gives each message it saves. */
export const MessageId = Schema.String.check(Schema.isUUID());

export type MessageId = typeof MessageId.Type;

/**
 * The id the desktop app gives a message before sending it: a random UUID.
 * Sending the same id again, in the same channel as the same person,
 * answers the message already saved and saves nothing new, so a retry after
 * a lost answer never posts a message twice.
 */
export const ClientMessageId = Schema.String.check(Schema.isUUID());

export type ClientMessageId = typeof ClientMessageId.Type;

/**
 * A draft's id: a random uuid made by the device that began it
 * (`MessageDrafts.ts`). Never the message's {@link ClientMessageId}: two
 * devices may send the same draft with different words, and each send must
 * stay a message of its own.
 */
export const MessageDraftId = Schema.String.check(Schema.isUUID());

export type MessageDraftId = typeof MessageDraftId.Type;

/**
 * A message's place in its channel by time, fixed once the server saves
 * it: a whole number, odd for the channel's own messages and even for
 * Slack's history copied into it, so the two never share one. Pages by
 * position ({@link messagesByPositionPath}) are ordered by it; it is never
 * a sequence, and the read state (unread, mentions, threads) stays by
 * sequence.
 */
const MessagePosition = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** A channel's largest position: 0 when it has no message yet. */
const LatestPosition = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * A message's place in its channel: 1 for the first message, then each
 * message one more than the one before, with no gaps. Postgres gives it out
 * when it saves the message. An app sees gaps all the same, sequence 1
 * included: a page hides deleted messages it drops ({@link isDroppedMessage}).
 */
const MessageSequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** A channel's latest sequence: 0 when it has no message yet. */
const LatestSequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** An unread or mention count, counted up to {@link unreadCountCap}. */
export const UnreadCount = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(unreadCountCap),
);

/**
 * A message's place in its channel's changes to existing messages: each
 * change (an edit, today) takes the channel's latest change plus 1, so
 * they run 1, 2, 3 per channel. A message changed twice keeps only its
 * latest.
 */
const ChangeNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** A channel's latest change: 0 when none of its messages has changed yet. */
const LatestChange = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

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

/**
 * The text of a message that may carry files: as {@link MessageText}, but
 * it may be empty or only whitespace, since a message may be files with no
 * text. The send's body refuses an empty text with no file
 * ({@link SendMessageRequest}); an edit's, only once the server knows
 * whether the message has files.
 */
export const MessageCaption = Schema.String.check(
  Schema.makeFilter((text: string) => {
    const problem = messageTextProblem(text, { withFiles: true });
    return problem === undefined ? undefined : problemMessages[problem];
  }),
);

/**
 * The files a message is sent with: the ids of the person's own completed
 * uploads for this channel, in the order the message shows them, each
 * once, at most {@link maxFilesPerMessage}.
 */
export const MessageFileIds = Schema.Array(FileId)
  .check(Schema.isMaxLength(maxFilesPerMessage))
  .check(
    Schema.makeFilter((ids: ReadonlyArray<string>) =>
      new Set(ids.map((id) => id.toLowerCase())).size === ids.length
        ? undefined
        : "Name each file once.",
    ),
  );

/** What the send's body says of a text that is empty with no file. */
export const emptyTextMessage = problemMessages.empty;

/**
 * The refusal of a message that mentions more than {@link maxMentionedPeople}
 * people, with the routes' usual invalid-request answer. It never repeats
 * the text.
 */
export const tooManyMentionsMessage = `A message mentions at most ${maxMentionedPeople} people.`;

/** The agent a message is sent by, as an app names it: see `sentByAgent.ts` for the rule. */
export const SentByAgent = Schema.String.check(
  Schema.makeFilter((name: string) => isAgentName(name) || "an agent's name, on one line"),
);

/**
 * The JSON body of `POST /api/workspaces/<id>/channels/<channelId>/messages`.
 * With `parentMessageId` the message is a reply in that message's thread;
 * with `alsoInChannel: true` as well, the reply also shows in the main
 * list. `alsoInChannel: true` without a parent is refused. `fileIds`
 * attaches completed uploads ({@link MessageFileIds}; see
 * `MessageFiles.ts`); with at least one, the text may be empty. `draftId`
 * names the draft it was written as: it is over once the message is saved,
 * in the same transaction (`MessageDrafts.ts`). Without one, as from an app
 * that keeps no drafts, no draft is touched. `sentByAgent` names the agent
 * that sends it as the person ({@link Message}). Other fields are ignored,
 * so a server from before `sentByAgent` would save the message without it: an
 * app sends one only to a server that says it keeps it
 * (`ChannelList.agentSendSupported`).
 */
export const SendMessageRequest = Schema.Struct({
  clientMessageId: ClientMessageId,
  text: MessageCaption,
  parentMessageId: Schema.optionalKey(MessageId),
  alsoInChannel: Schema.optionalKey(Schema.Boolean),
  fileIds: Schema.optionalKey(MessageFileIds),
  draftId: Schema.optionalKey(MessageDraftId),
  sentByAgent: Schema.optionalKey(SentByAgent),
}).check(
  Schema.makeFilter((body) => {
    if (body.alsoInChannel === true && body.parentMessageId === undefined) {
      return "Only a reply can also be sent to the channel.";
    }
    const withFiles = body.fileIds !== undefined && body.fileIds.length > 0;
    return messageTextProblem(body.text, { withFiles }) === "empty" ? emptyTextMessage : undefined;
  }),
);

export type SendMessageRequest = typeof SendMessageRequest.Type;

/**
 * The JSON body of `PATCH …/messages/<messageId>` ({@link messagePath}):
 * the message's new text, checked as a sent one is. Saved exactly as
 * given. An empty text is refused for a message with no file (removing a
 * message is not an edit); a message with files may lose its text, as it
 * could be sent with none. An edit never changes a message's files.
 * Other fields are ignored.
 *
 * `editId` is the id the desktop app gives this edit request, a random
 * UUID, the same only when it tries the same request again: the server
 * keeps the id of the edit that last changed the text, and tells the room
 * about a same text again only when it comes with that id (the first
 * notice may have been lost with the answer). Optional, so an app from
 * before it still edits; a same text without it tells nothing.
 */
export const EditMessageRequest = Schema.Struct({
  text: MessageCaption,
  editId: Schema.optionalKey(Schema.String.check(Schema.isUUID())),
});

export type EditMessageRequest = typeof EditMessageRequest.Type;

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

/**
 * The author of a message from a linked Slack channel who is matched to no
 * member: someone only in Slack (`kind` `person`), or a Slack app or bot
 * (`app`). `company` is the other company's name for someone of another
 * company in a shared channel, else `null`; `hasPicture` says whether
 * Zeke has their Slack picture, which only the desktop app's main process
 * fetches (the address never reaches the window).
 *
 * It sits beside `author`, which is `null` for such a message, rather than
 * as a second member of {@link MessageAuthor}'s union: an installed app
 * from before it decodes `author` strictly and would refuse every page
 * holding a new tag, while it ignores a key it does not know and shows
 * an author it cannot name as an unknown person. A message from Slack by a
 * matched person has `author` (the member) and no `slackAuthor`.
 */
export const SlackAuthor = Schema.Struct({
  slackPersonId: Schema.String,
  name: Schema.String,
  kind: Schema.Literals(["person", "app"]),
  company: Schema.NullOr(Schema.String),
  hasPicture: Schema.Boolean,
});

export type SlackAuthor = typeof SlackAuthor.Type;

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
 * The line of a Slack link to an existing channel, "Linked to Slack's
 * #name", at the link's place by time: the history copied from Slack sits
 * below it, among the channel's own messages, and what was said after the
 * link above it. `slackChannelName` is the Slack channel's name when it
 * was linked. Each link writes one, a channel linked again too; a channel
 * made with its link has none, but for one auto-sync made (`automatic`). Only the pages by position
 * ({@link messagesByPositionPath}) carry it, since an app from before it
 * refuses an event it does not know; it has no author and an empty text,
 * and nobody edits, deletes, reacts to or replies to it.
 */
export const SlackLinkedEvent = Schema.TaggedStruct("SlackLinked", {
  slackChannelName: Schema.String,
  /**
   * Auto-sync made the channel and linked it ("Linked to Slack #name
   * automatically on <day>"): such a channel has a line though it was made
   * with its link. Left out otherwise, and by a server before auto-sync;
   * an app from before it ignores the key.
   */
  automatic: Schema.optionalKey(Schema.Literal(true)),
});

export type SlackLinkedEvent = typeof SlackLinkedEvent.Type;

/**
 * The card of a doc its author shared with the channel, or with the other
 * person of a one-to-one: the doc, its title and the role the share gave
 * when it was posted. Opening it goes through the doc check like any
 * other way in, so a card grants nothing.
 */
export const DocSharedCard = Schema.Struct({
  docId: Schema.String,
  title: Schema.String,
  role: Schema.Literals(docAccessRoles),
});

export type DocSharedCard = typeof DocSharedCard.Type;

// How many characters of a parent's text a reply carries: in
// `messageText.ts`, so the window reads it without bundling Effect.
export { excerptOf, threadExcerptLength };

/**
 * One of a thread's recent repliers, with the name their account has now:
 * `null` for an account deleted since, which the window draws as an
 * unknown person.
 *
 * Someone only in Slack is `slack:` and their Slack person's id
 * (`slackReplierPersonId` in `threadSummaries.ts`), as reactions name them, with their Slack
 * name and `hasPicture`, whether they have a Slack picture. A server from
 * before them sends neither, and an app from before them shows the name
 * with no member behind it (an excess key is ignored on decode).
 */
export const ThreadReplier = Schema.Struct({
  userId: Schema.String,
  name: Schema.NullOr(Schema.String),
  hasPicture: Schema.optionalKey(Schema.Boolean),
});

export type ThreadReplier = typeof ThreadReplier.Type;

/**
 * A thread's state, stored on its parent and written in the same
 * transaction as each reply, with what the person reading has seen of it.
 *
 * - `recentRepliers`: the last {@link maxRecentRepliers} different people
 *   who replied, newest first.
 * - `following`: whether the reader follows the thread: they wrote its
 *   parent, replied in it, or opened it.
 * - `lastSeenSequence`: the last reply sequence the reader has seen there
 *   (0 when none): their own reply, or what they saw when they opened it
 *   ({@link threadReadPath}). It only moves forward.
 *
 * Of two summaries of one thread, the one with the larger
 * `lastReplySequence` is the newer: keep it, so a late answer never
 * replaces what is newer. The reader's seen position moves forward on its
 * own, from whichever answer carries the larger one. The three newer
 * fields are missing from a server from before them (a rollback), and
 * read as no repliers, not followed, nothing seen.
 */
export const ThreadSummary = Schema.Struct({
  replyCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  lastReplyAt: Schema.DateTimeUtcFromString,
  lastReplySequence: MessageSequence,
  recentRepliers: Schema.Array(ThreadReplier)
    .check(Schema.isMaxLength(maxRecentRepliers))
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  following: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  lastSeenSequence: LatestSequence.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
});

export type ThreadSummary = typeof ThreadSummary.Type;

/**
 * What marks a message as a reply. `parentExcerpt` is the start of the
 * parent's text ({@link threadExcerptLength}), for the main list's
 * "replied to a thread" line, and `parentExcerptCut` says whether the
 * parent's text is longer than that (see {@link excerptOf}); `alsoInChannel` says whether the reply shows
 * in the main list too; `thread` is the parent's summary when the reply
 * was read, so any reply read brings its parent's count up to date.
 */
export const MessageReply = Schema.Struct({
  parentMessageId: MessageId,
  parentSequence: MessageSequence,
  /** The parent's position: only in an answer by position. */
  parentPosition: Schema.optionalKey(MessagePosition),
  parentExcerpt: Schema.String,
  parentExcerptCut: Schema.Boolean,
  alsoInChannel: Schema.Boolean,
  thread: ThreadSummary,
});

export type MessageReply = typeof MessageReply.Type;

/**
 * A person a message mentions, with the name their account has now. Or,
 * with `slack`, someone only in Slack whom a message from Slack mentions:
 * `userId` is then their Slack person's id in Zeke (`slack_people.id`,
 * the id its token holds), `name` their Slack name now, and the mention
 * counts for nobody. `slack` is only in an answer by position: an app
 * from before it shows such a person as any other, by name.
 */
export const MessageMentionPerson = Schema.Struct({
  userId: Schema.String,
  name: Schema.String,
  slack: Schema.optionalKey(Schema.Literal(true)),
});

export type MessageMentionPerson = typeof MessageMentionPerson.Type;

/**
 * What a message mentions, as the server decided from its own rows when it
 * was sent (see `mentionTokens.ts` for the tokens in its text): the people
 * who were active members of the workspace then, with the names their
 * accounts have now (an account deleted since is left out, and its token
 * shows as an unknown person), and whether `<!channel>` and `<!here>`
 * counted, which they do only in a channel, never in a conversation.
 */
export const MessageMentions = Schema.Struct({
  people: Schema.Array(MessageMentionPerson),
  channel: Schema.Boolean,
  here: Schema.Boolean,
});

export type MessageMentions = typeof MessageMentions.Type;

/**
 * A reaction's emoji as input: one RGI emoji in its canonical form
 * (`reactionEmoji.ts`). Only where an emoji arrives (the server's route,
 * the window's press, `composer.json`); what is read takes
 * {@link ShownEmoji}.
 */
export const ReactionEmoji = Schema.String.check(
  Schema.makeFilter((value) => isReactionEmoji(value) || "a reaction's emoji"),
);

/**
 * A reaction's emoji as read, already stored by the server: only its shape
 * (`isShownEmoji`: well-formed, non-empty, at most
 * `maxReactionEmojiLength` code units, no control character), never the runtime's Unicode tables, so an
 * emoji newer than this app's runtime still reads, and shows as text.
 */
export const ShownEmoji = Schema.String.check(
  Schema.makeFilter((value) => isShownEmoji(value) || "an emoji"),
);

/**
 * A person who reacted, with the name their account has now. Someone who
 * left the workspace since keeps their reaction, and their name, as an
 * author keeps theirs; a deleted account's reactions go with it.
 */
export const MessageReactionPerson = Schema.Struct({
  userId: Schema.String,
  name: Schema.String,
});

export type MessageReactionPerson = typeof MessageReactionPerson.Type;

/**
 * One emoji's reactions on a message, as the person reading sees them:
 *
 * - `count`: how many people reacted with it, exactly (1 or more).
 * - `reacted`: whether the reader is one of them.
 * - `people`: up to `maxReactionPeopleNamed` of the others, never the
 *   reader, in the order they reacted, for the tooltip ("Lauren, Varun,
 *   Priya and you", then "and 6 others": the others are `count` less the
 *   people named, less one when `reacted`).
 *
 * Read with the loose rules on purpose: {@link ShownEmoji}, and no cap on
 * `count` or `people`, so a server whose rules widen later (a newer emoji,
 * more people named) never makes an installed app refuse a page.
 */
export const MessageReaction = Schema.Struct({
  emoji: ShownEmoji,
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  reacted: Schema.Boolean,
  people: Schema.Array(MessageReactionPerson),
});

export type MessageReaction = typeof MessageReaction.Type;

/**
 * A file of a message from Slack that is not one of its Zeke files
 * (`slackFiles.ts`): copied into Zeke soon (`copying`), or left in Slack
 * (`in-slack`), with its Slack address for "Open in Slack" when Slack gave
 * one that opens Slack. `position` is its place among the Slack message's
 * files, which a copied file keeps among the message's own. `size` is
 * Slack's word for it, `null` when Slack gave none. `downloadable` says a
 * file left in Slack may be downloaded through the server
 * (`slackFileDownloadReasons`); missing reads as not, as a server from
 * before it answers. `reason`, only by position and only for a file left
 * in Slack, says why it stays there (one of `slackFileReasons`, such as
 * `too-large` or `blocked`); it is read as any short string, so a reason a
 * later server adds never breaks a page, and an app from before it ignores
 * the key. Missing reads as not said.
 */
/** The longest `SlackFile.reason` read: room for any reason a later server adds. */
export const slackFileReasonMaxLength = 64;

export const SlackFile = Schema.Struct({
  position: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(0),
    Schema.isLessThan(slackFilesPerMessage),
  ),
  name: Schema.String.check(Schema.isMaxLength(fileNameMaxLength)),
  size: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  state: Schema.Literals(slackFileStates),
  link: Schema.NullOr(Schema.String.check(Schema.isMaxLength(slackFileLinkMaxLength))),
  downloadable: Schema.optionalKey(Schema.Boolean),
  reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(slackFileReasonMaxLength))),
});

export type SlackFile = typeof SlackFile.Type;

/**
 * That a message is pinned in its channel (`Pins.ts`): who pinned it, by
 * their account's id and name now (`null` once their account is gone),
 * and when, by Postgres' clock.
 */
export const MessagePin = Schema.Struct({
  pinnedByUserId: Schema.NullOr(Schema.String),
  pinnedByName: Schema.NullOr(Schema.String),
  pinnedAt: Schema.DateTimeUtcFromString,
});

export type MessagePin = typeof MessagePin.Type;

/**
 * A message in a channel. Its author can edit its text; nothing keeps the
 * earlier text. A message stays when its author leaves the channel or the
 * workspace, still with their name.
 *
 * A deleted message ({@link MessageDeleted}) has `deletedAt` set, an empty
 * `text`, no `author`, no `mentions` and no `editedAt`. What an app does
 * with one ({@link isDroppedMessage}):
 *
 * - **Show "This message was deleted."** for a deleted message with a
 *   `thread`: its replies stay, and its thread can still be opened and
 *   replied in. Pages carry these.
 * - **Drop the row** for every other deleted message: one with no
 *   `thread` (its last reply went too, or it never had one), and every
 *   deleted reply, which reads with `reply: null` too (its parent comes
 *   beside it with the new summary). Pages never carry these; only the
 *   changed messages ({@link MessageChanges}) and the delete's own answer
 *   do, so an app holding the row, wherever it shows it, drops it by its
 *   id.
 *
 * A reply whose parent was deleted carries an empty `parentExcerpt`.
 *
 * A written message that is not deleted has a text with words, unless it
 * carries `files` or a `filesNotCopied` count: then it may be empty.
 */
export const Message = Schema.TaggedStruct("Message", {
  id: MessageId,
  channelId: ChannelId,
  sequence: MessageSequence,
  /**
   * Its place in the channel by time ({@link MessagePosition}): only in an
   * answer by position ({@link messagesByPositionPath}), where every
   * message has one. Missing from every other answer.
   */
  position: Schema.optionalKey(MessagePosition),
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
   * what it says, and `text` is empty. In an answer by position, also the
   * line of a Slack link ({@link SlackLinkedEvent}).
   */
  event: Schema.NullOr(Schema.Union([MessageEvent, SlackLinkedEvent])),
  /**
   * `null` unless the message is a parent with replies: then its thread's
   * summary. A reply never has one: a thread is one level deep.
   */
  thread: Schema.NullOr(ThreadSummary),
  /** `null` unless the message is a reply in a thread. */
  reply: Schema.NullOr(MessageReply),
  /**
   * `null` when the message mentions nobody, else what it mentions
   * ({@link MessageMentions}). Missing in the answer of a server from
   * before mentions (a rollback), which reads as `null`.
   */
  mentions: Schema.NullOr(MessageMentions).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  /**
   * Whether the message counts as a mention for the person reading it: they
   * were mentioned by name, or by `<!channel>` or `<!here>` (only those
   * online then), while they were in the channel, and they did not write
   * it. `false` from a server from before mentions. The desktop app's
   * notifications decide with it whether an `@here` reached the person,
   * which only the server knows; nothing reads it for that yet.
   */
  mentionsReader: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  /**
   * With `mentionsReader`, the change number of the edit that made the
   * message count as a mention for the reader: `null` when the send made
   * it count, or when it does not count. An app told of an edit (the live
   * `MessagesChanged` in `Live.ts`) notifies the reader only when this is
   * that edit's `change`, so nobody is told twice. Missing from a server
   * from before it, which an app reads as `null`.
   */
  mentionChange: Schema.optionalKey(Schema.NullOr(ChangeNumber)),
  /**
   * When its text was last edited, by Postgres' clock: `null` when never.
   * Missing from a server from before edits (a rollback), which reads as
   * never edited. Every server since sends it.
   */
  editedAt: Schema.optionalKey(Schema.NullOr(Schema.DateTimeUtcFromString)),
  /**
   * Its place in the channel's changes ({@link messagesChangedAfterPath}):
   * `null` when it never changed. Of two copies of one message, the one
   * with the larger `change` is the newer (none is older than any).
   * Missing from a server from before edits, like `editedAt`.
   */
  change: Schema.optionalKey(Schema.NullOr(ChangeNumber)),
  /**
   * When it was deleted, by Postgres' clock: `null` while it is not.
   * Missing from a server from before deleting (a rollback), which reads
   * as not deleted. See {@link Message} for what an app does with a
   * deleted one.
   */
  deletedAt: Schema.optionalKey(Schema.NullOr(Schema.DateTimeUtcFromString)),
  /**
   * Its reactions ({@link MessageReaction}), one per emoji, in order of
   * first use: by the earliest reaction of each emoji still there, ties by
   * the emoji, so a pill moves only when everyone who reacted before it
   * takes theirs back. At most `maxReactionsPerMessage` today, not
   * checked on read (see {@link MessageReaction}). Every server since
   * reactions sends it (empty with none, and for a deleted message);
   * missing from one from before (a rollback), which reads as none.
   */
  reactions: Schema.optionalKey(Schema.Array(MessageReaction)),
  /**
   * The files sent with it, in the order it shows them, at most
   * {@link maxFilesPerMessage} (see `MessageFiles.ts`): empty for a message
   * with none and for a deleted one. Missing from a server from before
   * files, which reads as none.
   */
  files: Schema.optionalKey(
    Schema.Array(MessageFile).check(Schema.isMaxLength(maxFilesPerMessage)),
  ),
  /**
   * For a message of a conversation's copied history (Add people with the
   * history shared): how many files its original had, which the copy did
   * not carry over. The files stay with the original conversation, so
   * `files` is empty and nothing else of them (names, sizes, kinds,
   * previews) is here; the window says "1 file was not carried over." A
   * message of files alone is copied with an empty text and only this
   * count. Missing, or 0, means none: the server sends it only above 0,
   * never for a deleted message, and a server from before it never.
   */
  filesNotCopied: Schema.optionalKey(
    Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(maxFilesPerMessage),
    ),
  ),
  /**
   * For a message from Slack by someone matched to no member, who wrote it
   * ({@link SlackAuthor}); `author` is then `null`. Sent only then: missing
   * means none.
   */
  slackAuthor: Schema.optionalKey(Schema.NullOr(SlackAuthor)),
  /**
   * For a message from Slack whose buttons or menus do not work in Zeke
   * (an app's), its Slack permalink, for "Open in Slack". Sent only then:
   * missing means none. Opened only through `safeLinkUrl`, as any link.
   */
  openInSlack: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /**
   * `true` for a message that came from a linked Slack channel, whoever
   * wrote it (a matched member's too): only its own Slack author edits or
   * deletes it from Zeke (`slackMessageRefusal` for anyone else), and
   * whoever may write in the channel reacts to it. Missing otherwise, and
   * for a deleted message.
   */
  fromSlack: Schema.optionalKey(Schema.Boolean),
  /**
   * On the reader's own message, sent only as `true`: something they wrote
   * here did not reach Slack (the message, an edit, a delete or a
   * reaction, `slack_outbound`), and the window says "Not sent to Slack"
   * with Try again. A deleted message keeps it too, so a delete Slack did
   * not take shows in the author's "Not deleted in Slack". Missing means
   * nothing failed, and from a server before it.
   */
  slackNotSent: Schema.optionalKey(Schema.Boolean),
  /**
   * With `slackNotSent`: why, for the newest failure (`slackNotSent.ts`'s
   * reasons). Read as any string, so a reason added later never breaks an
   * older app's page; the window says the general sentence for one it does
   * not know.
   */
  slackNotSentReason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  /**
   * On the reader's own message, sent only as `true`: something they tried
   * again (Try again) is still on its way to Slack. Its end stamps the
   * message again, so the window says "Sent to Slack." only once a read
   * carries neither this nor `slackNotSent`. Missing means none.
   */
  slackPending: Schema.optionalKey(Schema.Boolean),
  /**
   * In a direct message synced with Slack, sent only as `true`: the message
   * was written in Zeke while its author did not have Slack DM sync active,
   * so it stays in Zeke alone and was never queued to Slack. Missing means
   * not, and for deleted or Slack-origin messages.
   */
  onlyInZeke: Schema.optionalKey(Schema.Boolean),
  /**
   * For a message from Slack, its Slack files that are not among `files`
   * ({@link SlackFile}): on their way, or left in Slack. Missing for none,
   * and for a deleted message.
   */
  slackFiles: Schema.optionalKey(
    Schema.Array(SlackFile).check(Schema.isMaxLength(slackFilesPerMessage)),
  ),
  /**
   * A message the Slack history copy wrote, sent only as `true`: the
   * window draws "History from Slack" above the oldest one. Missing means
   * not.
   */
  slackHistory: Schema.optionalKey(Schema.Boolean),
  /**
   * Any message the Slack history copy wrote, in its band or above it,
   * sent only as `true`: it never counts as unread nor carries the "NEW"
   * line. Missing means not.
   */
  copiedFromSlack: Schema.optionalKey(Schema.Boolean),
  /**
   * Its link previews (`LinkPreview` in `LinkPreviews.ts`), in the order
   * of its links: only in an answer by position, and only when it has at
   * least one to show. Missing means none, and from every answer by
   * sequence (the desktop 0.1.6 reads those exactly as they were).
   */
  linkPreviews: Schema.optionalKey(LinkPreviews),
  /**
   * Only in an answer by position, sent only as `true`: its author removed
   * at least one of its link previews, so "Show previews" brings them
   * back. Missing means none removed, and from every answer by sequence.
   * Never sent for a deleted message or a message from Slack.
   */
  linkPreviewsRemoved: Schema.optionalKey(Schema.Boolean),
  /**
   * Only in an answer by position: the message is a doc card
   * ({@link DocSharedCard}), with no event. Its `text` is then a plain
   * line naming the doc, which an app from before cards shows instead
   * (a new event would make its page fail). Nobody edits, deletes,
   * reacts to or replies to a card. Missing for every other message.
   */
  docShared: Schema.optionalKey(DocSharedCard),
  /**
   * Only in an answer by position: the message is pinned in its channel
   * ({@link MessagePin}). Missing, or `null`, means not pinned; a deleted
   * message is never pinned. Pinning and unpinning stamp the message's
   * `change`, so the change catch-up brings it.
   */
  pinned: Schema.optionalKey(Schema.NullOr(MessagePin)),
  /**
   * Only in an answer by position, sent only as `true`: the person reading
   * saved it for later (`SavedItems.ts`), whatever its saved item's status.
   * It is the reader's alone, and saving takes no `change`: the reader's
   * apps hear `SavedItemsChanged` instead. Missing means not saved.
   */
  isSaved: Schema.optionalKey(Schema.Boolean),
  /**
   * The agent that sent it as its author, by name ("Claude Code"). The
   * author stays the person: an app from before this refuses an author of
   * another kind, and ignores this key. An edit keeps it. Missing means the
   * person sent it themselves, and for a deleted message. Read by its length
   * alone, so a name a later server allows never breaks a page.
   */
  sentByAgent: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(agentNameMaxLength))),
});

export type Message = typeof Message.Type;

/**
 * Whether an app drops `message` rather than show it: a deleted message
 * with no thread (see {@link Message}). A deleted reply has none.
 */
export const isDroppedMessage = (message: {
  readonly deletedAt?: unknown;
  readonly thread: unknown;
}) => message.deletedAt !== undefined && message.deletedAt !== null && message.thread === null;

/**
 * `GET /api/workspaces/<id>/channels/<channelId>/messages`: one page of a
 * channel's messages.
 *
 * - The newest page and a `before` page hold main-list messages only:
 *   every message but the plain replies, so their sequences can have gaps.
 *   An `after` page holds every message, replies included. Every page
 *   leaves out the deleted messages an app drops ({@link isDroppedMessage}),
 *   whose sequences are gaps too, also at the channel's end: an `after`
 *   page with `hasMore` false holds every message shown up to its
 *   `latestSequence`.
 * - `messages` is always in ascending order of sequence, whichever way the
 *   page was read.
 * - `latestSequence` is the channel's latest sequence when the page was
 *   read, 0 when it has no message. It is never less than the largest
 *   sequence in `messages`. For the newest page it is exact: read before
 *   the messages, so the page holds every main-list message up to it.
 * - `hasMore`, for the newest page and a `before` page: whether older
 *   main-list messages exist before the first message of this page. For an
 *   `after` page: whether more messages exist after the last message of
 *   this page, so the caller asks again with `after` set to that last
 *   sequence until `hasMore` is false.
 * - `latestChange` is the channel's latest change to an existing message
 *   when the page was read, read before the messages: every message on
 *   the page is at least as fresh as it. Missing from a server from before
 *   edits.
 * - A page by position ({@link messagesByPositionPath}) is the same by
 *   position: `messages` in ascending order of position, `hasMore` about
 *   positions, and `latestPosition`, the channel's largest position, read
 *   before the messages (with `latestSequence`), so the newest page holds
 *   every message of the channel's own up to it. Slack's history copied
 *   later can still land below it, with its own notice. Missing from every
 *   page by sequence.
 */
export const MessagePage = Schema.TaggedStruct("MessagePage", {
  messages: Schema.Array(Message),
  latestSequence: LatestSequence,
  latestChange: Schema.optionalKey(LatestChange),
  latestPosition: Schema.optionalKey(LatestPosition),
  hasMore: Schema.Boolean,
});

export type MessagePage = typeof MessagePage.Type;

/**
 * `GET` a page of the replies in the thread of message `messageId`: the
 * newest replies when `before` is left out, else the replies just before
 * sequence `before`. Loading older replies asks again with `before` set to
 * the first reply's sequence. See {@link ThreadPage}.
 */
export const threadRepliesPath = (
  workspaceId: string,
  channelId: string,
  messageId: string,
  options: { readonly before?: number; readonly limit?: number; readonly positions?: boolean } = {},
) =>
  withQuery(
    `${channelMessagesPath(workspaceId, channelId)}/${encodeURIComponent(messageId)}/replies`,
    {
      positions: options.positions === true ? 1 : undefined,
      before: options.before,
      limit: options.limit,
    },
  );

/**
 * `GET /api/workspaces/<id>/channels/<channelId>/messages/<messageId>/replies`:
 * one page of a thread.
 *
 * - `parent` is the thread's parent with its summary now, so a thread
 *   opens even when the parent is not among the messages the app holds.
 * - `replies` is always in ascending order of sequence. They are the
 *   thread's replies only, so their sequences have gaps.
 * - `latestSequence` is the channel's latest sequence, read before the
 *   replies, so the page holds every reply of the thread from its first
 *   reply up to it. It is never less than the parent's sequence.
 * - `hasMore`: whether older replies exist before the first reply of this
 *   page.
 * - `latestChange`: as in {@link MessagePage}, read before the parent and
 *   the replies.
 * - With `positions` ({@link threadRepliesPath}), the messages carry their
 *   positions and the page `latestPosition`, read with `latestSequence`;
 *   the replies stay in order of sequence, and `before` stays a sequence.
 */
export const ThreadPage = Schema.TaggedStruct("ThreadPage", {
  parent: Message,
  replies: Schema.Array(Message),
  latestSequence: MessageSequence,
  latestChange: Schema.optionalKey(LatestChange),
  latestPosition: Schema.optionalKey(LatestPosition),
  hasMore: Schema.Boolean,
});

export type ThreadPage = typeof ThreadPage.Type;

/**
 * `GET …/messages?changedAfter=<n>` ({@link messagesChangedAfterPath}):
 * the channel's messages changed after change `n`.
 *
 * - `messages`: in ascending order of `change`, at most the request's
 *   `limit` ({@link messageChangesMaxLimit}), replies included. A message
 *   changed several times since `n` is here once, as it is now. Deleted
 *   messages are here too, those an app drops included
 *   ({@link isDroppedMessage}): it is how an app that held one learns it
 *   is gone.
 * - `latestChange`: the channel's latest change, read before the
 *   messages.
 * - `hasMore`: whether more messages changed after the last one here, so
 *   the caller asks again from that message's `change` until it is false;
 *   then it holds every change up to `latestChange`.
 *
 * Later kinds of change will add optional fields here.
 */
export const MessageChanges = Schema.TaggedStruct("MessageChanges", {
  messages: Schema.Array(Message),
  latestChange: LatestChange,
  hasMore: Schema.Boolean,
});

export type MessageChanges = typeof MessageChanges.Type;

/**
 * The answer to editing a message: the message as saved, with its new
 * `editedAt` and `change`. An edit that leaves the text as it was changes
 * nothing, and answers the message as it is.
 */
export const MessageEdited = Schema.TaggedStruct("MessageEdited", {
  message: Message,
});

export type MessageEdited = typeof MessageEdited.Type;

/**
 * The person may not edit this message: someone else wrote it, or it is a
 * history line. The server answers 403 `WorkspaceActionNotAllowed` with
 * one of these sentences.
 */
export const editRefusals = {
  notAuthor: "You can edit only messages you wrote.",
  notText: "This entry cannot be edited.",
  fromSlack: slackMessageRefusal,
} as const;

/**
 * The answer to deleting a message: `messages`, the rows the delete
 * changed, as {@link MessageChanges} would read them, in ascending order
 * of `change`: the deleted message itself, and for a reply its parent
 * with its new thread summary after it (a deleted parent whose last reply
 * this was is then one to drop, see {@link Message}). `change` is the
 * channel's latest change, the last of theirs.
 */
export const MessageDeleted = Schema.TaggedStruct("MessageDeleted", {
  messages: Schema.Array(Message),
  change: ChangeNumber,
});

export type MessageDeleted = typeof MessageDeleted.Type;

/**
 * The person may not delete this message: someone else wrote it and they
 * may not delete it (`canDeleteMessage` in `workspacePermissions.ts`), or it
 * is a history line. The server answers 403 `WorkspaceActionNotAllowed`
 * with one of these sentences. A message already deleted is 404 {@link MessageNotFound}, as
 * for one that never was, so a retry after a lost answer reads as gone.
 */
export const deleteRefusals = {
  notAllowed: "You can delete only messages you wrote.",
  notText: "This entry cannot be deleted.",
  fromSlack: slackMessageRefusal,
} as const;

/**
 * The answer to adding or taking back a reaction: the message as it is
 * now, reactions included. When the request changed something the message
 * carries the change number it took (`change`), which an app compares as
 * for an edit; an idempotent request that changed nothing answers the
 * message as it was, with the change it had.
 */
export const MessageReactionChanged = Schema.TaggedStruct("MessageReactionChanged", {
  message: Message,
});

export type MessageReactionChanged = typeof MessageReactionChanged.Type;

/**
 * The answer to removing a preview, or showing a message's previews again
 * (`removeLinkPreviewPath`, `showLinkPreviewsPath`): the message as it is
 * now. A request that changes nothing answers the same.
 */
export const MessageLinkPreviewsChanged = Schema.TaggedStruct("MessageLinkPreviewsChanged", {
  message: Message,
});

export type MessageLinkPreviewsChanged = typeof MessageLinkPreviewsChanged.Type;

/**
 * The answer to Try again of what did not reach Slack: how many of the
 * person's writes about the message go to Slack again (0 when none had
 * failed). The message itself comes through the change catch-up, as for
 * any change.
 */
export const SlackSyncRetried = Schema.TaggedStruct("SlackSyncRetried", {
  queued: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export type SlackSyncRetried = typeof SlackSyncRetried.Type;

/**
 * Reacting to a history line: nobody does. The server answers 403
 * `WorkspaceActionNotAllowed` with this sentence. Someone who may not post
 * where the message is gets the post's own refusal (join first, or
 * `ConversationPersonGone`), and a message that is not a message of this
 * channel, or that was deleted (also one still shown for its thread), the
 * one 404 {@link MessageNotFound}, as an edit and a delete do.
 */
export const reactionRefusals = {
  notText: "This entry cannot take reactions.",
  fromSlack: slackMessageRefusal,
} as const;

/**
 * A write in a channel synced with Slack by someone whose own Slack account
 * is not connected there (`slackAccountNeededRefusal`). The server answers
 * 403. Its own tag, so the desktop app neither takes it for "join this
 * channel" nor reloads the channels.
 */
export class SlackAccountNeeded extends Schema.TaggedError<
  SlackAccountNeeded,
  { readonly brand: unique symbol }
>()("SlackAccountNeeded", { message: Schema.String }) {}

/**
 * A message or an edit longer than `slackTextMaxLength` in a channel synced
 * with Slack (`slackTextTooLongMessage`). The server answers 400.
 */
export class SlackTextTooLong extends Schema.TaggedError<
  SlackTextTooLong,
  { readonly brand: unique symbol }
>()("SlackTextTooLong", { message: Schema.String }) {}

/**
 * A new emoji on a message that already carries
 * `maxReactionsPerMessage` different ones. The server answers 409.
 * Adding one of those emoji is still allowed.
 */
export class TooManyReactions extends Schema.TaggedError<
  TooManyReactions,
  { readonly brand: unique symbol }
>()("TooManyReactions", { message: Schema.String }) {}

/**
 * The most reaction requests (adds and take-backs, those that change
 * nothing too) one person may make in one workspace in any
 * {@link reactionToggleWindowSeconds}; the next is refused with
 * {@link ReactingTooFast} until the window ends. Each one costs a write
 * under the channel's lock and a read on every app showing the channel,
 * so a loop of toggles would cost everyone else.
 */
export const reactionToggleLimit = 30;

/** The window {@link reactionToggleLimit} counts in. */
export const reactionToggleWindowSeconds = 10;

/**
 * Past {@link reactionToggleLimit}: the server answers 429 with this tag,
 * which the desktop app reads as a refusal, never as a server that is down.
 */
export class ReactingTooFast extends Schema.TaggedError<
  ReactingTooFast,
  { readonly brand: unique symbol }
>()("ReactingTooFast", { message: Schema.String }) {}

/**
 * The message named as a thread's parent is not a message of this channel:
 * it does not exist, or it is in another channel or workspace. Reading a
 * thread answers the same for a parent that is a reply or a history line,
 * which have no thread (sending a reply to one is 403
 * {@link ReplyNotAllowed} instead). Editing or deleting a message that is
 * not a message of this channel, or that was deleted, answers the same, and
 * so does a reply to a deleted message whose thread is gone (one an app
 * drops). The server answers 404 with
 * one body in every case, so nobody learns of a message in a channel they may
 * not see.
 */
export class MessageNotFound extends Schema.TaggedError<
  MessageNotFound,
  { readonly brand: unique symbol }
>()("MessageNotFound", { message: Schema.String }) {}

/**
 * A reply whose parent cannot have a thread: it is itself a reply (a
 * thread is one level deep), or a history line. The server answers 403.
 * Someone who only views a public channel is told to join first
 * (`WorkspaceActionNotAllowed`) before the parent is looked at.
 */
export class ReplyNotAllowed extends Schema.TaggedError<
  ReplyNotAllowed,
  { readonly brand: unique symbol }
>()("ReplyNotAllowed", { message: Schema.String }) {}

/**
 * The answer to sending a message: the saved message (the one saved before,
 * for a retry with the same `clientMessageId`) and the channel's latest
 * sequence, which can be past the message's own when others posted since.
 * With `positions` ({@link sendMessagePath}), the message carries its
 * position and the answer the channel's largest position.
 */
export const MessageSent = Schema.TaggedStruct("MessageSent", {
  message: Message,
  latestSequence: LatestSequence,
  latestPosition: Schema.optionalKey(LatestPosition),
});

export type MessageSent = typeof MessageSent.Type;

/** The answer to {@link sentMessagePath}: also a message deleted since, and `null` for none. */
export const SentMessageFound = Schema.TaggedStruct("SentMessageFound", {
  message: Schema.NullOr(Message),
});

export type SentMessageFound = typeof SentMessageFound.Type;

/**
 * `GET` the latest sequence of each channel the signed-in person is in, in
 * one workspace: what the desktop app asks after every reconnect, to learn
 * which channels moved on while it was away. See {@link ChannelSequences}.
 */
export const channelSequencesPath = (
  workspaceId: string,
  options: { readonly positions?: boolean } = {},
) =>
  withQuery(`${workspacePath(workspaceId)}/channel-sequences`, {
    positions: options.positions === true ? 1 : undefined,
  });

/**
 * One channel's latest sequence (0 when it has no message yet), with the
 * person's read position there and how many messages are unread for them:
 * written messages in the main list past their read position that someone
 * else wrote, counted up to {@link unreadCountCap}.
 *
 * The read state is optional so that an app still reads the answer of a
 * server from before read positions (a rollback): a channel without it
 * simply has no read state until an answer carries it. Every server since
 * sends both.
 */
export const ChannelSequence = Schema.Struct({
  channelId: ChannelId,
  latestSequence: LatestSequence,
  lastReadSequence: Schema.optionalKey(LatestSequence),
  unreadCount: Schema.optionalKey(UnreadCount),
  /**
   * How many mentions of the person are past their read position, a plain
   * reply's included, counted up to {@link unreadCountCap}. Optional like
   * the read state: a server from before mentions sends none.
   */
  mentionCount: Schema.optionalKey(UnreadCount),
  /**
   * The person's own notification setting for the channel
   * (`channelNotifyPath`). Optional like the read state: a server from
   * before channel settings sends none, which reads as `usual`.
   */
  notifySetting: Schema.optionalKey(ChannelNotify),
  /**
   * The channel's latest change to an existing message (0 when none): past
   * what the app knows, it reads {@link messagesChangedAfterPath}.
   * Optional like the read state: a server from before edits sends none.
   */
  latestChange: Schema.optionalKey(LatestChange),
  /**
   * The channel's largest position (0 when none): only when asked by
   * position ({@link channelSequencesPath} with `positions`).
   */
  latestPosition: Schema.optionalKey(LatestPosition),
});

export type ChannelSequence = typeof ChannelSequence.Type;

/**
 * `GET /api/workspaces/<id>/channel-sequences`: every channel the person
 * is in and every conversation in their list, as `GET …/channels` lists
 * them, each with its latest sequence. Public channels they only see are
 * left out: the app keeps no copy of those, and reads one again when it is
 * opened. `unlistedConversationIds` are as in `ChannelList`: reachable,
 * out of the list, not lost. This is the one place the app learns read
 * state from; `GET …/channels` carries none.
 */
export const ChannelSequences = Schema.TaggedStruct("ChannelSequences", {
  channels: Schema.Array(ChannelSequence),
  unlistedConversationIds: Schema.Array(ChannelId),
});

export type ChannelSequences = typeof ChannelSequences.Type;

/**
 * `POST` the person's read position in one channel ({@link MarkChannelReadRequest}),
 * answered with {@link ChannelReadPosition}. Only someone in the channel
 * has one: someone viewing a public channel they have not joined is
 * refused (403 `WorkspaceActionNotAllowed`).
 */
export const channelReadPath = (workspaceId: string, channelId: string) =>
  `${channelPath(workspaceId, channelId)}/read`;

/**
 * The JSON body of `POST …/channels/<channelId>/read`: the sequence the
 * person has read up to. The server keeps the larger of it and what it
 * had, and never goes past the channel's latest sequence. Other fields are
 * ignored.
 */
export const MarkChannelReadRequest = Schema.Struct({
  sequence: LatestSequence,
});

export type MarkChannelReadRequest = typeof MarkChannelReadRequest.Type;

/** The answer to marking a channel read: the read position now stored. */
export const ChannelReadPosition = Schema.TaggedStruct("ChannelReadPosition", {
  channelId: ChannelId,
  lastReadSequence: LatestSequence,
});

export type ChannelReadPosition = typeof ChannelReadPosition.Type;

/**
 * `POST` to mark one channel unread from a message
 * ({@link MarkChannelUnreadRequest}), answered with
 * {@link ChannelUnreadPosition}. Only someone in the channel has a read
 * position (403 `WorkspaceActionNotAllowed` otherwise); a message that is
 * not one of the channel's that can be unread is 404 `MessageNotFound`.
 */
export const channelUnreadPath = (workspaceId: string, channelId: string) =>
  `${channelPath(workspaceId, channelId)}/unread`;

/**
 * The id an app makes for one mark unread it sends. The server stores it
 * nowhere: it only echoes it in the answer and the live `ChannelUnread`
 * notice, so the app that made the mark knows both as its own, and a
 * notice with any other id as a mark from another computer.
 */
export const UnreadMarkId = Schema.String.check(Schema.isUUID());

/**
 * The JSON body of `POST …/channels/<channelId>/unread`: the message to
 * mark unread from, and the mark's {@link UnreadMarkId}. The server finds
 * the message in the channel itself and moves the read position to just
 * before it. Other fields are ignored.
 */
export const MarkChannelUnreadRequest = Schema.Struct({
  messageId: MessageId,
  markId: UnreadMarkId,
});

export type MarkChannelUnreadRequest = typeof MarkChannelUnreadRequest.Type;

/**
 * A channel marked unread: the read position now stored, and the server's
 * counts from it, through `latestSequence`, with the request's `markId`
 * echoed. The fields of {@link ChannelUnreadPosition} and of the live
 * `ChannelUnread` notice.
 */
export const channelUnreadPositionFields = {
  channelId: ChannelId,
  markId: UnreadMarkId,
  lastReadSequence: LatestSequence,
  latestSequence: LatestSequence,
  unreadCount: UnreadCount,
  mentionCount: UnreadCount,
};

/** The answer to marking a channel unread ({@link channelUnreadPositionFields}). */
export const ChannelUnreadPosition = Schema.TaggedStruct(
  "ChannelUnreadPosition",
  channelUnreadPositionFields,
);

export type ChannelUnreadPosition = typeof ChannelUnreadPosition.Type;

/**
 * `POST` the person's seen position in the thread of message `messageId`
 * ({@link MarkThreadReadRequest}), answered with {@link ThreadReadPosition}.
 * Whoever can read the channel may, someone who only views a public
 * channel too. A message that is not a thread parent of this channel is
 * the one 404 {@link MessageNotFound}, as reading the thread answers.
 */
export const threadReadPath = (workspaceId: string, channelId: string, messageId: string) =>
  `${channelMessagesPath(workspaceId, channelId)}/${encodeURIComponent(messageId)}/thread-read`;

/**
 * The JSON body of `POST …/messages/<messageId>/thread-read`: the last
 * reply sequence the person has seen in the thread. The server keeps the
 * larger of it and what it had, and never goes past the thread's last
 * reply sequence. Other fields are ignored.
 */
export const MarkThreadReadRequest = Schema.Struct({
  sequence: LatestSequence,
});

export type MarkThreadReadRequest = typeof MarkThreadReadRequest.Type;

/** The answer to marking a thread seen: the seen position now stored. */
export const ThreadReadPosition = Schema.TaggedStruct("ThreadReadPosition", {
  channelId: ChannelId,
  parentMessageId: MessageId,
  lastSeenSequence: LatestSequence,
});

export type ThreadReadPosition = typeof ThreadReadPosition.Type;
