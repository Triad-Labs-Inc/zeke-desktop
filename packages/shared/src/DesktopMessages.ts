import { Schema } from "effect";
import { slackFileStates } from "./slackFiles.ts";
import { FileKind } from "./MessageFiles.ts";
import { mediaKinds } from "./messageFileRules.ts";
import { DocSharedCard, MessageId, ShownEmoji } from "./Messages.ts";

/**
 * What the desktop window may know about the messages of the channel on
 * screen. The main process sends it over IPC; like the other views, it
 * never carries a session token.
 */

/**
 * The person who wrote a message, as the window shows them. There is no
 * picture: the window's Content Security Policy blocks remote images, so
 * it draws the person's initials.
 */
export const MessageAuthorView = Schema.Struct({
  userId: Schema.String,
  name: Schema.String,
});

export type MessageAuthorView = typeof MessageAuthorView.Type;

/**
 * What a history line of a conversation says, from the server's
 * `MessageEvent`: its author added `people`, and the new conversation got
 * a copy of the earlier messages when `sharedHistory`.
 */
export const MessageEventView = Schema.Struct({
  people: Schema.Array(MessageAuthorView),
  sharedHistory: Schema.Boolean,
});

export type MessageEventView = typeof MessageEventView.Type;

/**
 * The line of a Slack link to an existing channel, from the server's
 * `SlackLinkedEvent`: the Slack channel's name when it was linked. The
 * message's `sentAt` is when, and its place in the main list is the
 * link's place by time: the history copied from Slack sits above it.
 */
export const SlackLinkedEventView = Schema.Struct({
  slackChannelName: Schema.String,
  /** Auto-sync linked it ("Linked to Slack #name automatically on <day>"); left out otherwise. */
  automatic: Schema.optionalKey(Schema.Literal(true)),
});

export type SlackLinkedEventView = typeof SlackLinkedEventView.Type;

/**
 * One of a thread's recent repliers, for the reply line's avatars: the
 * name their account has now, or `null` for an account deleted since,
 * which the window draws as the unknown person's "?".
 */
export const ThreadReplierView = Schema.Struct({
  userId: Schema.String,
  name: Schema.NullOr(Schema.String),
  /** Only for someone only in Slack (`slack:<slackPersonId>`): whether they have a Slack picture. */
  hasPicture: Schema.optionalKey(Schema.Boolean),
});

export type ThreadReplierView = typeof ThreadReplierView.Type;

/**
 * A message's thread, for the line under it in the main list (the
 * repliers' avatars, "3 replies", "New", "Last reply 2:14 PM"), which
 * opens the thread.
 */
export const ThreadSummaryView = Schema.Struct({
  /** How many replies the thread has: 1 or more. */
  replyCount: Schema.Int,
  /** When the last reply was saved. It crosses IPC as an ISO string. */
  lastReplyAt: Schema.DateTimeUtcFromString,
  /**
   * The last reply's place in the channel. The main process keeps the
   * summary with the larger one; the window has no use for it.
   */
  lastReplySequence: Schema.Int,
  /** The last different people who replied, newest first, three at most. */
  recentRepliers: Schema.Array(ThreadReplierView),
  /**
   * Whether the person follows the thread, and the last reply sequence
   * they have seen in it. The window has no use for them: they are here
   * because the main process keeps the views it sends as its state
   * (`messageViews.ts`), and merges two summaries of a thread, and works
   * out `hasNew` again, from these fields alone.
   */
  following: Schema.Boolean,
  lastSeenSequence: Schema.Int,
  /**
   * Whether the thread has replies the person has not seen, which the line
   * marks "New" (`threadHasNewReplies` in `threadSummaries.ts` decides).
   */
  hasNew: Schema.Boolean,
});

export type ThreadSummaryView = typeof ThreadSummaryView.Type;

/**
 * What marks a message as a reply in a thread. A reply shows in its
 * thread; one sent with "Also send to" shows in the main list too, marked
 * "replied to a thread: <parentExcerpt>", and the mark opens the thread.
 */
export const ReplyMarkView = Schema.Struct({
  /** The thread's parent: name it to open the thread (`openThread`). */
  parentMessageId: Schema.String,
  /** The parent's place in the channel, for the main process; the window has no use for it. */
  parentSequence: Schema.Int,
  /**
   * The start of the parent's text, at most `threadExcerptLength`
   * characters of its Markdown as it was sent. Someone else wrote it:
   * draw it as plain text, through the safe path, never as HTML.
   */
  parentExcerpt: Schema.String,
  /** Whether the parent's text is longer than the excerpt: the window marks it as cut. */
  parentExcerptCut: Schema.Boolean,
  /** Whether the reply shows in the main list too ("Also send to"). */
  alsoInChannel: Schema.Boolean,
});

export type ReplyMarkView = typeof ReplyMarkView.Type;

/**
 * A person a message mentions, from the server's `MessageMentionPerson`:
 * with `slack`, someone only in Slack, drawn as a chip with the Slack mark,
 * whose id is their Slack person's.
 */
export const MessageMentionPersonView = Schema.Struct({
  userId: Schema.String,
  name: Schema.String,
  slack: Schema.optionalKey(Schema.Literal(true)),
});

export type MessageMentionPersonView = typeof MessageMentionPersonView.Type;

/**
 * What a message mentions, from the server's `MessageMentions`: the people
 * with their current names, and whether `<!channel>` and `<!here>`
 * counted. The window shows each token of the text by it
 * (`mentionTokens.ts`): a person's token whose id is not among `people`
 * shows as an unknown person.
 */
export const MessageMentionsView = Schema.Struct({
  people: Schema.Array(MessageMentionPersonView),
  channel: Schema.Boolean,
  here: Schema.Boolean,
});

export type MessageMentionsView = typeof MessageMentionsView.Type;

/**
 * One emoji's reactions on a message, as the window shows its pill, from
 * the server's `MessageReaction` with the person's own press shown at
 * once over it (see `ChannelMessagesView.reactionFailures` for a press
 * that failed):
 *
 * - `count`: how many people reacted with it (1 or more).
 * - `reacted`: whether the person looking did; the pill shows pressed, and
 *   a press takes it back (`setReaction` with `on: false`).
 * - `people`: up to ten of the others, never the person looking, in the
 *   order they reacted, for the tooltip: the emoji, then "Lauren, Varun,
 *   Priya and you" ("you" last, only when `reacted`), then "and 6 others"
 *   for the rest (`count` less the people named, less one when
 *   `reacted`). A press shown before the server answers changes `count`
 *   and `reacted`, never `people`.
 */
export const MessageReactionView = Schema.Struct({
  /** As the server stored it: only its shape is checked (`ShownEmoji`). */
  emoji: ShownEmoji,
  count: Schema.Int,
  reacted: Schema.Boolean,
  people: Schema.Array(MessageAuthorView),
});

export type MessageReactionView = typeof MessageReactionView.Type;

/** A file's media as the window shows it: see `MessageFileView.media`. */
export const MessageFileMediaView = Schema.Struct({
  kind: Schema.Literals(mediaKinds),
  durationMillis: Schema.NullOr(Schema.Int),
  pages: Schema.NullOr(Schema.Int),
});

export type MessageFileMediaView = typeof MessageFileMediaView.Type;

/**
 * A file sent with a message, or queued with one, as the window shows it:
 * plain values from the server's `MessageFile`, never its bytes. `kind`
 * is what the server read from the file's first bytes: only those four
 * kinds are drawn as an image, every other file is a download. `width`
 * and `height` are for layout only. `hasPreview`: whether the server holds
 * a small preview of the image. The name was chosen by whoever sent it:
 * draw it as plain text, never as HTML.
 */
export const MessageFileView = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  size: Schema.Int,
  kind: Schema.NullOr(FileKind),
  width: Schema.NullOr(Schema.Int),
  height: Schema.NullOr(Schema.Int),
  hasPreview: Schema.Boolean,
  /**
   * A video, a sound or a PDF (`MessageFile.media`), one of the media
   * kinds this app knows, its length and pages bounded; missing for any
   * other file (a kind it does not know included, which stays a download).
   * With it, `width` and `height` are a video's frame and `hasPreview`
   * says the server holds its poster or first page.
   */
  media: Schema.optionalKey(MessageFileMediaView),
});

export type MessageFileView = typeof MessageFileView.Type;

/** A message's author who is only in Slack, as the window shows them (`Message.slackAuthor`). */
export const SlackAuthorView = Schema.Struct({
  slackPersonId: Schema.String,
  name: Schema.String,
  kind: Schema.Literals(["person", "app"]),
  company: Schema.NullOr(Schema.String),
  /**
   * Whether the server has their Slack picture, which the window shows
   * through the app's scheme (`slackPictureUrl`), never by its address.
   */
  hasPicture: Schema.Boolean,
});

export type SlackAuthorView = typeof SlackAuthorView.Type;

/**
 * A file of a message from Slack that is not one of its Zeke files, as
 * the window shows it (`Message.slackFiles`): a card with its name, size
 * and state. `link` is its Slack address, only one that opens Slack
 * (`slackFileLinkOf`), else `null`; the card offers "Open in Slack" only
 * with one. The window never opens it itself: the card names the message
 * and the file's `position` (`openSlackFile`), and the main process opens
 * the address it holds, checked again. `downloadable` says the card's
 * press downloads it through the server (`downloadSlackFile`, by the
 * message and the position too). `reason` is why a file left in Slack
 * stays there, as the server said it (`slackFileReasons`, or a reason a
 * later server adds), missing when it did not say.
 */
export const SlackFileView = Schema.Struct({
  position: Schema.Int,
  name: Schema.String,
  size: Schema.NullOr(Schema.Number),
  state: Schema.Literals(slackFileStates),
  link: Schema.NullOr(Schema.String),
  downloadable: Schema.Boolean,
  reason: Schema.optionalKey(Schema.String),
});

export type SlackFileView = typeof SlackFileView.Type;

/**
 * One link preview of a message, as the window draws it under the text
 * (`Message.linkPreviews`, the server's `LinkPreview` with the same
 * meaning): a still placeholder while `loading`, a card once `ready`. Its
 * texts are plain text: draw them as text nodes, never as HTML. Its
 * pictures are never addresses: the window names them by the message and
 * `position` (`linkPreviewPictureUrl` in `@zeke/shared/linkPreviewPictures`),
 * and the main process fetches them with the account's token. The card
 * opens `url` through the same path as any link (`openMessageLink`,
 * checked again with `safeLinkUrl`).
 */
export const LinkPreviewView = Schema.Struct({
  position: Schema.Int,
  url: Schema.String,
  state: Schema.Literals(["loading", "ready"]),
  source: Schema.Literals(["page", "slack"]),
  siteName: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  hasImage: Schema.Boolean,
  hasIcon: Schema.Boolean,
  imageWidth: Schema.optionalKey(Schema.Int),
  imageHeight: Schema.optionalKey(Schema.Int),
});

export type LinkPreviewView = typeof LinkPreviewView.Type;

/** Who pinned a message and when (`MessagePin`), as the window shows it: never their id. */
export const MessagePinView = Schema.Struct({
  pinnedByName: Schema.NullOr(Schema.String),
  pinnedAt: Schema.DateTimeUtcFromString,
});

export type MessagePinView = typeof MessagePinView.Type;

/** One message, as the window shows it. */
export const MessageView = Schema.Struct({
  id: Schema.String,
  /** Its place in the channel: 1 for the first message, then one more each time. */
  sequence: Schema.Int,
  /**
   * Its place in the channel by time (`Message.position`), the order of
   * the main list and of a thread's replies; 0 for a copy read with none
   * (an edit's, a delete's or a reaction's answer), which only ever
   * stands for a message held already and takes its position. The window
   * has no use for it: the lists come in order.
   */
  position: Schema.Int,
  /** `null` when the account that wrote it no longer exists. */
  author: Schema.NullOr(MessageAuthorView),
  /**
   * Whether the account looking at the window wrote it. The list goes to
   * the bottom for the person's own new message.
   */
  isOwn: Schema.Boolean,
  /**
   * The Markdown exactly as it was sent. Other people wrote it: the window
   * draws it with `message-text.tsx`, never as HTML.
   */
  text: Schema.String,
  /** When the server saved it. It crosses IPC as an ISO string. */
  sentAt: Schema.DateTimeUtcFromString,
  /**
   * `null` for a written message. For a history line ("Ada added Linus
   * and shared the history"), what it says; its `text` is empty and
   * `author` is who added them. For the line of a Slack link
   * ({@link SlackLinkedEventView}), the Slack channel's name, with no
   * author.
   */
  event: Schema.NullOr(Schema.Union([MessageEventView, SlackLinkedEventView])),
  /**
   * `null` unless the message has replies: then its thread, for the line
   * under it. A reply never has one: a thread is one level deep.
   */
  thread: Schema.NullOr(ThreadSummaryView),
  /**
   * `null` unless the message is a reply. A history line, and a reply,
   * cannot be replied to: the window offers "Reply in thread" only on a
   * message with `event` and `reply` both `null`, and on a reply in the
   * main list it opens the reply's own thread.
   */
  reply: Schema.NullOr(ReplyMarkView),
  /** `null` when it mentions nobody. */
  mentions: Schema.NullOr(MessageMentionsView),
  /** Whether it counts as a mention of the person looking (`Message.mentionsReader`). */
  mentionsReader: Schema.Boolean,
  /**
   * When its text was last edited, `null` when never: the window marks it
   * "(edited)", with this time in the mark's tooltip. It crosses IPC as an
   * ISO string.
   */
  editedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  /**
   * Its place in the channel's changes (`Message.change`), 0 when it never
   * changed. The main process keeps the copy with the larger one; the
   * window has no use for it.
   */
  change: Schema.Int,
  /**
   * Whether the window offers Edit on it: the person looking wrote it, and
   * it is a written message (not a history line) that did not come from
   * Slack. Only saved messages are
   * here, so an unsent one never has it. The server still decides (it
   * refuses someone no longer in the channel); see `ChannelMessagesView.edits`.
   */
  canEdit: Schema.Boolean,
  /**
   * Whether it was deleted and still shows, as "This message was deleted.":
   * a message with replies, which keeps its `thread` (the reply line still
   * opens the thread, and the thread still takes replies). Its `text` is
   * empty and `author`, `mentions` and `editedAt` are `null`; it is never
   * the person's (`isOwn` false), and offers no Edit, Delete or menu. A
   * deleted message with no reply, and every deleted reply, leaves the
   * views instead.
   */
  deleted: Schema.Boolean,
  /**
   * Its reactions, one pill per emoji in order of first use (the server's
   * order; a pill the person's press adds shows last), with the person's
   * presses shown at once. Empty for none, and for a deleted message. The
   * window offers reactions on a written message only: not on a history
   * line (`event`), a deleted message, or an unsent one.
   */
  reactions: Schema.Array(MessageReactionView),
  /**
   * The files sent with it, in the order it shows them; missing for a
   * message with none (a deleted one has none). A row takes them as one
   * string (`filesKeyOf` in the window's `lib/messageFiles.ts`), as it
   * takes its mentions.
   */
  files: Schema.optionalKey(Schema.Array(MessageFileView)),
  /**
   * For a message copied into a conversation's shared history, how many
   * of its files did not come along (a copy carries none); missing for
   * none, and for a deleted message. The window says so under the
   * message.
   */
  filesNotCopied: Schema.optionalKey(Schema.Int),
  /**
   * For a message from Slack by someone matched to no member (`author` is
   * then `null`): their Slack name, person or app, and company, for the
   * row's tag and their profile card. Missing otherwise. The window never
   * gets their picture's address.
   */
  slackAuthor: Schema.optionalKey(SlackAuthorView),
  /**
   * For an app's message from Slack with buttons or menus, its Slack
   * address. The window only shows "Open in Slack" for it: the button
   * names the message (`openInSlack`), and the main process opens the
   * address it holds, only a Slack one. Missing otherwise.
   */
  openInSlack: Schema.optionalKey(Schema.String),
  /**
   * `true` for a message from a linked Slack channel (`Message.fromSlack`),
   * missing otherwise. Its own Slack author's `canEdit` is `true` (Zeke
   * edits and deletes it in Slack as them); nobody else edits or deletes
   * it from Zeke, moderators included, and the window says why
   * (`slackMessageRefusal`).
   */
  fromSlack: Schema.optionalKey(Schema.Boolean),
  /**
   * `true` when something the person wrote about this message did not
   * reach Slack (`Message.slackNotSent`): the row says "Not sent to Slack"
   * with Try again (`retrySlackSync`). Missing otherwise.
   */
  slackNotSent: Schema.optionalKey(Schema.Literal(true)),
  /** With `slackNotSent`: why (`slackNotSent.ts`'s reasons); missing for no reason known. */
  slackNotSentReason: Schema.optionalKey(Schema.String),
  /**
   * `true` when the message was written in Zeke inside a synced Slack DM while
   * its author did not have personal DM sync active (`Message.onlyInZeke`):
   * the row shows a muted "Only in Zeke" label. Missing otherwise.
   */
  onlyInZeke: Schema.optionalKey(Schema.Literal(true)),
  /** The agent that sent it as its author (`Message.sentByAgent`); missing for none, or deleted. */
  sentByAgent: Schema.optionalKey(Schema.String),
  /**
   * For a message from Slack, its Slack files that are not among `files`
   * ({@link SlackFileView}), drawn after them as cards; missing for none.
   */
  slackFiles: Schema.optionalKey(Schema.Array(SlackFileView)),
  /** A message the Slack history copy wrote into its band; missing otherwise. */
  slackHistory: Schema.optionalKey(Schema.Literal(true)),
  /** Any message the Slack history copy wrote (never "NEW"); missing otherwise. */
  copiedFromSlack: Schema.optionalKey(Schema.Literal(true)),
  /**
   * A doc card (`Message.docShared`): the row draws the card with Open in
   * place of its text, and offers no edit, delete, reaction or reply.
   * Missing for every other message.
   */
  docShared: Schema.optionalKey(DocSharedCard),
  /**
   * Its link previews, in the order of its links, at most three
   * ({@link LinkPreviewView}); missing for none (a deleted message has
   * none). A row takes them as one string (`linkPreviewsKeyOf` in the
   * window's `lib/linkPreviews.ts`). Left out of every message while the
   * channel's workspace has "Show link previews" off
   * (`WorkspaceView.linkPreviews`), cached ones included.
   */
  linkPreviews: Schema.optionalKey(Schema.Array(LinkPreviewView)),
  /**
   * `true` when its author removed some of its previews
   * (`Message.linkPreviewsRemoved`): the author's More menu offers "Show
   * previews". Missing otherwise.
   */
  linkPreviewsRemoved: Schema.optionalKey(Schema.Literal(true)),
  /**
   * That it is pinned in its channel (`Message.pinned`): who pinned it, by
   * name (`null` once their account is gone), and when. Missing when not
   * pinned, and for a deleted message. The row draws its pinned cue.
   */
  pinned: Schema.optionalKey(MessagePinView),
  /**
   * `true` when the person looking saved it for later (`Message.isSaved`),
   * whatever its saved item's status; missing otherwise, and for a deleted
   * message. The bar's Save button shows it filled.
   */
  isSaved: Schema.optionalKey(Schema.Literal(true)),
});

export type MessageView = typeof MessageView.Type;
export type MessageViewEncoded = typeof MessageView.Encoded;

/**
 * Where the newest messages of the channel on screen stand, with the same
 * meaning as the channels' lists.
 *
 * - `loading`: before the first answer.
 * - `loaded`: the last load worked.
 * - `unreachable`: the last load failed, or the account is not confirmed
 *   with the server right now; the messages loaded before stay.
 */
export const MessagesStatus = Schema.Literals(["loading", "loaded", "unreachable"]);

export type MessagesStatus = typeof MessagesStatus.Type;

/**
 * Where loading older messages stands.
 *
 * - `idle`: no load is out, and the last one, if any, worked.
 * - `loading`: a load is out.
 * - `failed`: the last load failed; the window offers "Try again".
 */
export const OlderMessagesStatus = Schema.Literals(["idle", "loading", "failed"]);

export type OlderMessagesStatus = typeof OlderMessagesStatus.Type;

/**
 * A message the person wrote that the server has not saved yet. The main
 * process keeps these in a queue on the computer (the local cache file),
 * several per channel in the order written, and sends them by itself when
 * the server can be reached again.
 *
 * - `waiting`: waiting to be sent: the server cannot be reached, or an
 *   earlier message of the channel goes first. The window shows "Waiting
 *   to send".
 * - `sending`: being sent now.
 * - `not-sent`: the server refused it, or kept answering in a way the app
 *   does not expect, for the reason in `problem`. Later messages still go.
 *   The window offers Try again, which sends it again with the same
 *   send-once id, and Delete.
 */
export const UnsentMessageStatus = Schema.Literals(["waiting", "sending", "not-sent"]);

export type UnsentMessageStatus = typeof UnsentMessageStatus.Type;

/**
 * What marks an unsent message as a reply: the thread it was written in,
 * kept with it on this computer until the server saves it.
 */
export const UnsentReplyView = Schema.Struct({
  /** The thread's parent, as the messages name it. */
  parentMessageId: Schema.String,
  /**
   * The start of the parent's text when the reply was written, as
   * `ReplyMarkView.parentExcerpt`; empty when the parent was not on this
   * computer. Plain text, never HTML.
   */
  parentExcerpt: Schema.String,
  /** Whether the parent's text is longer than the excerpt, as `ReplyMarkView.parentExcerptCut`. */
  parentExcerptCut: Schema.Boolean,
  /** Whether it is to show in the main list too ("Also send to"). */
  alsoInChannel: Schema.Boolean,
});

export type UnsentReplyView = typeof UnsentReplyView.Type;

/** One message of the queue, for the channel on screen. */
export const UnsentMessageView = Schema.Struct({
  /**
   * The id the main process made for it, which makes the server save it at
   * most once. The window names a message by it for Try again and Delete; the
   * main process checks it is a queued message of the channel on screen.
   */
  clientMessageId: Schema.String,
  text: Schema.String,
  status: UnsentMessageStatus,
  /** Why it was not sent, as a plain sentence for people; `null` unless `not-sent`. */
  problem: Schema.NullOr(Schema.String),
  /**
   * Whether the window offers Delete: always for one `not-sent`; for one
   * `waiting` once a try of it failed this run, so a message the server
   * keeps failing need not hold up its channel; never while `sending`.
   * The main process checks it again.
   */
  canDelete: Schema.Boolean,
  /**
   * Whether the window offers Try again: for one `not-sent`, unless its
   * files are no longer on the server, when every try would be refused
   * again and only Delete is offered. The main process checks it again.
   */
  canTryAgain: Schema.Boolean,
  /** The name of the account that wrote it, as its messages show it. */
  authorName: Schema.String,
  /** `null` for a message of the channel; for a reply, its thread. */
  reply: Schema.NullOr(UnsentReplyView),
  /**
   * The files it carries, already on the server, in the order sent;
   * missing for a message with none. Names and sizes only, never bytes.
   */
  files: Schema.optionalKey(Schema.Array(MessageFileView)),
});

export type UnsentMessageView = typeof UnsentMessageView.Type;

/**
 * Where sending stands for the channel on screen, for the quiet line by
 * the text box.
 *
 * - `idle`: nothing stops sending (a message may be on its way).
 * - `offline`: the server cannot be reached through this account right
 *   now (the last try got no answer, or the account could not be
 *   checked): what is written waits, and goes by itself later.
 * - `unconfirmed`: the account's sign-in is being checked with the server
 *   (the server refused it for a send, or the app is checking it): what
 *   is written waits, and goes by itself once the sign-in is confirmed.
 * - `reading`: the account's file on this computer may hold older unsent
 *   messages this run could not read yet (it was busy): nothing is sent
 *   until they are read, so each channel keeps its order.
 */
export const SendQueueStatus = Schema.Literals(["idle", "offline", "unconfirmed", "reading"]);

export type SendQueueStatus = typeof SendQueueStatus.Type;

/**
 * How many unsent messages one channel holds, through one account. The
 * window reads these to warn before an action that would delete them
 * (signing out, leaving), and to count those waiting in other channels.
 */
export const UnsentCount = Schema.Struct({
  accountId: Schema.String,
  workspaceId: Schema.String,
  channelId: Schema.String,
  /** Waiting or being sent. */
  waiting: Schema.Int,
  notSent: Schema.Int,
  /**
   * Of `notSent`, those whose channel or workspace is gone for the
   * person: the "Messages not sent" dialog lists them.
   */
  gone: Schema.Int,
});

export type UnsentCount = typeof UnsentCount.Type;

/**
 * Why the text box cannot queue another message: the channel, or the
 * account over all its channels, holds as many unsent messages as it may
 * (`@zeke/shared/unsentMessages`). `count` is how many it holds. Messages
 * of a channel that is gone for the person do not count.
 */
export const QueueFullView = Schema.Struct({
  scope: Schema.Literals(["channel", "account"]),
  count: Schema.Int,
});

export type QueueFullView = typeof QueueFullView.Type;

/**
 * A message the "Messages not sent" dialog lists, with Delete, because no
 * channel on screen can show it: one not sent because its channel or its
 * workspace is gone for the person, or one refused (marked not sent) in a
 * conversation the person can still reach but that is out of their list
 * (they hid it, maybe on another computer), which offers Try again too.
 * The names are the ones the channel and the workspace had when it was
 * written.
 */
export const GoneUnsentView = Schema.Struct({
  accountId: Schema.String,
  workspaceId: Schema.String,
  workspaceName: Schema.String,
  channelId: Schema.String,
  /**
   * As the send queue kept it: a channel's bare name, or a conversation's
   * title after a mark; `placeOfRememberedName` in `conversationTitles.ts`
   * turns it into words ("#design", "Ada, Linus").
   */
  channelName: Schema.String,
  clientMessageId: Schema.String,
  text: Schema.String,
  /**
   * Why a message of a hidden conversation was not sent, as a sentence for
   * people; `null` for one whose channel or workspace is gone, which the
   * dialog explains once for all.
   */
  problem: Schema.NullOr(Schema.String),
  /** Whether Try again may send it again: only a hidden conversation's. */
  canTryAgain: Schema.Boolean,
  /** `null` for a message of the channel; for a reply, its thread. */
  reply: Schema.NullOr(UnsentReplyView),
  /** The files it carries, as `UnsentMessageView.files`; missing for none. */
  files: Schema.optionalKey(Schema.Array(MessageFileView)),
});

export type GoneUnsentView = typeof GoneUnsentView.Type;

/**
 * How many of the person's replies in one thread of the channel on
 * screen the server has not saved yet, for the line under the parent in
 * the main list ("1 reply waiting to send", "1 reply not sent"), which
 * opens the thread: a reply "Not sent" is never out of sight while its
 * parent is on screen.
 */
export const UnsentRepliesCount = Schema.Struct({
  parentMessageId: Schema.String,
  /** Waiting or being sent. */
  waiting: Schema.Int,
  notSent: Schema.Int,
});

export type UnsentRepliesCount = typeof UnsentRepliesCount.Type;

/**
 * Where the open thread's newest replies stand.
 *
 * - `loading`: before the server's first answer (what this computer had
 *   shows meanwhile).
 * - `loaded`: the last load worked.
 * - `unreachable`: the last load failed, or the account is not confirmed
 *   with the server right now; the replies loaded before stay. With
 *   `parent` still `null`, the thread is not on this computer yet: the
 *   window says so plainly.
 * - `not-found`: the server says the message has no thread in this
 *   channel. The window says so, and offers to close the panel.
 * - `deleted`: the parent was deleted with no reply left (its last reply
 *   went, or it went after its last reply), so the thread is gone:
 *   `parent` is `null` and `replies` empty. The window says "This message
 *   was deleted.", and offers to close the panel; nothing loads or sends
 *   there any more. A parent deleted while replies remain keeps its thread
 *   open, as a `deleted` message.
 */
export const ThreadStatus = Schema.Literals([
  "loading",
  "loaded",
  "unreachable",
  "not-found",
  "deleted",
]);

export type ThreadStatus = typeof ThreadStatus.Type;

/** The thread open in the panel beside the main list: at most one, in the channel on screen. */
export const OpenThreadView = Schema.Struct({
  /** The message the thread hangs under, as the messages name it. */
  parentMessageId: Schema.String,
  /**
   * The parent, shown on top of the panel; `null` while it is not on this
   * computer (see `status`).
   */
  parent: Schema.NullOr(MessageView),
  /**
   * The loaded replies, oldest first, with none missing between the first
   * and the last. A reply someone else sends appears once the live
   * connection says so and the main process has fetched it.
   */
  replies: Schema.Array(MessageView),
  status: ThreadStatus,
  /** Whether older replies exist before the first one loaded: the window offers "Load older replies". */
  hasOlder: Schema.Boolean,
  /** Where loading older replies stands (`loadOlderReplies`), as for the main list. */
  olderStatus: OlderMessagesStatus,
  /**
   * The person's replies in this thread that the server has not saved
   * yet, in the order written, shown after `replies`; once saved, one
   * leaves this list and takes its place among `replies`. Try again and
   * Delete work on them as on the channel's unsent messages.
   */
  unsent: Schema.Array(UnsentMessageView),
  /**
   * The person's seen position when the thread opened with replies new to
   * them: the window's "NEW" line sits above the first reply past it that
   * someone else wrote, and stays there while marking it seen moves the
   * position on. `null` for none; it starts over when the thread opens
   * again.
   */
  newAfterSequence: Schema.NullOr(Schema.Int),
  /**
   * Whether the person follows the thread now: its summary's word, or for
   * a parent with no reply yet, their follow or unfollow since it opened,
   * else whether they wrote it.
   */
  following: Schema.Boolean,
});

export type OpenThreadView = typeof OpenThreadView.Type;

/**
 * What a click on a desktop notification asks the window to do, once:
 * show the channel's page (not Members) and, with a `messageId`, bring
 * that message into view once its row is drawn: of the main list, or,
 * with a `threadParentId`, a reply in that thread's panel (a search
 * result's reply). `null` asks for the page alone: a plain reply (its
 * thread opens), or a message that did not come with the newest messages.
 * `id` numbers each ask; the window says it acted on it (`revealHandled`),
 * and the main process then drops it.
 */
export const RevealMessageView = Schema.Struct({
  messageId: Schema.NullOr(Schema.String),
  /** The open thread's parent when `messageId` is one of its replies; missing for the main list. */
  threadParentId: Schema.optionalKey(Schema.String),
  id: Schema.Int,
});

export type RevealMessageView = typeof RevealMessageView.Type;

/**
 * Why an edit of a message was not saved, for the window to say in its own
 * words:
 *
 * - `offline`: the server could not be reached (no connection, a timeout,
 *   or the server said to come back later). Editing needs a connection: an
 *   edit never waits on this computer.
 * - `sign-in`: the server did not take the account's sign-in; the app is
 *   checking it again.
 * - `not-allowed`: the server refused it: the person may not edit this
 *   message (not theirs, or they are no longer in the channel: they join
 *   it again first).
 * - `person-left`: a one-to-one whose other person left the workspace.
 * - `invalid`: the server refused the text (too long, or only spaces).
 * - `slack-account`: in a channel synced with Slack, the person's own
 *   Slack account is not connected (`SlackAccountNeeded`).
 * - `not-done`: an answer the app did not expect.
 */
export const MessageEditProblem = Schema.Literals([
  "offline",
  "sign-in",
  "not-allowed",
  "person-left",
  "invalid",
  "slack-account",
  "not-done",
]);

export type MessageEditProblem = typeof MessageEditProblem.Type;

/**
 * An edit of one of the person's saved messages that the server has not
 * saved yet, in the main list or the open thread (`messageId` names it in
 * either). The main process owns its text from the save until the
 * server's answer: once saved, the edit leaves this list and the message
 * shows the new text, in one view.
 *
 * - `saving`: on its way. A newer text saved meanwhile goes right after
 *   it, and `text` is already that newer text.
 * - `failed`: not saved, for `problem`. The window offers Try again
 *   (`retryMessageEdit`) and Cancel (`cancelMessageEdit`), which drops the
 *   edit and leaves the message as it is.
 */
export const MessageEditView = Schema.Struct({
  messageId: Schema.String,
  /** The text being saved: what the message is to say. Draw it as a message's text. */
  text: Schema.String,
  status: Schema.Literals(["saving", "failed"]),
  /** Why it was not saved; `null` while `saving`. */
  problem: Schema.NullOr(MessageEditProblem),
  /**
   * The server's own sentence for a `not-allowed` or `slack-account`
   * refusal that carried one ("This message was posted through Zeke Sync,
   * which is off. Try again later."), shown as plain text in place of the
   * problem's words. Left out otherwise.
   */
  refusal: Schema.optionalKey(Schema.String),
});

export type MessageEditView = typeof MessageEditView.Type;

/**
 * Why a delete of a message was not done, for the window to say in its own
 * words:
 *
 * - `offline`: the server could not be reached (no connection, a timeout,
 *   or the server said to come back later). Deleting needs a connection: a
 *   delete never waits on this computer.
 * - `sign-in`: the server did not take the account's sign-in; the app is
 *   checking it again.
 * - `not-allowed`: the server refused it: the person may not delete this
 *   message (their role changed, say).
 * - `slack-account`: in a channel synced with Slack, the person's own
 *   Slack account is not connected (`SlackAccountNeeded`).
 * - `not-done`: an answer the app did not expect.
 */
export const MessageDeleteProblem = Schema.Literals([
  "offline",
  "sign-in",
  "not-allowed",
  "slack-account",
  "not-done",
]);

export type MessageDeleteProblem = typeof MessageDeleteProblem.Type;

/**
 * A delete the person asked for that the server has not done yet, of a
 * message in the main list or the open thread (`messageId` names it in
 * either). The message stays where it is meanwhile, never hidden ahead of
 * the answer: a failure would bring it back.
 *
 * - `deleting`: on its way (or waiting for an edit of the same message
 *   still out, which goes first). The window shows the message dimmed,
 *   "Deleting…", with no actions on it.
 * - `failed`: not done, for `problem`. The window offers Try again
 *   (`retryMessageDelete`) and Cancel (`cancelMessageDelete`), which leaves
 *   the message as it is.
 *
 * Once done, the delete leaves this list in the same view in which the
 * message leaves the lists (or shows as `deleted`, with replies). A message
 * deleted meanwhile from elsewhere counts as done.
 */
export const MessageDeleteView = Schema.Struct({
  messageId: Schema.String,
  status: Schema.Literals(["deleting", "failed"]),
  /** Why it was not done; `null` while `deleting`. */
  problem: Schema.NullOr(MessageDeleteProblem),
  /** The server's own sentence for its refusal, as an edit's `refusal` says. */
  refusal: Schema.optionalKey(Schema.String),
});

export type MessageDeleteView = typeof MessageDeleteView.Type;

/**
 * Why a press of a reaction did not take, for the window to say in its own
 * words:
 *
 * - `offline`: the server could not be reached (no connection, a timeout,
 *   or the server said to come back later). A reaction needs a connection:
 *   it never waits on this computer.
 * - `sign-in`: the server did not take the account's sign-in; the app is
 *   checking it again.
 * - `not-allowed`: the server refused it: the person may not post here
 *   (they only view the channel, or left it: they join it first), or the
 *   message takes no reaction.
 * - `person-left`: a one-to-one whose other person left the workspace.
 * - `too-many`: the message already carries the most different emoji
 *   (`maxReactionsPerMessage`, 20); one of those may still be added.
 * - `too-fast`: the person made more reaction requests in the workspace
 *   than the server takes in a short while (`reactionToggleLimit`).
 * - `slack-account`: in a channel synced with Slack, the person's own
 *   Slack account is not connected (`SlackAccountNeeded`).
 * - `not-done`: an answer the app did not expect.
 */
export const ReactionProblem = Schema.Literals([
  "offline",
  "sign-in",
  "not-allowed",
  "person-left",
  "too-many",
  "too-fast",
  "slack-account",
  "not-done",
]);

export type ReactionProblem = typeof ReactionProblem.Type;

/**
 * A press of a reaction that did not take, on a message of the main list or
 * the open thread (`messageId` names it in either): adding (`on`) or taking
 * back `emoji`. The pill is back as the server has it. The window shows a
 * small line by the message's reactions with Try again (`retryReaction`)
 * and a way to dismiss it (`dismissReactionFailure`); a newer press of the
 * same emoji on the same message replaces it. A message deleted meanwhile
 * leaves no failure: it simply goes.
 */
export const ReactionFailureView = Schema.Struct({
  messageId: Schema.String,
  /** The pill's emoji as pressed: its shape only, as a pill shows it (`ShownEmoji`). */
  emoji: ShownEmoji,
  on: Schema.Boolean,
  problem: ReactionProblem,
});

export type ReactionFailureView = typeof ReactionFailureView.Type;

/**
 * Why the person's Remove preview or Show previews did not take, for the
 * window to say in its own words: `offline` (no connection; it needs the
 * server and is never queued), `sign-in` (the account is being checked
 * again), `not-allowed` (the server refused: not their message any more,
 * or they may no longer post there), `not-done` (an answer the app did
 * not expect).
 */
export const LinkPreviewProblem = Schema.Literals([
  "offline",
  "sign-in",
  "not-allowed",
  "not-done",
]);

export type LinkPreviewProblem = typeof LinkPreviewProblem.Type;

/**
 * The person's Remove preview or Show previews on one of their messages
 * of the main list or the open thread, not answered yet or not done
 * (`messageId` names it): `out` while on its way (a removed card is
 * already gone from the message's `linkPreviews`), `failed` with
 * `problem`, which the window shows under the message with Try again
 * (`retryLinkPreviewChange`) and Dismiss (`dismissLinkPreviewFailure`).
 * `action` is the last one asked.
 */
export const LinkPreviewChangeView = Schema.Struct({
  messageId: Schema.String,
  action: Schema.Literals(["remove", "show"]),
  status: Schema.Literals(["out", "failed"]),
  problem: Schema.optionalKey(LinkPreviewProblem),
});

export type LinkPreviewChangeView = typeof LinkPreviewChangeView.Type;

/**
 * Whether editing, and deleting, can work now through the account of the
 * channel on screen, for the window's Edit and Delete items (disabled,
 * with the reason, when they cannot):
 *
 * - `available`: as far as the app knows, the server answers.
 * - `offline`: the server cannot be reached through this account right now
 *   (the last call got no answer, or the account could not be checked).
 * - `unconfirmed`: the account's sign-in is being checked with the server.
 *
 * The same facts as `sendQueueStatus`'s `offline` and `unconfirmed`. The
 * live view's `reconnecting` says the same of the connection, and the
 * window may treat it as `offline` too.
 */
export const EditAvailability = Schema.Literals(["available", "offline", "unconfirmed"]);

export type EditAvailability = typeof EditAvailability.Type;

/** The messages of the channel on screen. */
export const ChannelMessagesView = Schema.Struct({
  /** The channel on screen, in this account's workspace, as the channels view names it. */
  accountId: Schema.String,
  workspaceId: Schema.String,
  channelId: Schema.String,
  /**
   * Where the newest messages stand. While `unreachable`, `messages` is
   * what was loaded before, never "no messages".
   */
  status: MessagesStatus,
  /**
   * The loaded messages of the main list, oldest first, with none missing
   * from the oldest loaded to the newest loaded. The main list holds every
   * message but the plain replies (those not sent with "Also send to"),
   * which show only in their thread. A message someone else sends appears
   * once the live connection says so and the main process has fetched it.
   */
  messages: Schema.Array(MessageView),
  /** Whether older messages exist before the first one loaded. */
  hasOlder: Schema.Boolean,
  olderStatus: OlderMessagesStatus,
  /**
   * The person's messages in this channel that the server has not saved
   * yet and that show in the main list, in the order written: all but
   * the plain replies, which show in their thread's panel
   * (`thread.unsent`). The window shows them after `messages`; once
   * saved, a message leaves this list and takes its place among
   * `messages`, after whatever others wrote meanwhile.
   */
  unsent: Schema.Array(UnsentMessageView),
  /** The threads of this channel that hold unsent replies of the person, each once. */
  unsentReplies: Schema.Array(UnsentRepliesCount),
  /**
   * The thread open beside the main list, or `null`. It closes when the
   * channel leaves the screen. The text box of the thread and the
   * channel's share `sendQueueStatus`, `queueFull` and `savedOnComputer`:
   * the queue and its caps count replies too.
   */
  thread: Schema.NullOr(OpenThreadView),
  sendQueueStatus: SendQueueStatus,
  /** Set when the text box cannot queue another message here; `null` otherwise. */
  queueFull: Schema.NullOr(QueueFullView),
  /**
   * Whether every unsent message of this account is saved on this
   * computer. `false` after writing them failed (a full disk, say): the
   * main process keeps trying, and quitting meanwhile would lose them.
   */
  savedOnComputer: Schema.Boolean,
  /**
   * Whether sending is paused in this channel's workspace, through this
   * account: its sends kept getting answers the app does not expect
   * (a 500, say), none succeeding there, while the server answered other
   * calls. The messages
   * keep waiting, and the main process tries one now and then; the window
   * shows one notice with Retry all (`retryAllUnsent`). Missing means not.
   */
  sendingPaused: Schema.optionalKey(Schema.Literal(true)),
  /** A message to bring into view once, or missing (see {@link RevealMessageView}). */
  reveal: Schema.optionalKey(RevealMessageView),
  /**
   * The person's edits of messages of this channel (the main list's and
   * the open thread's) not saved yet, each once, by `messageId`.
   */
  edits: Schema.Array(MessageEditView),
  /**
   * The person's deletes of messages of this channel (the main list's and
   * the open thread's) not done yet, each once, by `messageId`.
   */
  deletes: Schema.Array(MessageDeleteView),
  /**
   * The ids of the messages of this channel (the main list's and the open
   * thread's) found deleted and dropped from the lists while it is on
   * screen; missing when there are none. A row can also be missing for a
   * moment (a page that replaced the run, a thread loading again), so the
   * window closes an edit box or a delete confirmation whose row left
   * only when its id is here.
   */
  droppedIds: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * The person's messages here deleted in Zeke whose delete did not reach
   * Slack, by when each was sent: the window lists them, "Not deleted in
   * Slack", with Try again (`retrySlackSync`). Missing for none.
   */
  slackNotDeleted: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        messageId: Schema.String,
        sentAt: Schema.String,
        /** Why (`slackNotSent.ts`'s reasons); missing for no reason known. */
        reason: Schema.optionalKey(Schema.String),
        /** Its Try again went through: "Deleted in Slack." Missing while not. */
        done: Schema.optionalKey(Schema.Literal(true)),
      }),
    ),
  ),
  /**
   * The messages whose Try again (`retrySlackSync`) is out or not read back
   * yet: the window shows it pending, and the main process takes no second
   * press. Missing for none.
   */
  slackRetrying: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * The messages whose Try again went through while the channel is on
   * screen: the window says "Sent to Slack." where the line was. Missing
   * for none.
   */
  slackSent: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * Whether the person deletes others' messages here (`moderates`) in a
   * channel synced with Slack: the server deletes them in Slack first, so
   * the confirmation says so, a message from Slack is theirs to delete
   * too (`deleteAsOf`), and a refusal comes back as one of
   * `slackModeratorDeleteRefusals`, shown as it is. Missing means not.
   */
  slackModerated: Schema.optionalKey(Schema.Literal(true)),
  /** Whether editing and deleting can work now (see {@link EditAvailability}). */
  editAvailability: EditAvailability,
  /**
   * Whether the person may delete others' messages here: an owner or admin
   * of the workspace, in a channel (never a conversation), by
   * `canDeleteMessage`, the server's own rule. With each message's
   * `canEdit` (their own), it says how they may delete it (`deleteAsOf` in
   * `workspacePermissions.ts`, for the window and the main process alike);
   * the server still decides.
   */
  moderates: Schema.Boolean,
  /**
   * The person's presses of reactions in this channel that did not take,
   * each once by message and emoji (see {@link ReactionFailureView}).
   * Reactions need the server, like editing: the window offers them only
   * while `editAvailability` is `available`.
   */
  reactionFailures: Schema.Array(ReactionFailureView),
  /**
   * The person's Remove preview and Show previews not answered yet or not
   * done, one per message ({@link LinkPreviewChangeView}); missing for none.
   */
  linkPreviewChanges: Schema.optionalKey(Schema.Array(LinkPreviewChangeView)),
});

export type ChannelMessagesView = typeof ChannelMessagesView.Type;
export type ChannelMessagesViewEncoded = typeof ChannelMessagesView.Encoded;

/**
 * Everything the window needs to draw the messages of the channel on
 * screen. The main process sends a fresh one after every change.
 */
export const MessagesView = Schema.TaggedStruct("MessagesView", {
  /** `null` when no channel is on screen. */
  channel: Schema.NullOr(ChannelMessagesView),
  /** Every channel, of every account on this computer, that holds unsent messages. */
  unsentCounts: Schema.Array(UnsentCount),
  /**
   * The messages of every account that is not signed out that were not
   * sent because their channel or workspace is gone for the person, and
   * the not-sent messages of the conversations out of the list on screen
   * that the person can still reach, in the order written. Shown only in
   * the "Messages not sent" dialog.
   */
  goneUnsent: Schema.Array(GoneUnsentView),
  /**
   * The accounts whose unsent messages could not be read from this
   * computer yet (their file was busy, or the cache folder could not be
   * read): the counts above may miss some of theirs, so a warning before
   * signing out cannot say there are none.
   */
  uncheckedAccounts: Schema.Array(Schema.String),
  /**
   * The last problem that is not about one unsent message, as a plain
   * sentence for people, or `null`. "You are no longer in …" is the
   * channels view's notice, not this one.
   */
  notice: Schema.NullOr(Schema.String),
});

export type MessagesView = typeof MessagesView.Type;
export type MessagesViewEncoded = typeof MessagesView.Encoded;

/**
 * What became of a message the window asked to send.
 *
 * - `queued`: it is on this computer, waiting or on its way: the text box
 *   clears that channel's draft.
 * - `queue-full`: not queued, at a cap of the queue (see `QueueFullView`).
 * - `not-on-screen`: not queued, the channel is no longer on screen, or,
 *   for a reply, its thread is no longer the one open.
 * - `not-valid`: not queued, the request was not valid.
 */
export const MessageSendOutcome = Schema.Literals([
  "queued",
  "queue-full",
  "not-on-screen",
  "not-valid",
]);

export type MessageSendOutcome = typeof MessageSendOutcome.Type;

/**
 * What makes a message the window sends a reply: the thread open in the
 * panel, by its parent, and whether the reply shows in the main list too
 * (the "Also send to" checkbox, unchecked by default).
 */
export const SendReplyRequest = Schema.Struct({
  parentMessageId: MessageId,
  alsoInChannel: Schema.Boolean,
});

export type SendReplyRequest = typeof SendReplyRequest.Type;

/** The main process's answer to a send: what became of the message, and the view after it. */
export const MessageSendAnswer = Schema.Struct({
  outcome: MessageSendOutcome,
  view: MessagesView,
});

export type MessageSendAnswer = typeof MessageSendAnswer.Type;

export type MessageSendAnswerEncoded = typeof MessageSendAnswer.Encoded;
