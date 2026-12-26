import { unreadCountLabel, unreadCountWords } from "@zeke/shared/unreadCounts";
import { LockIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { ChannelEntry } from "../lib/useChannels.ts";
import { cn } from "../lib/utils.ts";
import { MutedMark } from "./channels.tsx";
import { SlackMark } from "./slack-mark.tsx";
import { Badge } from "./ui/badge.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/**
 * The rows of Home's sidebar: bright means new. A row that is read is grey,
 * one that is unread bright and semibold, and the row on screen or under
 * the pointer bright. A channel elsewhere (a heading, Browse channels) is
 * drawn by `ChannelLabel`.
 */

/** The shape of a sidebar's row, 28 high, and the focus outline inside it. */
export const sidebarRowClass = cn(
  "flex h-7 w-full items-center gap-2 rounded-sm px-2 text-left",
  "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
);

/** Shows only with the pointer on the row or the keyboard's focus in it; its room is always kept. */
const onRowClass = "opacity-0 group-hover/row:opacity-100 group-has-focus-visible/row:opacity-100";

/**
 * One row, a button in its list item. `--row-bg` is the colour the row has
 * now, for what is drawn over it: the ring of a face's dot, and `beside`, a
 * second button that lies on the row (a conversation's ×).
 */
export function HomeRow({
  isCurrent,
  isUnread = false,
  onClick,
  beside,
  children,
}: {
  isCurrent: boolean;
  isUnread?: boolean;
  onClick: () => void;
  beside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <li
      className={cn(
        "group/row relative",
        isCurrent
          ? "[--row-bg:var(--sidebar-accent)]"
          : "[--row-bg:var(--sidebar)] hover:[--row-bg:var(--accent)]",
      )}
    >
      <button
        type="button"
        aria-current={isCurrent ? "page" : undefined}
        onClick={onClick}
        className={cn(
          sidebarRowClass,
          "bg-(--row-bg) text-muted-foreground group-hover/row:text-sidebar-foreground",
          isCurrent && "font-medium text-sidebar-foreground",
          isUnread && "font-semibold text-sidebar-foreground",
        )}
      >
        {children}
      </button>
      {beside}
    </li>
  );
}

/** A row's mark, as wide as a face, so every row's name starts on one line. Decoration. */
export function RowMark({ children }: { children: ReactNode }) {
  return (
    <span
      aria-hidden="true"
      className="flex size-[18px] shrink-0 items-center justify-center [&_svg]:size-3.5"
    >
      {children}
    </span>
  );
}

/** Slack's mark after a synced row's name, and always its words for screen readers. */
export function RowSlackMark() {
  return (
    <>
      <span className="sr-only">, synced with Slack</span>
      <SlackMark data-slack-mark="" className={cn("size-[11px] shrink-0", onRowClass)} />
    </>
  );
}

/**
 * A channel in Home's sidebar: its mark and name (cut short when long, the
 * whole of it its `title`), "EXT" when it is shared with another company,
 * Slack's mark, and at the right the bell-off mark of a muted one and the
 * clay count of unread mentions. Screen readers hear each in words.
 *
 * A `muted` channel (the person's own setting is "Nothing (mute)") is never
 * bright for being unread. Its mention count still shows, and only a
 * mention makes its name say ", unread": its plain unread messages show
 * nowhere.
 */
export function ChannelRow({
  channel,
  isCurrent,
  isUnread: hasUnreadMessages,
  mentionCount,
  isMuted,
  onClick,
}: {
  channel: Pick<ChannelEntry, "name" | "visibility" | "slack">;
  isCurrent: boolean;
  isUnread: boolean;
  /** Unread mentions of the person, `@channel` and `@here` included. */
  mentionCount: number;
  isMuted: boolean;
  onClick: () => void;
}) {
  const isUnread = mentionCount > 0 || (hasUnreadMessages && !isMuted);
  const isPrivate = channel.visibility === "private";
  return (
    <HomeRow isCurrent={isCurrent} isUnread={isUnread && !isMuted} onClick={onClick}>
      <RowMark>{isPrivate ? <LockIcon strokeWidth={1.75} /> : "#"}</RowMark>
      <span title={channel.name} className="min-w-0 truncate">
        {channel.name}
      </span>
      {channel.slack?.shared === true ? (
        <>
          <Tooltip>
            <TooltipTrigger
              render={({ type: _type, ...triggerProps }) => (
                <Badge
                  {...triggerProps}
                  variant="external-quiet"
                  aria-hidden="true"
                  data-ext-chip=""
                >
                  EXT
                </Badge>
              )}
            />
            <TooltipContent side="top">External channel</TooltipContent>
          </Tooltip>
          <span className="sr-only">, shared with another company</span>
        </>
      ) : null}
      {isPrivate ? <span className="sr-only">, private</span> : null}
      {channel.slack?.channelName === undefined ? null : <RowSlackMark />}
      {isUnread ? <span className="sr-only">, unread</span> : null}
      {isMuted ? <span className="sr-only">, muted</span> : null}
      {isMuted || mentionCount > 0 ? (
        <span className="ml-auto flex shrink-0 items-center gap-1.5 pl-1">
          {isMuted ? <MutedMark /> : null}
          {mentionCount > 0 ? (
            <>
              <Badge variant="count" aria-hidden="true">
                {unreadCountLabel(mentionCount)}
              </Badge>
              <span className="sr-only">
                , {unreadCountWords(mentionCount, "mention", "mentions")}
              </span>
            </>
          ) : null}
        </span>
      ) : null}
    </HomeRow>
  );
}
