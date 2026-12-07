import { Schema } from "effect";
import { ChannelNotify } from "./NotificationSettings.ts";

/**
 * What the desktop window may know about unread messages: which channels
 * and conversations of each workspace in the rail have messages the person
 * has not read, how many, and where the "NEW" line goes in the channel on
 * screen. The main process works it out from the server's read positions
 * and the live notices (`src/main/unread` in the desktop app) and sends it
 * over IPC; like the other views, it never carries a session token, and it
 * holds no message text.
 */

/**
 * What the window shows of the selected workspace, as it tells the main
 * process: the selected channel's page (`channel`), only that channel's
 * open thread (`thread`, Home's Threads view: the thread is marked seen,
 * the channel never read), or anything else (`other`: Members, Settings
 * over it, nothing).
 */
export const ShownPage = Schema.Literals(["channel", "thread", "other"]);

export type ShownPage = typeof ShownPage.Type;

/** One channel or conversation with unread messages, or unread mentions, or both. */
export const UnreadChannelView = Schema.Struct({
  channelId: Schema.String,
  /**
   * How many messages are unread. The server stops counting at
   * `unreadCountCap`, and the window shows anything past 99 as "99+".
   */
  unreadCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /**
   * How many mentions of the person are unread, `<!channel>` and `<!here>`
   * included, and those in a plain reply, which leaves the channel itself
   * read. Capped like `unreadCount`. A channel's badge counts these.
   */
  mentionCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export type UnreadChannelView = typeof UnreadChannelView.Type;

/** One channel or conversation whose own notification setting is not the account's. */
export const UnreadChannelNotifyView = Schema.Struct({
  channelId: Schema.String,
  /** Never `usual`: a channel missing from the list has that one. */
  setting: ChannelNotify,
});

export type UnreadChannelNotifyView = typeof UnreadChannelNotifyView.Type;

/** The unread channels of one workspace in the rail, reached through one account. */
export const UnreadWorkspaceView = Schema.Struct({
  accountId: Schema.String,
  workspaceId: Schema.String,
  /**
   * Only the channels with an unread message or mention; a channel
   * missing here is read. Any at all puts the rail's dot on the
   * workspace, but a muted channel (`nothing` below) only for a mention.
   */
  channels: Schema.Array(UnreadChannelView),
  /**
   * The channels whose own notification setting is not `usual`, a change
   * from this computer still waiting for the server's answer included.
   * `nothing` is a muted channel: greyed in the sidebar, and on the
   * sidebar, the rail and the Dock only for a mention of the person.
   */
  notifySettings: Schema.Array(UnreadChannelNotifyView),
});

export type UnreadWorkspaceView = typeof UnreadWorkspaceView.Type;

/**
 * Where the "NEW" line goes in the channel on screen: above the first
 * message of the main list with a sequence past `afterSequence` that
 * someone else wrote. It is set when the channel comes on screen with
 * unread messages (or the window gets focus back while it has some), and
 * stays until another channel comes on screen.
 */
export const UnreadNewLine = Schema.Struct({
  accountId: Schema.String,
  workspaceId: Schema.String,
  channelId: Schema.String,
  afterSequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export type UnreadNewLine = typeof UnreadNewLine.Type;

/** Everything the window needs to show what is unread. */
export const UnreadView = Schema.TaggedStruct("UnreadView", {
  /** Every workspace the main process knows read state for, in no particular order. */
  workspaces: Schema.Array(UnreadWorkspaceView),
  /** The "NEW" line of the channel on screen, or `null` for none. */
  newLine: Schema.NullOr(UnreadNewLine),
});

export type UnreadView = typeof UnreadView.Type;
export type UnreadViewEncoded = typeof UnreadView.Encoded;
