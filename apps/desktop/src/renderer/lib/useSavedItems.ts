import type { SavedItemsViewEncoded } from "@zeke/shared";
import { type MainProcessView, useMainProcessView } from "./useMainProcessView.ts";
import type { AccountWorkspace } from "./workspaces.ts";

/** The saved messages ("Later") of one workspace, as the main process keeps them. */
export type WorkspaceSavedItems = NonNullable<SavedItemsViewEncoded["workspace"]>;
export type SavedItemEntry = WorkspaceSavedItems["items"][number];

export type SavedItemsController = MainProcessView<SavedItemsViewEncoded>;

const getSavedItems = () => window.zeke.savedItems();
const onSavedItemsChanged = (listener: (view: SavedItemsViewEncoded) => void) =>
  window.zeke.onSavedItemsChanged(listener);

/**
 * The saved messages, as the main process keeps them (see
 * `useMainProcessView`). The main process loads them for the active
 * workspace by itself, so the rail's Later badge shows from any place, and
 * follows the live connection; the window shows them and changes them.
 */
export function useSavedItems(): SavedItemsController {
  return useMainProcessView("saved messages", getSavedItems, onSavedItemsChanged);
}

/**
 * The view's saved items only when they are about `entry`, the workspace
 * on screen: a view the main process has not replaced yet never shows
 * another workspace's items.
 */
export function savedItemsOf(
  view: SavedItemsViewEncoded | undefined,
  entry: AccountWorkspace | undefined,
): WorkspaceSavedItems | undefined {
  const shown = view?.workspace ?? undefined;
  return shown !== undefined &&
    entry !== undefined &&
    shown.accountId === entry.accountId &&
    shown.workspaceId === entry.workspace.id
    ? shown
    : undefined;
}

/** Where a saved item opens: its thread (its own for a message of the main list). */
export const savedItemTargetOf = (item: SavedItemEntry) => ({
  channelId: item.channelId,
  parentMessageId: item.parentMessageId ?? item.messageId,
  messageId: item.parentMessageId === null ? null : item.messageId,
});
