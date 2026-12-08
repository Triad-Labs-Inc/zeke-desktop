import { type Ref, useImperativeHandle, useState } from "react";
import type { ChannelEntry, ChannelsController } from "../lib/useChannels.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog.tsx";

/** Opens the confirmation of `action` for `channel`, as the page's rules offered it. */
export interface ArchiveChannelOpener {
  openFor: (channel: ChannelEntry, action: "archive" | "unarchive") => void;
}

/**
 * The confirmation before a channel is archived, or brought back: opened
 * through `ref` (`openFor(channel, action)`) from the channel details
 * drawer's Settings tab or the archived channel's bar, with the action
 * `archiveActionOf` offered (the server decides). It asks about the
 * channel, its workspace and its account as they were when opened, so
 * nothing that changes meanwhile (another workspace picked, the channel
 * archived elsewhere) changes what Confirm sends. Closing puts focus on
 * `finalFocus`.
 */
export function ArchiveChannelDialog({
  ref,
  entry,
  channels,
  finalFocus,
}: {
  ref: Ref<ArchiveChannelOpener>;
  entry: AccountWorkspace;
  channels: ChannelsController;
  finalFocus: () => HTMLElement | null;
}) {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<{
    accountId: string;
    workspaceId: string;
    channelId: string;
    name: string;
    action: "archive" | "unarchive";
  } | null>(null);

  useImperativeHandle(ref, () => ({
    openFor: (chosen, action) => {
      setTarget({
        accountId: entry.accountId,
        workspaceId: entry.workspace.id,
        channelId: chosen.id,
        name: chosen.name,
        action,
      });
      setOpen(true);
    },
  }));

  const archive = (target?.action ?? "archive") === "archive";
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogContent finalFocus={finalFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle className="wrap-anywhere">
            {archive ? "Archive" : "Unarchive"} #{target?.name}?
          </AlertDialogTitle>
          <AlertDialogDescription>
            {archive
              ? "Everyone in it can still read it, but nobody can post, react, or join it until it is unarchived."
              : "People in it can post again, and it can be found and joined as before."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            action={() =>
              target === null
                ? undefined
                : channels.act(() =>
                    window.zeke.setChannelArchived(
                      target.accountId,
                      target.workspaceId,
                      target.channelId,
                      target.action === "archive",
                    ),
                  )
            }
          >
            {archive ? "Archive channel" : "Unarchive channel"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
