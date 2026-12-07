import type {
  InboxItemTargetEncoded,
  InboxViewEncoded,
  MarkInboxItemReadRequest,
} from "@zeke/shared";
import type { InboxFilter } from "@zeke/shared/inboxFilters";

/**
 * The IPC of the Inbox, apart from `ipc.ts` (which spreads these names
 * into `IpcChannel` and whose `ZekeApi` extends {@link InboxZekeApi}), so
 * that file stays small.
 */
export const InboxIpcChannel = {
  getInbox: "inbox:get",
  refreshInbox: "inbox:refresh",
  setInboxFilter: "inbox:set-filter",
  setInboxUnreadsOnly: "inbox:set-unreads-only",
  loadMoreInbox: "inbox:load-more",
  markInboxItemRead: "inbox:mark-item-read",
  markAllInboxRead: "inbox:mark-all-read",
  openInboxItem: "inbox:open-item",
  /** Main to window: the selected workspace's Inbox changed. */
  inboxChanged: "inbox:changed",
} as const;

/** The channels the window invokes for the Inbox, like `accountsChannels`. */
export const inboxChannels = [
  InboxIpcChannel.getInbox,
  InboxIpcChannel.refreshInbox,
  InboxIpcChannel.setInboxFilter,
  InboxIpcChannel.setInboxUnreadsOnly,
  InboxIpcChannel.loadMoreInbox,
  InboxIpcChannel.markInboxItemRead,
  InboxIpcChannel.markAllInboxRead,
  InboxIpcChannel.openInboxItem,
] as const;

export type InboxChannel = (typeof inboxChannels)[number];

/** One item to mark read, as it crosses IPC (`MarkInboxItemReadRequest`). */
export type InboxItemReadRequest = typeof MarkInboxItemReadRequest.Encoded;

/** What the main process opens for an item, as it crosses IPC (`InboxItemTarget`). */
export type InboxItemTarget = InboxItemTargetEncoded;

/**
 * What `window.zeke` offers for the Inbox. Each call names the workspace
 * it acts on, and does nothing for one no longer on screen. The list
 * calls answer the whole `InboxView`; problems arrive as its `error`, or,
 * for opening an item, as the messages view's notice.
 */
export interface InboxZekeApi {
  /** The selected workspace's Inbox, newest activity first. */
  inbox(): Promise<InboxViewEncoded>;
  /** Reads the Inbox again now (Try again). */
  refreshInbox(accountId: string, workspaceId: string): Promise<InboxViewEncoded>;
  /** A filter pill: All, Mentions, Threads or Reactions. */
  setInboxFilter(
    accountId: string,
    workspaceId: string,
    filter: InboxFilter,
  ): Promise<InboxViewEncoded>;
  /** The Unreads switch: only unread items, or all. */
  setInboxUnreadsOnly(
    accountId: string,
    workspaceId: string,
    unreadsOnly: boolean,
  ): Promise<InboxViewEncoded>;
  /** "Show older activity". */
  loadMoreInbox(accountId: string, workspaceId: string): Promise<InboxViewEncoded>;
  /** Marks one item read; it shows read at once, and unread again if the server refuses. */
  markInboxItemRead(
    accountId: string,
    workspaceId: string,
    request: InboxItemReadRequest,
  ): Promise<InboxViewEncoded>;
  /** "Mark all read". */
  markAllInboxRead(accountId: string, workspaceId: string): Promise<InboxViewEncoded>;
  /**
   * Shows the item's channel and, there, its thread (a reply or a
   * thread) or its main list, for the Inbox's pane.
   */
  openInboxItem(accountId: string, workspaceId: string, target: InboxItemTarget): Promise<void>;
  /** Calls `listener` with every new view; returns a function that stops it. */
  onInboxChanged(listener: (view: InboxViewEncoded) => void): () => void;
}
