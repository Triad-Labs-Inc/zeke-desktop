import { CompassIcon } from "lucide-react";
import { useState } from "react";
import { ordinaryChannels } from "../lib/conversations.ts";
import { type ChannelsController, channelsOf, peopleCount } from "../lib/useChannels.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { ChannelLabel, HeadingIconTrigger } from "./channels.tsx";
import { Notice } from "./notice.tsx";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog.tsx";

/**
 * "Browse channels" and its dialog: the workspace's public channels, with
 * View and Join for those the person is not in and Open for those they
 * are. Opening it loads the list again. Viewing, joining or opening a
 * channel shows it; viewing shows its messages without joining it. The
 * sidebar shows it as an icon button to those who may browse; the channel
 * page shows it as a plain button when the person is in no channel.
 */
export function BrowseChannelsButton({
  entry,
  channels,
  pages,
  look = "icon",
}: {
  entry: AccountWorkspace;
  channels: ChannelsController;
  pages: WorkspacePageController;
  look?: "icon" | "button";
}) {
  const [open, setOpen] = useState(false);
  const shown = channelsOf(channels, entry);
  const browse = shown?.browse ?? null;
  // Conversations are never public, so the server never lists one here;
  // the window keeps Browse to channels all the same.
  const publicChannels = ordinaryChannels(browse?.channels ?? []);

  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (next) {
      void channels.act(() => window.zeke.browseChannels(entry.accountId, entry.workspace.id));
    }
  };

  /** Runs `call`, then shows the channel and closes, unless it went wrong. */
  const openChannel = async (call: () => ReturnType<typeof window.zeke.joinChannel>) => {
    if (await channels.act(call)) {
      pages.show("channel");
      setOpen(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      {look === "icon" ? (
        <HeadingIconTrigger label="Browse channels">
          <CompassIcon aria-hidden="true" />
        </HeadingIconTrigger>
      ) : (
        <DialogTrigger render={<Button variant="outline" />}>Browse channels</DialogTrigger>
      )}
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Browse channels</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            The public channels of {entry.workspace.name}.
          </DialogDescription>
        </DialogHeader>
        <Notice text={channels.notice} />
        {browse === null || (browse.status === "loading" && browse.channels.length === 0) ? (
          <p role="status" className="text-muted-foreground">
            Loading the channels…
          </p>
        ) : (
          <>
            {browse.status === "unreachable" ? (
              <div className="flex flex-wrap items-center gap-3">
                <p role="alert">Zeke could not load the channels.</p>
                <Button
                  variant="outline"
                  pendingAnnouncement="Loading"
                  onClick={() =>
                    channels.act(() =>
                      window.zeke.browseChannels(entry.accountId, entry.workspace.id),
                    )
                  }
                >
                  Try again
                </Button>
              </div>
            ) : null}
            {publicChannels.length === 0 && browse.status === "loaded" ? (
              <p className="text-muted-foreground">There are no public channels yet.</p>
            ) : (
              <ul
                aria-label="Public channels"
                className="-mx-2 flex max-h-80 flex-col overflow-y-auto"
              >
                {publicChannels.map((channel) => (
                  <li key={channel.id} className="flex items-center gap-3 rounded-sm px-2 py-1.5">
                    <div className="min-w-0 flex-1">
                      <p className="flex min-w-0 items-center gap-2">
                        <ChannelLabel channel={channel} />
                      </p>
                      <p className="pl-5 text-xs/[18px] text-muted-foreground">
                        {peopleCount(channel.memberCount)}
                      </p>
                    </div>
                    {channel.isInChannel ? (
                      <Button
                        variant="ghost"
                        aria-label={`Open #${channel.name}`}
                        onClick={() =>
                          openChannel(() =>
                            window.zeke.selectChannel(
                              entry.accountId,
                              entry.workspace.id,
                              channel.id,
                            ),
                          )
                        }
                      >
                        Open
                      </Button>
                    ) : (
                      <>
                        <Button
                          variant="ghost"
                          aria-label={`View #${channel.name}`}
                          onClick={() =>
                            openChannel(() =>
                              window.zeke.viewChannel(
                                entry.accountId,
                                entry.workspace.id,
                                channel.id,
                              ),
                            )
                          }
                        >
                          View
                        </Button>
                        <Button
                          variant="outline"
                          aria-label={`Join #${channel.name}`}
                          onClick={() =>
                            openChannel(() =>
                              window.zeke.joinChannel(
                                entry.accountId,
                                entry.workspace.id,
                                channel.id,
                              ),
                            )
                          }
                        >
                          Join
                        </Button>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
