import type { ChannelNotify, ShownPage, UnreadViewEncoded } from "@zeke/shared";
import { defaultChannelNotify, isMutedSetting } from "@zeke/shared/notifySettings";
import { useEffect } from "react";
import type { RowUnread } from "./sidebarSections.ts";
import { useMainProcessView } from "./useMainProcessView.ts";

/**
 * The unread marks, as the main process pushes them: which channels of
 * each workspace in the rail are unread, how many, and the "NEW" line of
 * the channel on screen. The window only shows them: the main process
 * marks the channel on screen read by itself while the window has focus.
 */

/** The view with the `notice` `useMainProcessView` expects; the unread view has none. */
type UnreadViewWithNotice = UnreadViewEncoded & { readonly notice: null };

const withNoNotice = (view: UnreadViewEncoded): UnreadViewWithNotice => ({ ...view, notice: null });

const getUnread = () => window.zeke.getUnread().then(withNoNotice);
const onUnreadChanged = (listener: (view: UnreadViewWithNotice) => void) =>
  window.zeke.onUnreadChanged((view) => listener(withNoNotice(view)));

/** The latest unread view; `undefined` until the main process first answers. */
export function useUnread(): UnreadViewEncoded | undefined {
  return useMainProcessView("unread marks", getUnread, onUnreadChanged).view;
}

/** One workspace through one account, as the unread view names it. */
interface WorkspaceOf {
  readonly accountId: string;
  readonly workspaceId: string;
}

/** The workspace's part of the view; `undefined` while its read state is not known. */
export const unreadWorkspaceIn = (
  view: UnreadViewEncoded | undefined,
  { accountId, workspaceId }: WorkspaceOf,
) =>
  view?.workspaces.find(
    (workspace) => workspace.accountId === accountId && workspace.workspaceId === workspaceId,
  );

/** How many messages of `channelId` are unread; 0 when it is read or not known. */
export function unreadCountIn(
  view: UnreadViewEncoded | undefined,
  workspace: WorkspaceOf,
  channelId: string,
): number {
  return (
    unreadWorkspaceIn(view, workspace)?.channels.find((channel) => channel.channelId === channelId)
      ?.unreadCount ?? 0
  );
}

/** How many mentions of the person in `channelId` are unread; 0 when none or not known. */
export function mentionCountIn(
  view: UnreadViewEncoded | undefined,
  workspace: WorkspaceOf,
  channelId: string,
): number {
  return (
    unreadWorkspaceIn(view, workspace)?.channels.find((channel) => channel.channelId === channelId)
      ?.mentionCount ?? 0
  );
}

/**
 * The person's own notification setting for `channelId`: `usual` (the
 * account's) unless the view lists another.
 */
export function notifySettingIn(
  view: UnreadViewEncoded | undefined,
  workspace: WorkspaceOf,
  channelId: string,
): ChannelNotify {
  return (
    unreadWorkspaceIn(view, workspace)?.notifySettings.find(
      (entry) => entry.channelId === channelId,
    )?.setting ?? defaultChannelNotify
  );
}

/** Whether `channelId` is muted: its own setting is "Nothing (mute)". */
export function isMutedIn(
  view: UnreadViewEncoded | undefined,
  workspace: WorkspaceOf,
  channelId: string,
): boolean {
  return isMutedSetting(notifySettingIn(view, workspace, channelId));
}

/**
 * Every row's unread state in one workspace, read once (two passes over
 * the view, not one search per row): for the sidebar, which groups and
 * counts many rows at a time. A channel the view lists nothing for is read
 * and follows the account's setting.
 */
export function rowUnreadsIn(
  view: UnreadViewEncoded | undefined,
  workspace: WorkspaceOf,
): (channelId: string) => RowUnread {
  const shown = unreadWorkspaceIn(view, workspace);
  const counts = new Map(shown?.channels.map((channel) => [channel.channelId, channel]));
  const muted = new Set(
    shown?.notifySettings
      .filter((entry) => isMutedSetting(entry.setting))
      .map((entry) => entry.channelId),
  );
  return (channelId) => {
    const channel = counts.get(channelId);
    return {
      unreadCount: channel?.unreadCount ?? 0,
      mentionCount: channel?.mentionCount ?? 0,
      muted: muted.has(channelId),
    };
  };
}

/**
 * Whether anything in the workspace is unread: the rail's dot. A muted
 * channel or conversation counts only for a mention of the person, as its
 * row's badge and the Dock's do, so a number on the Dock always points at
 * a dot; its plain unread messages show nowhere.
 */
export function hasUnreadIn(view: UnreadViewEncoded | undefined, workspace: WorkspaceOf): boolean {
  const shown = unreadWorkspaceIn(view, workspace);
  return (
    shown?.channels.some(
      (channel) => channel.mentionCount > 0 || !isMutedIn(view, workspace, channel.channelId),
    ) ?? false
  );
}

/**
 * Sets the person's own notification setting for a channel or
 * conversation. The main process shows it at once in the unread view it
 * pushes, and puts it back, with the channels notice, if the server
 * refuses; so nothing waits on the answer here.
 */
export function setChannelNotify(
  workspace: WorkspaceOf,
  channelId: string,
  setting: ChannelNotify,
) {
  window.zeke
    .setChannelNotify(workspace.accountId, workspace.workspaceId, channelId, setting)
    .catch((error: unknown) => console.error("Could not set the channel's notifications", error));
}

/**
 * The read position the "NEW" line follows in `channelId`, or `null` for
 * no line: only when the view's line is about this very channel.
 */
export function newLineIn(
  view: UnreadViewEncoded | undefined,
  workspace: WorkspaceOf,
  channelId: string,
): number | null {
  const line = view?.newLine;
  return line !== null &&
    line !== undefined &&
    line.accountId === workspace.accountId &&
    line.workspaceId === workspace.workspaceId &&
    line.channelId === channelId
    ? line.afterSequence
    : null;
}

/**
 * Tells the main process what the window shows (`ShownPage`): the
 * selected channel's page, only its open thread (the Threads view, whose
 * replies are marked seen, never the channel's own messages), or another
 * page such as Browse channels. A channel is marked read only while its page is
 * what the window shows. Told again on every change, and `other` when the
 * component goes.
 */
export function useReportShownPage(page: ShownPage) {
  useEffect(() => {
    const report = (shown: ShownPage) =>
      window.zeke
        .reportShownPage(shown)
        .catch((error: unknown) => console.error("Could not report the page shown", error));
    void report(page);
    return () => {
      void report("other");
    };
  }, [page]);
}
