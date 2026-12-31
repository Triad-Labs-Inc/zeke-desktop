import type { LiveViewEncoded, UnreadViewEncoded } from "@zeke/shared";
import { conversationCompanyOf, conversationTitleOf } from "@zeke/shared/conversationTitles";
import { unreadCountLabel, unreadCountWords } from "@zeke/shared/unreadCounts";
import { useId, useState } from "react";
import { conversationParticipants } from "../lib/conversations.ts";
import { formatDay } from "../lib/days.ts";
import { type DirectoryRow, directoryRows, previewLineOf } from "../lib/dmsDirectory.ts";
import { shortRelativeTime } from "../lib/relativeTime.ts";
import { badgeCountOf, isUnreadRow } from "../lib/sidebarSections.ts";
import { type ChannelsController, channelsOf } from "../lib/useChannels.ts";
import { liveOf, type Presence, presenceOf } from "../lib/useLive.ts";
import { useNow } from "../lib/useNow.ts";
import { rowUnreadsIn } from "../lib/useUnread.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { MutedMark } from "./channels.tsx";
import { NewMessageButton } from "./conversations.tsx";
import { AvatarPresenceDot, InitialAvatar } from "./person-avatar.tsx";
import { Badge } from "./ui/badge.tsx";
import { SearchInput } from "./ui/search-input.tsx";
import { Switch } from "./ui/switch.tsx";

/** What the list shows: everything, or unread rows only, narrowed by what is typed. */
interface DirectoryFilter {
  readonly workspaceKey: string;
  readonly unreadsOnly: boolean;
  readonly query: string;
}

/**
 * The DMs place's list, in the sidebar's place: "Direct messages", the
 * Unreads switch and New message, "Find a DM…", then every direct message
 * the person can reach, newest first, those hidden from Home included
 * (`dmsDirectory.ts`). Picking one shows it beside the list, through the
 * window's history like any channel; a hidden one stays out of Home until
 * its next message. The switch and what is typed start over in each
 * workspace picked.
 */
export function DmsDirectory({
  entry,
  channels,
  pages,
  live,
  unread,
}: {
  entry: AccountWorkspace;
  channels: ChannelsController;
  pages: WorkspacePageController;
  live: LiveViewEncoded | undefined;
  unread: UnreadViewEncoded | undefined;
}) {
  const headingId = useId();
  const workspaceKey = `${entry.accountId} ${entry.workspace.id}`;
  const [filterState, setFilterState] = useState<DirectoryFilter>({
    workspaceKey,
    unreadsOnly: false,
    query: "",
  });
  const filter =
    filterState.workspaceKey === workspaceKey
      ? filterState
      : { workspaceKey, unreadsOnly: false, query: "" };
  const now = useNow(60_000);
  const shown = channelsOf(channels, entry);
  const shownLive = liveOf(live, entry);
  const selectedId = pages.page === "channel" ? (shown?.selectedChannelId ?? null) : null;
  const rows = directoryRows({
    listed: shown?.channels ?? [],
    hidden: shown?.hiddenConversations ?? [],
    viewerId: entry.accountId,
    selectedId,
    unreadOf: rowUnreadsIn(unread, { accountId: entry.accountId, workspaceId: entry.workspace.id }),
    unreadsOnly: filter.unreadsOnly,
    query: filter.query,
  });
  const loading =
    shown === undefined || (shown.status === "loading" && shown.channels.length === 0);
  const filtered = filter.unreadsOnly || filter.query.trim() !== "";
  const emptyLine = loading
    ? null
    : filter.query.trim() !== ""
      ? "No direct messages match."
      : filter.unreadsOnly
        ? "Nothing unread."
        : "No direct messages yet.";

  return (
    <section aria-labelledby={headingId} className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-col gap-2.5 px-4 pt-3.5 pb-2.5">
        <div className="flex items-center gap-2">
          <h2
            id={headingId}
            className="min-w-0 flex-1 truncate text-heading font-semibold text-sidebar-foreground"
          >
            Direct messages
          </h2>
          <label className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
            Unreads
            <Switch
              checked={filter.unreadsOnly}
              onCheckedChange={(checked) => setFilterState({ ...filter, unreadsOnly: checked })}
            />
          </label>
          <NewMessageButton key={workspaceKey} entry={entry} channels={channels} pages={pages} />
        </div>
        <SearchInput
          label="Find a DM…"
          value={filter.query}
          onChange={(event) => setFilterState({ ...filter, query: event.target.value })}
          className="text-detail"
        />
      </div>
      <nav
        aria-label="Direct messages"
        // `relative` contains `sr-only` spans inside scrolled rows within this scroller.
        className="relative flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pb-3 [scrollbar-gutter:stable]"
      >
        {loading ? (
          <p role="status" className="px-2.5 py-1.5 text-detail text-muted-foreground">
            Loading direct messages…
          </p>
        ) : rows.length === 0 ? (
          <p
            role={filtered ? "status" : undefined}
            className="px-2.5 py-1.5 text-detail text-muted-foreground"
          >
            {emptyLine}
          </p>
        ) : (
          <ul aria-labelledby={headingId} className="flex flex-col gap-0.5">
            {rows.map((row) => (
              <DirectoryRowButton
                key={row.conversation.id}
                row={row}
                viewerId={entry.accountId}
                current={row.conversation.id === selectedId}
                presenceOfPerson={(userId) => presenceOf(shownLive, userId)}
                now={now}
                onOpen={() => pages.openChannel(row.conversation.id)}
              />
            ))}
          </ul>
        )}
      </nav>
    </section>
  );
}

/** When the conversation's newest entry was saved, in milliseconds, or `null`. */
const lastEntryMillisOf = (row: DirectoryRow): number | null => {
  const at = row.conversation.conversation.lastEntryAt;
  if (at === null) {
    return null;
  }
  const millis = Date.parse(at);
  return Number.isNaN(millis) ? null : millis;
};

/**
 * One row: the avatar (the other person's, with their presence, or two
 * stacked for a group), the name with what qualifies it ("(you)" for the
 * notes, "· Company" for people from another company on Slack, "+N" past
 * two others in a group), when its newest entry came, and the line under
 * it (`previewLineOf`). An unread row's name is semibold, with the
 * count beside its line, or a dot by its name when there is nothing
 * to count; a muted one is grey and counts only mentions of the person.
 */
function DirectoryRowButton({
  row,
  viewerId,
  current,
  presenceOfPerson,
  now,
  onOpen,
}: {
  row: DirectoryRow;
  viewerId: string;
  current: boolean;
  presenceOfPerson: (userId: string) => Presence | undefined;
  now: number;
  onOpen: () => void;
}) {
  const { conversation, unread } = row;
  const details = conversation.conversation;
  const title = conversationTitleOf(details, viewerId);
  const company = conversationCompanyOf(details.slackPeople);
  const { others, slackPeople, otherCount, otherZeke, otherSlack } = conversationParticipants(
    conversation,
    viewerId,
  );
  const isUnread = isUnreadRow(unread);
  const bold = isUnread && !unread.muted;
  const count = badgeCountOf(conversation, unread);
  const at = lastEntryMillisOf(row);
  const preview = previewLineOf(conversation, viewerId);
  const presence = otherZeke === undefined ? undefined : presenceOfPerson(otherZeke.userId);
  const fullTitle = company === null ? title : `${title} · ${company}`;

  const isGroup = otherCount > 1;
  const named = [
    ...others.map((person) => ({ id: person.userId, name: person.name })),
    ...slackPeople.map((person) => ({ id: person.id, name: person.name })),
  ];
  const more = isGroup ? otherCount - 2 : 0;
  const shownName = details.isNotes
    ? (details.people.find((person) => person.userId === viewerId)?.name ?? title)
    : isGroup
      ? named
          .slice(0, 2)
          .map((person) => person.name)
          .join(", ")
      : (otherZeke?.name ?? otherSlack?.name ?? title);

  return (
    <li>
      <button
        type="button"
        aria-current={current ? "page" : undefined}
        onClick={onOpen}
        className={cn(
          "flex w-full items-start gap-2.5 rounded-md p-2.5 text-left text-sidebar-foreground",
          "hover:not-aria-[current=page]:bg-accent aria-[current=page]:bg-sidebar-accent",
          "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
        )}
      >
        {isGroup ? (
          <span aria-hidden="true" data-group-avatars="" className="relative size-[34px] shrink-0">
            <span className="absolute top-0 left-0">
              <InitialAvatar
                userId={named[0]?.id ?? null}
                name={named[0]?.name ?? null}
                size="directory-stack"
              />
            </span>
            <span className="absolute right-0 bottom-0 rounded-full ring-2 ring-sidebar">
              <InitialAvatar
                userId={named[1]?.id ?? null}
                name={named[1]?.name ?? null}
                size="directory-stack"
              />
            </span>
          </span>
        ) : (
          <span className="relative shrink-0">
            <InitialAvatar
              // The notes are the viewer's own, so they get the viewer's tint.
              userId={details.isNotes ? viewerId : (otherZeke?.userId ?? otherSlack?.id ?? null)}
              name={shownName}
              size="directory"
            />
            <AvatarPresenceDot presence={presence} />
          </span>
        )}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex items-center gap-1.5">
            <span
              title={fullTitle}
              className={cn(
                "flex min-w-0 flex-1 items-baseline gap-1 text-sm",
                bold ? "font-semibold" : current ? "font-medium" : "font-normal",
                unread.muted && "text-muted-foreground",
              )}
            >
              <span aria-hidden={more > 0 ? true : undefined} className="truncate">
                {shownName}
              </span>
              {more > 0 ? <span className="sr-only">{title}</span> : null}
              {details.isNotes ? (
                <span className="shrink-0 text-xs font-normal text-muted-foreground">(you)</span>
              ) : null}
              {more > 0 ? (
                <span
                  aria-hidden="true"
                  className="shrink-0 text-xs font-normal text-muted-foreground"
                >
                  +{more}
                </span>
              ) : null}
              {company === null ? null : (
                <span className="min-w-0 shrink truncate text-xs font-normal text-muted-foreground">
                  · {company}
                </span>
              )}
              {presence === undefined ? null : <span className="sr-only">, {presence}</span>}
              {unread.muted ? (
                <>
                  <span className="sr-only">, muted</span>
                  <span className="self-center">
                    <MutedMark />
                  </span>
                </>
              ) : null}
              {isUnread && count === 0 ? (
                <>
                  <span
                    aria-hidden="true"
                    data-unread-dot=""
                    className="size-1.5 shrink-0 self-center rounded-full bg-unread"
                  />
                  <span className="sr-only">, unread</span>
                </>
              ) : null}
            </span>
            {at === null ? null : (
              // The words a screen reader says run on from the name's.
              <time
                dateTime={details.lastEntryAt ?? undefined}
                title={formatDay(details.lastEntryAt ?? "")}
                className="shrink-0 text-xs font-normal text-muted-foreground"
              >
                <span className="sr-only">, </span>
                {shortRelativeTime(at, now)}
              </time>
            )}
          </span>
          {preview === null && !(isUnread && count > 0) ? null : (
            <span className="flex items-start gap-2">
              {preview === null ? (
                <span className="flex-1" />
              ) : (
                <>
                  <span className="sr-only">, </span>
                  <span
                    data-preview=""
                    className={cn(
                      "line-clamp-2 min-w-0 flex-1 text-detail break-words",
                      preview.quiet || !bold ? "text-muted-foreground" : "text-sidebar-foreground",
                    )}
                  >
                    {preview.prefix === null ? null : (
                      <span className={cn(!preview.quiet && "text-muted-foreground")}>
                        {preview.prefix}
                      </span>
                    )}
                    {preview.text}
                  </span>
                </>
              )}
              {isUnread && count > 0 ? (
                <>
                  <Badge variant={unread.muted ? "count" : "count-quiet"} aria-hidden="true">
                    {unreadCountLabel(count)}
                  </Badge>
                  <span className="sr-only">
                    ,{" "}
                    {unread.muted
                      ? unreadCountWords(count, "mention", "mentions")
                      : unreadCountWords(count, "unread message", "unread messages")}
                  </span>
                </>
              ) : null}
            </span>
          )}
        </span>
      </button>
    </li>
  );
}
