import type { FollowedThreadsViewEncoded } from "@zeke/shared";
import { type MainProcessView, useMainProcessView } from "./useMainProcessView.ts";
import type { AccountWorkspace } from "./workspaces.ts";

/** The followed threads of one workspace, as the main process keeps them. */
export type WorkspaceThreads = NonNullable<FollowedThreadsViewEncoded["workspace"]>;
export type FollowedThread = WorkspaceThreads["items"][number];

const getFollowedThreads = () => window.zeke.getFollowedThreads();
const onFollowedThreadsChanged = (listener: (view: FollowedThreadsViewEncoded) => void) =>
  window.zeke.onFollowedThreadsChanged(listener);

/**
 * The threads the person follows, as the main process keeps them (see
 * `useMainProcessView`). The main process loads them for the active
 * workspace by itself, so Home's `Threads •` dot shows while the person
 * is in Chats, and follows the live connection; the window shows them,
 * filters them and asks for more, through `act`.
 */
export function useFollowedThreads(): MainProcessView<FollowedThreadsViewEncoded> {
  return useMainProcessView("followed threads", getFollowedThreads, onFollowedThreadsChanged);
}

/**
 * The view's threads only when they are about `entry`, the workspace on
 * screen: a view the main process has not replaced yet never shows
 * another workspace's threads.
 */
export function followedThreadsOf(
  view: FollowedThreadsViewEncoded | undefined,
  entry: AccountWorkspace | undefined,
): WorkspaceThreads | undefined {
  const shown = view?.workspace ?? undefined;
  return shown !== undefined &&
    entry !== undefined &&
    shown.accountId === entry.accountId &&
    shown.workspaceId === entry.workspace.id
    ? shown
    : undefined;
}
