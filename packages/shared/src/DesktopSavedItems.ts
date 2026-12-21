import { Schema } from "effect";
import { ChannelId } from "./Channels.ts";
import { MessageId } from "./Messages.ts";
import { SavedItem, SavedItemCounts, SavedItemId, SavedItemStatus } from "./SavedItems.ts";

/**
 * What the desktop window may know of the person's saved messages ("Later")
 * in the selected workspace. The main process keeps the list and keeps it
 * live (`SavedItems`); like the other views, it never carries a token.
 */

/**
 * Where loading the selected workspace's saved items stands: not asked
 * yet, the first page out, a page shown, or the first page failed (`error`
 * then says why, plainly).
 */
export const SavedItemsStatus = Schema.Literals(["idle", "loading", "loaded", "error"]);

export type SavedItemsStatus = typeof SavedItemsStatus.Type;

/**
 * The selected workspace's saved items, as the window shows them: the tab
 * (`status`) and whether only items with a reminder are listed, the pages
 * loaded so far in the server's order, the counts of every tab and of due
 * reminders (`counts`, whatever the tab), and whether older pages follow.
 */
export const SavedItemsWorkspaceView = Schema.Struct({
  accountId: Schema.String,
  workspaceId: Schema.String,
  status: SavedItemStatus,
  remindersOnly: Schema.Boolean,
  items: Schema.Array(SavedItem),
  counts: SavedItemCounts,
  hasMore: Schema.Boolean,
  /** Whether a background first-page reload is out over the shown list. */
  reloading: Schema.Boolean,
  loadingMore: Schema.Boolean,
  loadStatus: SavedItemsStatus,
  /** Why the last load or change failed, as a plain sentence, or `null`. */
  error: Schema.NullOr(Schema.String),
});

export type SavedItemsWorkspaceView = typeof SavedItemsWorkspaceView.Type;

/** What the window gets of the saved items: the selected workspace's, or `null` with none. */
export const SavedItemsView = Schema.TaggedStruct("SavedItemsView", {
  workspace: Schema.NullOr(SavedItemsWorkspaceView),
});

export type SavedItemsView = typeof SavedItemsView.Type;
export type SavedItemsViewEncoded = typeof SavedItemsView.Encoded;

/**
 * What the window asks of one saved item: a new status, a new reminder
 * (`null` clears it), or both. Times cross IPC as ISO 8601 strings in UTC.
 */
export const SavedItemChange = Schema.Struct({
  status: Schema.optionalKey(SavedItemStatus),
  remindAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export type SavedItemChange = typeof SavedItemChange.Type;

/** One saved item to change or remove, by id. */
export const SavedItemRef = Schema.Struct({ savedItemId: SavedItemId });

/**
 * A message to save, unsave or pin, by its channel and id, as the window
 * names it.
 */
export const MessageRef = Schema.Struct({ channelId: ChannelId, messageId: MessageId });

export type MessageRef = typeof MessageRef.Type;
