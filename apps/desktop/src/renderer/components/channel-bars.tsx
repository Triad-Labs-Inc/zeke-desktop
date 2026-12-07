import { canJoinChannel } from "@zeke/shared/workspacePermissions";
import { isArchivedChannel } from "../lib/channelDirectory.ts";
import { type ConversationEntry, otherOfOneToOne } from "../lib/conversations.ts";
import type { ChannelEntry, ChannelsController } from "../lib/useChannels.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { Button } from "./ui/button.tsx";

/*
 * What the channel page shows in place of its text boxes, and when its
 * channels could not load (`channel-page.tsx`).
 */

/**
 * In place of the text box, for a public channel the person reads without
 * having joined it: "You are previewing #channel", with "Join #channel"
 * when they may join, pending until the main process answers. Once they
 * join, the channel is theirs and the text box replaces this.
 */
export function ReadingBar({
  entry,
  channel,
  channels,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  channels: ChannelsController;
}) {
  const archived = isArchivedChannel(channel);
  const mayJoin = canJoinChannel({
    kind: "channel",
    role: entry.workspace.role,
    visibility: channel.visibility,
    isArchived: archived,
  });
  return (
    <div className="shrink-0 px-6 pb-7">
      {/* As tall as the empty text box (80), with the space the box keeps
          under it for its quiet line (28), so nothing moves when one replaces
          the other (`message-composer.tsx`). */}
      <div
        data-preview-bar=""
        className="flex min-h-[80px] flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border bg-sidebar py-3 pr-3.5 pl-[18px]"
      >
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <p className="text-[13.5px]/[18px] font-semibold wrap-anywhere">
            {archived
              ? `You are viewing archived #${channel.name}`
              : `You are previewing #${channel.name}`}
          </p>
          {mayJoin ? (
            <p className="text-xs/5 text-muted-foreground">
              Join this public channel to post messages, react, and get unread updates.
            </p>
          ) : archived ? (
            <p className="text-xs/5 text-muted-foreground">
              This channel is archived and read-only.
            </p>
          ) : null}
        </div>
        {mayJoin ? (
          <Button
            className="h-[34px] max-w-full px-4"
            pendingAnnouncement="Joining"
            onClick={() =>
              channels.act(() =>
                window.zeke.joinChannel(entry.accountId, entry.workspace.id, channel.id),
              )
            }
          >
            <span className="truncate">Join #{channel.name}</span>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * In place of the text box, in a one-to-one whose other person is no
 * longer in the workspace: nobody would read a new message there. Messages
 * already waiting to send still show in the list with their state.
 */
export function LeftWorkspaceBar({
  entry,
  conversation,
}: {
  entry: AccountWorkspace;
  conversation: ConversationEntry;
}) {
  const other = otherOfOneToOne(conversation, entry.accountId);
  return (
    <div className="shrink-0 px-6 pb-7">
      {/* As tall as the empty text box (80), with the space the box keeps
          under it for its quiet line (28), so nothing moves when one replaces
          the other (`message-composer.tsx`). */}
      <div className="flex min-h-[80px] items-center rounded-xl border bg-sidebar py-3 pr-3.5 pl-[18px]">
        <p className="min-w-0 flex-1 text-muted-foreground">
          <span className="wrap-anywhere">{other?.name ?? "This person"}</span> is no longer in this
          workspace.
        </p>
      </div>
    </div>
  );
}

export function CouldNotLoad({ channels }: { channels: ChannelsController }) {
  return (
    <div className="flex flex-wrap items-center justify-center gap-3">
      <p role="alert">Zeke could not load the channels in this workspace.</p>
      <Button
        variant="outline"
        pendingAnnouncement="Loading"
        onClick={() => channels.act(() => window.zeke.refreshChannels())}
      >
        Try again
      </Button>
    </div>
  );
}
