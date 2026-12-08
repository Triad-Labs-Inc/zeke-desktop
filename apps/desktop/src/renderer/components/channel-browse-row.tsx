import { canJoinChannel, canLeaveChannel } from "@zeke/shared/workspacePermissions";
import { CheckIcon } from "lucide-react";
import { isArchivedChannel } from "../lib/channelDirectory.ts";
import { type ChannelEntry, peopleCount } from "../lib/useChannels.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { ChannelLabel } from "./channels.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { offTakesPointerClass } from "./ui/off-control.ts";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/** What a row of the directory does; the page carries each out. */
export interface ChannelRowActions {
  /** Shows a channel the person is in. */
  readonly onOpen: (channel: ChannelEntry) => Promise<void>;
  /** Shows a public channel without joining it (read only). */
  readonly onPreview: (channel: ChannelEntry) => Promise<void>;
  readonly onJoin: (channel: ChannelEntry) => Promise<boolean>;
  /** Asks to leave a channel the person is in (a confirmation follows). */
  readonly onLeave: (channel: ChannelEntry) => void;
}

/**
 * One channel of Browse channels: its mark (`#`, a lock, `EXT` for a
 * Slack Connect channel, Slack's mark when synced), its name, how many
 * people are in it and its description, then what the person can do:
 *
 * - in it and active: the name opens it, and Joined leaves it (after a
 *   confirmation) where they may; in "general", which nobody leaves,
 *   Joined is off and its tooltip says why;
 * - not in it and active: the name and Preview show it read only, without
 *   joining; Join joins it there and then;
 * - archived: an Archived pill, and Open (in it) or Preview (not in it);
 *   nobody joins an archived channel.
 */
export function ChannelBrowseRow({
  entry,
  channel,
  actions,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  actions: ChannelRowActions;
}) {
  const archived = isArchivedChannel(channel);
  const label = `#${channel.name}`;
  const show = () => (channel.isInChannel ? actions.onOpen(channel) : actions.onPreview(channel));
  const action = archived
    ? channel.isInChannel
      ? "archived-open"
      : "archived-preview"
    : channel.isInChannel
      ? canLeaveChannel({ kind: "channel", isGeneral: channel.isGeneral })
        ? "leave"
        : "joined-locked"
      : canJoinChannel({
            kind: "channel",
            role: entry.workspace.role,
            visibility: channel.visibility,
            isArchived: false,
          })
        ? "preview-join"
        : "preview";

  return (
    <li
      data-channel-row=""
      className="group/row flex items-center gap-3 border-b border-border px-1 py-2.5 last:border-b-0"
    >
      <button
        type="button"
        onClick={() => void show()}
        // Named by the channel itself; the buttons beside it say what they do.
        className={cn(
          "flex min-w-0 flex-1 flex-col items-start gap-0.5 rounded-sm px-1.5 py-1 text-left",
          "hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
        )}
      >
        <span className="flex w-full min-w-0 items-center gap-2 text-[14px]/5 font-medium">
          <ChannelLabel channel={channel} />
          {archived ? (
            <Badge variant="tag" className="ml-1">
              Archived
            </Badge>
          ) : null}
        </span>
        <span className="flex w-full min-w-0 items-center gap-1.5 pl-5 text-xs/[18px] text-muted-foreground">
          <span className="shrink-0">{peopleCount(channel.memberCount)}</span>
          {channel.description === undefined || channel.description === null ? null : (
            <>
              <span aria-hidden="true">·</span>
              <span title={channel.description} className="min-w-0 truncate">
                {channel.description}
              </span>
            </>
          )}
        </span>
      </button>
      <div className="flex shrink-0 items-center gap-1.5">
        {action === "archived-open" || action === "archived-preview" ? (
          <Button
            variant="ghost"
            size="md"
            aria-label={`${action === "archived-open" ? "Open" : "Preview"} ${label}`}
            onClick={show}
          >
            {action === "archived-open" ? "Open" : "Preview"}
          </Button>
        ) : action === "leave" ? (
          <Button
            variant="outline"
            size="md"
            aria-label={`Joined, leave ${label}`}
            onClick={() => actions.onLeave(channel)}
            className="group/join"
          >
            {/* Joined, which turns to Leave under the pointer or keyboard focus without resizing. */}
            <span className="inline-grid place-items-center">
              <span className="col-start-1 row-start-1 flex items-center gap-1.5 group-hover/join:invisible group-focus-visible/join:invisible">
                <CheckIcon aria-hidden="true" />
                Joined
              </span>
              <span className="invisible col-start-1 row-start-1 group-hover/join:visible group-focus-visible/join:visible">
                Leave
              </span>
            </span>
          </Button>
        ) : action === "joined-locked" ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="outline"
                  size="md"
                  aria-label={`Joined ${label}`}
                  disabled
                  focusableWhenDisabled
                  className={cn(offTakesPointerClass, "data-disabled:opacity-60")}
                />
              }
            >
              <CheckIcon aria-hidden="true" />
              Joined
            </TooltipTrigger>
            <TooltipContent side="bottom">Everyone stays in {label}</TooltipContent>
          </Tooltip>
        ) : (
          <>
            <Button
              variant="ghost"
              size="md"
              aria-label={`Preview ${label}`}
              onClick={() => actions.onPreview(channel)}
            >
              Preview
            </Button>
            {action === "preview-join" ? (
              <Button
                variant="default"
                size="md"
                aria-label={`Join ${label}`}
                pendingAnnouncement="Joining"
                onClick={() => actions.onJoin(channel)}
              >
                Join
              </Button>
            ) : null}
          </>
        )}
      </div>
    </li>
  );
}
