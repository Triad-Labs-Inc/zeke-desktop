import { canCreateChannels } from "@zeke/shared/workspacePermissions";
import { type ReactNode, useRef } from "react";
import { CreateChannelContext } from "../lib/createChannel.ts";
import type { ChannelsController } from "../lib/useChannels.ts";
import { canCreateSharedChannelIn, type SlackController, slackOf } from "../lib/useSlack.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import type { DialogOpener } from "./channels.tsx";
import { CreateChannelDialog } from "./create-channel-dialog.tsx";

/**
 * The window's one Create channel dialog, for the workspace on screen, and
 * the way to open it from anywhere below (`CreateChannelContext`): the
 * sidebar's and the rail's menus, Browse channels, and #general's
 * first-run card. Only for those who may create channels; for anyone else
 * the context is `null`. Closing it gives the focus back to what opened
 * it, else to `fallbackFocus`.
 */
export function CreateChannelProvider({
  entry,
  channels,
  pages,
  slack,
  fallbackFocus,
  children,
}: {
  entry: AccountWorkspace | undefined;
  channels: ChannelsController;
  pages: WorkspacePageController;
  slack: SlackController;
  fallbackFocus: () => HTMLElement | null;
  children: ReactNode;
}) {
  const dialog = useRef<DialogOpener>(null);
  const openedFrom = useRef<HTMLElement | null>(null);
  const allowed = entry !== undefined && canCreateChannels(entry.workspace.role);
  const slackWorkspace =
    entry === undefined
      ? undefined
      : slackOf(slack.view, entry.accountId, entry.workspace.id)?.connection?.workspace;
  const open = allowed
    ? (from?: HTMLElement | null) => {
        openedFrom.current =
          from ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
        dialog.current?.open();
      }
    : null;
  return (
    <CreateChannelContext value={open}>
      {children}
      {allowed ? (
        <CreateChannelDialog
          // Afresh for each workspace.
          key={`${entry.accountId} ${entry.workspace.id}`}
          ref={dialog}
          entry={entry}
          channels={channels}
          pages={pages}
          slackConnected={slackWorkspace?.status === "connected"}
          canCreateSharedChannel={canCreateSharedChannelIn(entry.workspace.role, slackWorkspace)}
          finalFocus={() =>
            openedFrom.current?.isConnected === true ? openedFrom.current : fallbackFocus()
          }
        />
      ) : null}
    </CreateChannelContext>
  );
}
