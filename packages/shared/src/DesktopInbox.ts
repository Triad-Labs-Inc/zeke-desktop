import { Schema } from "effect";
import { ChannelId } from "./Channels.ts";
import { InboxFilter, InboxItem } from "./Inbox.ts";
import { MessageId } from "./Messages.ts";

/**
 * Where loading the selected workspace's Inbox stands: not asked yet, the
 * first page out, a page shown, or the first page failed (`error` then
 * says why, plainly).
 */
export const InboxStatus = Schema.Literals(["idle", "loading", "loaded", "error"]);

export type InboxStatus = typeof InboxStatus.Type;

/**
 * The selected workspace's Inbox, as the window shows it (`Inbox` in the
 * main process keeps it, and keeps it live): the pages loaded so far,
 * newest activity first, whether older ones follow, and how many items of
 * the whole Inbox are unread (`unreadCount`, whatever the filter), for
 * the rail's badge.
 */
export const InboxWorkspaceView = Schema.Struct({
  accountId: Schema.String,
  workspaceId: Schema.String,
  /** Which kind of item is listed (the filter pills). */
  filter: InboxFilter,
  /** Whether only unread items are listed (the Unreads switch). */
  unreadsOnly: Schema.Boolean,
  items: Schema.Array(InboxItem),
  /** How many items of the whole Inbox are unread, up to the server's cap. */
  unreadCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  hasMore: Schema.Boolean,
  /** Whether a background first-page reload is out over the shown list. */
  reloading: Schema.optionalKey(Schema.Boolean),
  /** Whether "Show older activity" is out. */
  loadingMore: Schema.Boolean,
  status: InboxStatus,
  /** Why the last load or mark failed, as a plain sentence, or `null`. */
  error: Schema.NullOr(Schema.String),
  /** Whether "Mark all read" is out. */
  markingAllRead: Schema.Boolean,
});

export type InboxWorkspaceView = typeof InboxWorkspaceView.Type;

/** What the window gets of the Inbox: the selected workspace's, or `null` with none. */
export const InboxView = Schema.TaggedStruct("InboxView", {
  workspace: Schema.NullOr(InboxWorkspaceView),
});

export type InboxView = typeof InboxView.Type;
export type InboxViewEncoded = typeof InboxView.Encoded;

/**
 * What the window asks the main process to open for an Inbox item: its
 * channel, and its thread for a reply or a thread (`null` for a message
 * of the main list, whose thread panel then closes). The window brings
 * the item's message (`messageId`, `null` for none) into view itself,
 * once the main process has loaded the page that holds it.
 */
export const InboxItemTarget = Schema.Struct({
  channelId: ChannelId,
  parentMessageId: Schema.NullOr(MessageId),
  messageId: Schema.NullOr(MessageId),
});

export type InboxItemTarget = typeof InboxItemTarget.Type;
export type InboxItemTargetEncoded = typeof InboxItemTarget.Encoded;
