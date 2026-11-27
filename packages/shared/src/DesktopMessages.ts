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
 * The message the person wrote in this channel that is not saved yet.
 *
 * - `sending`: the main process is sending it. Another send in this
 *   channel does nothing until it is answered.
 * - `failed`: it was not sent, for the reason in `problem`. The window
 *   keeps `text` in the text box and offers "Try again", its own request
 *   (`retryUnsentMessage`) that carries no text: the main process sends
 *   the text it holds again with the same `clientMessageId`, so a message
 *   the server did save, whose answer was lost, is not posted twice.
 */
export const UnsentMessageView = Schema.Struct({
  text: Schema.String,
  status: Schema.Literals(["sending", "failed"]),
  /** Why it was not sent, as a plain sentence for people; `null` while sending. */
  problem: Schema.NullOr(Schema.String),
});

export type UnsentMessageView = typeof UnsentMessageView.Type;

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
   * to the newest loaded. Nothing is live yet, so a message someone else
   * sends appears when the channel loads again.
   */
  messages: Schema.Array(MessageView),
  /** Whether older messages exist before the first one loaded. */
  hasOlder: Schema.Boolean,
  olderStatus: OlderMessagesStatus,
  /** The person's message that is not saved yet, or `null`. */
  unsent: Schema.NullOr(UnsentMessageView),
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
  /**
   * The last problem that is not about the unsent message, as a plain
   * sentence for people, or `null`. "You are no longer in …" is the
   * channels view's notice, not this one.
   */
  notice: Schema.NullOr(Schema.String),
});

export type MessagesView = typeof MessagesView.Type;
export type MessagesViewEncoded = typeof MessagesView.Encoded;
