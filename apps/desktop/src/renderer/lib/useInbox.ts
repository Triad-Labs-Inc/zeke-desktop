import type { InboxViewEncoded } from "@zeke/shared";
import { type MainProcessView, useMainProcessView } from "./useMainProcessView.ts";
import type { AccountWorkspace } from "./workspaces.ts";

/** The Inbox of one workspace, as the main process keeps it. */
export type WorkspaceInbox = NonNullable<InboxViewEncoded["workspace"]>;
export type InboxEntry = WorkspaceInbox["items"][number];

export type InboxController = MainProcessView<InboxViewEncoded>;

const getInbox = () => window.zeke.inbox();
const onInboxChanged = (listener: (view: InboxViewEncoded) => void) =>
  window.zeke.onInboxChanged(listener);

/**
 * The Inbox, as the main process keeps it (see `useMainProcessView`). The
 * main process loads it for the active workspace by itself, so the rail's
 * badge shows from any place, and follows the live connection; the window
 * shows it, filters it, marks items read and asks for more, through `act`.
 */
export function useInbox(): InboxController {
  return useMainProcessView("inbox", getInbox, onInboxChanged);
}

/**
 * The view's Inbox only when it is about `entry`, the workspace on
 * screen: a view the main process has not replaced yet never shows
 * another workspace's items.
 */
export function inboxOf(
  view: InboxViewEncoded | undefined,
  entry: AccountWorkspace | undefined,
): WorkspaceInbox | undefined {
  const shown = view?.workspace ?? undefined;
  return shown !== undefined &&
    entry !== undefined &&
    shown.accountId === entry.accountId &&
    shown.workspaceId === entry.workspace.id
    ? shown
    : undefined;
}
