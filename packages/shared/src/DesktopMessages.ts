import { Schema } from "effect";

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

/** One message, as the window shows it. */
export const MessageView = Schema.Struct({
  id: Schema.String,
  /** Its place in the channel: 1 for the first message, then one more each time. */
  sequence: Schema.Int,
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
   * `author` is who added them.
   */
  event: Schema.NullOr(MessageEventView),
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
  /** The name of the account that wrote it, as its messages show it. */
  authorName: Schema.String,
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
});

export type GoneUnsentView = typeof GoneUnsentView.Type;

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
   * The loaded messages, oldest first, with no gap: from the oldest loaded
   * to the newest loaded. A message someone else sends appears once the
   * live connection says so and the main process has fetched it.
   */
  messages: Schema.Array(MessageView),
  /** Whether older messages exist before the first one loaded. */
  hasOlder: Schema.Boolean,
  olderStatus: OlderMessagesStatus,
  /**
   * The person's messages in this channel that the server has not saved
   * yet, in the order written. The window shows them after `messages`;
   * once saved, a message leaves this list and takes its place among
   * `messages`, after whatever others wrote meanwhile.
   */
  unsent: Schema.Array(UnsentMessageView),
  sendQueueStatus: SendQueueStatus,
  /** Set when the text box cannot queue another message here; `null` otherwise. */
  queueFull: Schema.NullOr(QueueFullView),
  /**
   * Whether every unsent message of this account is saved on this
   * computer. `false` after writing them failed (a full disk, say): the
   * main process keeps trying, and quitting meanwhile would lose them.
   */
  savedOnComputer: Schema.Boolean,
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
 * - `not-on-screen`: not queued, the channel is no longer on screen.
 * - `not-valid`: not queued, the request was not valid.
 */
export const MessageSendOutcome = Schema.Literals([
  "queued",
  "queue-full",
  "not-on-screen",
  "not-valid",
]);

export type MessageSendOutcome = typeof MessageSendOutcome.Type;

/** The main process's answer to a send: what became of the message, and the view after it. */
export const MessageSendAnswer = Schema.Struct({
  outcome: MessageSendOutcome,
  view: MessagesView,
});

export type MessageSendAnswer = typeof MessageSendAnswer.Type;
export type MessageSendAnswerEncoded = typeof MessageSendAnswer.Encoded;
