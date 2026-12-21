import { savedItemStatusLabels, savedItemStatuses } from "@zeke/shared/savedItemRules";
import { AlarmClockIcon, BellIcon, CheckIcon, PaperclipIcon, RotateCcwIcon } from "lucide-react";
import { type ReactNode, useId } from "react";
import type { SavedItemUpdate } from "../../savedItemsIpc.ts";
import { threadPlaceOf } from "../lib/followedThreads.ts";
import { plainExcerpt } from "../lib/mentions.ts";
import { deletedAccountName, shortWhen } from "../lib/messageGroups.ts";
import { reminderLabel } from "../lib/reminders.ts";
import { useNow } from "../lib/useNow.ts";
import {
  type SavedItemEntry,
  type SavedItemsController,
  savedItemsOf,
  savedItemTargetOf,
} from "../lib/useSavedItems.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { PlaceLabel } from "./paged-directory.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { RemindButton } from "./remind-me.tsx";
import { Button } from "./ui/button.tsx";
import { SegmentedControl, SegmentedControlItem } from "./ui/segmented-control.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/** What each tab says when it holds nothing. */
const emptyWords = {
  in_progress: "Nothing saved for later",
  archived: "No archived items",
  completed: "No completed items",
} as const;

/**
 * A saved item's reminder as a pill: soft red "Overdue · 14:00" once due,
 * else a clay tint "Today, 16:00".
 */
export function ReminderPill({
  item,
  now,
}: {
  item: Pick<SavedItemEntry, "remindAt" | "isDue">;
  now: Date;
}) {
  if (item.remindAt === null) {
    return null;
  }
  return (
    <span
      data-reminder-pill={item.isDue ? "due" : "upcoming"}
      className={cn(
        "flex h-5 shrink-0 items-center gap-1 rounded-full px-1.5 text-[11px]/4 font-medium [&_svg]:size-3",
        item.isDue ? "bg-destructive/10 text-destructive" : "bg-clay/12 text-foreground",
      )}
    >
      <AlarmClockIcon aria-hidden="true" />
      {reminderLabel(item.remindAt, item.isDue, now)}
    </span>
  );
}

/** One saved item as a card: where, its reminder, who and what, and Complete and Remind. */
function LaterCard({
  item,
  viewerId,
  current,
  now,
  onOpen,
  onUpdate,
}: {
  item: SavedItemEntry;
  viewerId: string;
  current: boolean;
  now: Date;
  onOpen: () => void;
  onUpdate: (update: SavedItemUpdate) => Promise<unknown>;
}) {
  const name =
    item.author?.name ??
    (item.slackAuthor === null ? deletedAccountName : (item.slackAuthor.name ?? "Someone"));
  const words =
    item.docShared === null ? plainExcerpt(item.text, []) : `Shared ${item.docShared.title}`;
  const done = item.status === "completed";
  return (
    <li className="group relative">
      <button
        type="button"
        data-saved-item={item.id}
        aria-current={current ? "page" : undefined}
        onClick={onOpen}
        className={cn(
          "flex w-full flex-col gap-1 rounded-[9px] border border-transparent p-2.5 pr-16 text-left text-sidebar-foreground",
          "hover:not-aria-[current=page]:bg-accent aria-[current=page]:border-border aria-[current=page]:bg-sidebar-accent",
          "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
        )}
      >
        <span className="flex min-w-0 items-center gap-1.5 text-[11.5px]/4 text-muted-foreground">
          <PlaceLabel place={threadPlaceOf(item, viewerId)} />
          <span className="shrink-0">· {shortWhen(item.messageCreatedAt, now)}</span>
        </span>
        {item.remindAt === null ? null : (
          <span className="flex">
            <ReminderPill item={item} now={now} />
          </span>
        )}
        <span className="flex min-w-0 items-start gap-2">
          <InitialAvatar userId={item.author?.userId ?? null} name={name} size="2xs" />
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-[13px]/[18px] font-semibold">{name}</span>
            {words === "" ? null : (
              <span className="line-clamp-2 text-[13px]/[18px] text-sidebar-foreground/90">
                {words}
              </span>
            )}
          </span>
        </span>
        {item.fileCount > 0 || item.replyCount > 0 ? (
          <span className="flex items-center gap-2 text-[11.5px]/4 text-muted-foreground">
            {item.fileCount > 0 ? (
              <span className="flex items-center gap-1">
                <PaperclipIcon aria-hidden="true" className="size-3" />
                {item.fileCount === 1 ? "1 file" : `${item.fileCount} files`}
              </span>
            ) : null}
            {item.replyCount > 0 ? (
              <span>{item.replyCount === 1 ? "1 reply" : `${item.replyCount} replies`}</span>
            ) : null}
          </span>
        ) : null}
      </button>
      <div className="absolute top-2 right-2 flex gap-0.5 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={done ? `Reopen ${name}'s message` : `Complete ${name}'s message`}
                className="text-muted-foreground"
                onClick={() => onUpdate({ status: done ? "in_progress" : "completed" })}
              />
            }
          >
            {done ? <RotateCcwIcon aria-hidden="true" /> : <CheckIcon aria-hidden="true" />}
          </TooltipTrigger>
          <TooltipContent side="bottom">{done ? "Reopen" : "Complete"}</TooltipContent>
        </Tooltip>
        <RemindButton
          size="icon-sm"
          label={`Remind me about ${name}'s message`}
          className="text-muted-foreground"
          onRemind={(remindAt) => void onUpdate({ remindAt, status: "in_progress" })}
          onRemove={item.remindAt === null ? undefined : () => void onUpdate({ remindAt: null })}
        >
          <BellIcon aria-hidden="true" />
        </RemindButton>
      </div>
    </li>
  );
}

/** A group's heading and its cards, or nothing when it holds none. */
function LaterGroup({ title, children }: { title: string; children: ReactNode[] }) {
  const headingId = useId();
  if (children.length === 0) {
    return null;
  }
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-1">
      <h3
        id={headingId}
        className="px-2.5 pt-2 text-[11px]/[14px] font-medium tracking-[0.06em] text-muted-foreground uppercase"
      >
        {title}
      </h3>
      <ul className="flex flex-col gap-1">{children}</ul>
    </section>
  );
}

/**
 * Later, in the sidebar's place at the sidebar's width: "Later" with the
 * Reminders switch, the tabs (In progress with its count, Archived,
 * Completed), then the cards. In progress groups them: "Due & upcoming"
 * (those with a reminder, due first) and "Saved". Picking one opens it
 * beside the list (`LaterPane`). The main process keeps the list
 * (`SavedItems`), the tab and the switch included.
 */
export function LaterDirectory({
  entry,
  pages,
  savedItems,
}: {
  entry: AccountWorkspace;
  pages: WorkspacePageController;
  savedItems: SavedItemsController;
}) {
  const headingId = useId();
  const nowMs = useNow(30_000);
  const now = new Date(nowMs);
  const shown = savedItemsOf(savedItems.view, entry);
  const { act } = savedItems;
  const accountId = entry.accountId;
  const workspaceId = entry.workspace.id;
  const status = shown?.status ?? "in_progress";
  const remindersOnly = shown?.remindersOnly ?? false;
  const items = shown?.items ?? [];
  const picked = pages.laterPick?.savedItemId ?? null;
  const update = (savedItemId: string, change: SavedItemUpdate) =>
    savedItems.updateItem(accountId, workspaceId, savedItemId, change);
  const actionError = savedItems.actionErrorFor(accountId, workspaceId);
  const card = (item: SavedItemEntry) => (
    <LaterCard
      key={item.id}
      item={item}
      viewerId={accountId}
      current={item.id === picked}
      now={now}
      onOpen={() => pages.openLaterItem(item.id, savedItemTargetOf(item))}
      onUpdate={(change) => update(item.id, change)}
    />
  );
  const loading = shown === undefined || (shown.loadStatus !== "loaded" && items.length === 0);
  return (
    <section aria-labelledby={headingId} className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-col gap-2.5 px-4 pt-2.5 pb-2">
        <div className="flex items-center gap-2">
          <h2
            id={headingId}
            className="min-w-0 flex-1 truncate font-display text-[15px]/5 font-bold tracking-[-0.01em] text-sidebar-foreground"
          >
            Later
          </h2>
          <Button
            variant="ghost"
            size="md"
            aria-pressed={remindersOnly}
            onClick={() =>
              act(() =>
                window.zeke.setSavedItemsRemindersOnly(accountId, workspaceId, !remindersOnly),
              )
            }
            className={cn(
              "h-7 gap-1 px-2 text-[11.5px]/4 text-muted-foreground",
              remindersOnly && "bg-sidebar-accent font-medium text-foreground",
            )}
          >
            <AlarmClockIcon aria-hidden="true" />
            Reminders
          </Button>
        </div>
        <SegmentedControl
          aria-label="Show in Later"
          className="flex min-w-0"
          value={status}
          onValueChange={(next) => {
            if (next === "in_progress" || next === "archived" || next === "completed") {
              void act(() => window.zeke.setSavedItemsStatus(accountId, workspaceId, next));
            }
          }}
        >
          {savedItemStatuses.map((value) => (
            <SegmentedControlItem
              key={value}
              value={value}
              className="min-w-0 flex-auto truncate px-1 text-[11.5px]"
            >
              {savedItemStatusLabels[value]}
              {value === "in_progress" && (shown?.counts.inProgress ?? 0) > 0 ? (
                <span className="ml-1 text-muted-foreground tabular-nums">
                  {shown?.counts.inProgress}
                </span>
              ) : null}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
      </div>
      <nav
        aria-label="Later"
        className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pb-3 [scrollbar-gutter:stable]"
      >
        {actionError !== null ? (
          <p role="alert" className="mb-2 px-2.5 text-[13px]/4 text-muted-foreground">
            {actionError}
          </p>
        ) : null}
        {shown?.loadStatus === "error" && items.length === 0 ? (
          <div className="flex flex-wrap items-center gap-x-2 px-2.5 py-1.5 text-[13px]/4">
            <p className="text-muted-foreground">{shown.error}</p>
            <Button
              variant="link"
              className="h-auto p-0"
              pendingAnnouncement="Loading"
              onClick={() => act(() => window.zeke.refreshSavedItems(accountId, workspaceId))}
            >
              Try again
            </Button>
          </div>
        ) : loading ? (
          <p role="status" className="px-2.5 py-1.5 text-[13px]/4 text-muted-foreground">
            Loading your saved messages…
          </p>
        ) : items.length === 0 ? (
          <div data-later-empty="" className="flex flex-col gap-1 px-2.5 py-6 text-center">
            <p className="text-[13px]/5 font-medium text-sidebar-foreground">
              {remindersOnly && status === "in_progress" ? "No reminders set" : emptyWords[status]}
            </p>
            {status === "in_progress" ? (
              <p className="text-[12px]/4 text-muted-foreground">
                Save a message from its bar to come back to it here.
              </p>
            ) : null}
          </div>
        ) : status === "in_progress" ? (
          <>
            <LaterGroup title="Due & upcoming">
              {items.filter((item) => item.remindAt !== null).map(card)}
            </LaterGroup>
            <LaterGroup title="Saved">
              {items.filter((item) => item.remindAt === null).map(card)}
            </LaterGroup>
          </>
        ) : (
          <ul className="flex flex-col gap-1">{items.map(card)}</ul>
        )}
        {shown !== undefined && shown.error !== null && items.length > 0 ? (
          <p role="alert" className="mt-2 px-2.5 text-[13px]/4 text-muted-foreground">
            {shown.error}
          </p>
        ) : null}
        {shown?.hasMore === true && items.length > 0 ? (
          <Button
            variant="ghost"
            className="mx-auto mt-2"
            pendingAnnouncement="Loading more saved messages"
            disabled={shown.loadingMore || shown.reloading}
            onClick={() => act(() => window.zeke.loadMoreSavedItems(accountId, workspaceId))}
          >
            Show more
          </Button>
        ) : null}
      </nav>
    </section>
  );
}
