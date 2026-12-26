import type { SavedItemsViewEncoded } from "@zeke/shared";
import type { SavedItemStatus } from "@zeke/shared/savedItemRules";

/**
 * The IPC of saved messages (Saved, in Home), apart from `ipc.ts`
 * (which spreads these names into `IpcChannel` and whose `ZekeApi`
 * extends {@link SavedItemsZekeApi}), so that file stays small.
 */
export const SavedItemsIpcChannel = {
  getSavedItems: "saved:get",
  refreshSavedItems: "saved:refresh",
  setSavedItemsStatus: "saved:set-status",
  setSavedItemsRemindersOnly: "saved:set-reminders-only",
  loadMoreSavedItems: "saved:load-more",
  saveMessage: "saved:save-message",
  unsaveMessage: "saved:unsave-message",
  updateSavedItem: "saved:update",
  findSavedItem: "saved:find",
  deleteSavedItem: "saved:delete",
  openSavedItem: "saved:open",
  /** Main to window: the selected workspace's saved items changed. */
  savedItemsChanged: "saved:changed",
} as const;

/** The channels the window invokes for saved items, like `inboxChannels`. */
export const savedItemsChannels = [
  SavedItemsIpcChannel.getSavedItems,
  SavedItemsIpcChannel.refreshSavedItems,
  SavedItemsIpcChannel.setSavedItemsStatus,
  SavedItemsIpcChannel.setSavedItemsRemindersOnly,
  SavedItemsIpcChannel.loadMoreSavedItems,
  SavedItemsIpcChannel.saveMessage,
  SavedItemsIpcChannel.unsaveMessage,
  SavedItemsIpcChannel.updateSavedItem,
  SavedItemsIpcChannel.findSavedItem,
  SavedItemsIpcChannel.deleteSavedItem,
  SavedItemsIpcChannel.openSavedItem,
] as const;

export type SavedItemsChannel = (typeof savedItemsChannels)[number];

/** One saved item, as it crosses IPC. */
export type SavedItemEncoded = NonNullable<SavedItemsViewEncoded["workspace"]>["items"][number];

/**
 * What a change answers: done, or one calm sentence saying why not. The
 * list itself arrives as a new view (`onSavedItemsChanged`).
 */
export type SavedItemAnswer =
  { readonly ok: true } | { readonly ok: false; readonly message: string };

/** What a change of one saved item answers: the item as the server has it now, or why not. */
export type SavedItemUpdateAnswer =
  | { readonly ok: true; readonly item: SavedItemEncoded }
  | { readonly ok: false; readonly message: string };

/** A change of one saved item: its status, its reminder (ISO 8601 in UTC; `null` clears it), or both. */
export interface SavedItemUpdate {
  readonly status?: SavedItemStatus;
  readonly remindAt?: string | null;
}

/**
 * Where a saved item opens: its channel, its thread's parent (the message
 * itself for one of the main list, whose thread then shows beside), and
 * the reply to bring into view (`null` for the parent itself). A doc's card
 * can have no thread: its parent is `null`, and `messageId` is the card, in
 * the channel's list.
 */
export interface SavedItemTarget {
  readonly channelId: string;
  readonly parentMessageId: string | null;
  readonly messageId: string | null;
}

/**
 * What `window.zeke` offers for saved messages. Each call names the
 * workspace it acts on, and the list calls do nothing for one no longer
 * on screen.
 */
export interface SavedItemsZekeApi {
  /** The selected workspace's saved items. */
  savedItems(): Promise<SavedItemsViewEncoded>;
  /** Reads the list again now (Try again). */
  refreshSavedItems(accountId: string, workspaceId: string): Promise<SavedItemsViewEncoded>;
  /** A tab: In progress, Archived or Completed. */
  setSavedItemsStatus(
    accountId: string,
    workspaceId: string,
    status: SavedItemStatus,
  ): Promise<SavedItemsViewEncoded>;
  /** The Reminders switch: only items with a reminder, or all. */
  setSavedItemsRemindersOnly(
    accountId: string,
    workspaceId: string,
    remindersOnly: boolean,
  ): Promise<SavedItemsViewEncoded>;
  /** "Show more". */
  loadMoreSavedItems(accountId: string, workspaceId: string): Promise<SavedItemsViewEncoded>;
  /**
   * Saves the message, with a reminder at `remindAt` (ISO 8601
   * in UTC) or none; saving it again puts it back in progress.
   */
  saveMessage(
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    remindAt?: string | null,
  ): Promise<SavedItemAnswer>;
  /** Removes the message from Saved. */
  unsaveMessage(
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ): Promise<SavedItemAnswer>;
  /** Completes, archives, reopens, or sets or clears the reminder of one saved item. */
  updateSavedItem(
    accountId: string,
    workspaceId: string,
    savedItemId: string,
    update: SavedItemUpdate,
  ): Promise<SavedItemUpdateAnswer>;
  /** One saved item as it is now, on whichever tab; `null` when it cannot be found. */
  findSavedItem(
    accountId: string,
    workspaceId: string,
    savedItemId: string,
  ): Promise<SavedItemEncoded | null>;
  /** Removes one saved item. */
  deleteSavedItem(
    accountId: string,
    workspaceId: string,
    savedItemId: string,
  ): Promise<SavedItemAnswer>;
  /** Shows the item's channel and its thread beside the list. */
  openSavedItem(accountId: string, workspaceId: string, target: SavedItemTarget): Promise<void>;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onSavedItemsChanged(listener: (view: SavedItemsViewEncoded) => void): () => void;
}
