import type { RevealMessageView } from "@zeke/shared";
import {
  type SavedItemStatus,
  savedItemStatusLabels,
  savedItemStatuses,
} from "@zeke/shared/savedItemRules";
import { AlarmClockIcon, BellIcon, CheckIcon, RotateCcwIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import type { SavedItemUpdate } from "../../savedItemsIpc.ts";
import { filesWords } from "../lib/followedThreads.ts";
import { savedMessageTarget } from "../lib/messageTarget.ts";
import { plainExcerpt } from "../lib/mentions.ts";
import { deletedAccountName, shortDay } from "../lib/messageGroups.ts";
import { usePressInPlace } from "../lib/pressInPlace.ts";
import { reminderLabel } from "../lib/reminders.ts";
import { repliesCount } from "../lib/threads.ts";
import { useNow } from "../lib/useNow.ts";
import {
  type SavedItemEntry,
  type SavedItemsController,
  savedItemsOf,
  savedMessageIdOf,
  savedPlaceWords,
} from "../lib/useSavedItems.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { PageHeader } from "./page-header.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { RemindButton } from "./remind-me.tsx";
import { SavedPanel } from "./saved-panel.tsx";
import type { PickedPaneParts } from "./threads-pane.tsx";
import { Button } from "./ui/button.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/** What Saved hands the channel page besides what every list does. */
export interface SavedViewPane {
  readonly savedItems: SavedItemsController;
  /** "Open in channel", which leaves for Home or DMs on the message. */
  readonly onOpenIn: (target: {
    readonly channelId: string;
    readonly messageId: string;
    readonly isConversation: boolean;
  }) => void;
}

/** The tabs in the order they show: what is done before what is put away. */
const tabs = ["in_progress", "completed", "archived"] as const satisfies ReadonlyArray<
  (typeof savedItemStatuses)[number]
>;

/** What each tab says when it holds nothing. */
const emptyWords: Readonly<Record<SavedItemStatus, string>> = {
  in_progress: "Nothing saved yet",
  completed: "No completed items",
  archived: "No archived items",
};

/**
 * Saved, a page of Home's: "Only you can see this", the tabs (In progress
 * with its count, Completed, Archived) with the Reminders switch, and the
 * messages, those due first, as the server orders them. Picking one opens
 * it with its thread on the right (`SavedPanel`), the list staying beside
 * it. The main process keeps the list (`SavedItems`), the tab and the
 * switch included.
 */
export function SavedPage({
  entry,
  pages,
  parts,
  pane,
  isPickedSaved,
  listColumn,
}: {
  entry: AccountWorkspace;
  pages: WorkspacePageController;
  parts: PickedPaneParts;
  pane: SavedViewPane;
  /** Whether the picked message is saved now, once it shows. */
  isPickedSaved: boolean | undefined;
  /** The channel page's list and text box, bringing `reveal` into view. */
  listColumn: (reveal: RevealMessageView | undefined) => ReactNode;
}) {
  const { savedItems } = pane;
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const accountId = entry.accountId;
  const workspaceId = entry.workspace.id;
  const shown = savedItemsOf(savedItems.view, entry);
  const actionError = savedItems.actionErrorFor(accountId, workspaceId);
  const pick = pages.savedPick;
  // By message: one removed and saved again is a new item.
  const pickedMessageId = pick === null ? null : savedMessageIdOf(pick.target);
  // The thread open when Saved was, for leaving a pick in its channel.
  const [threadBefore] = useState(() =>
    parts.channel === undefined || parts.openThreadParentId === null
      ? null
      : { channelId: parts.channel.id, parentMessageId: parts.openThreadParentId },
  );
  const update = (savedItemId: string, change: SavedItemUpdate) =>
    savedItems.updateItem(accountId, workspaceId, savedItemId, change);
  return (
    // `ph-no-capture`: messages never reach session replay (`lib/analytics.ts`).
    <main aria-label="Saved" className="ph-no-capture flex min-w-0 flex-1 flex-col bg-background">
      <PageHeader
        title="Saved"
        heading={
          <>
            <h1 ref={heading} tabIndex={-1} className="text-base font-semibold outline-hidden">
              Saved
            </h1>
            <p className="truncate text-detail text-muted-foreground">Only you can see this</p>
          </>
        }
      />
      <div className="flex flex-col gap-2 px-6 pt-3 empty:hidden">
        {parts.notices}
        {actionError === null ? null : (
          <p role="alert" className="text-detail text-muted-foreground">
            {actionError}
          </p>
        )}
      </div>
      <div className="flex min-h-0 flex-1">
        {/* At least 360 wide, as a channel's list beside its thread. */}
        <div ref={list} className="min-w-[360px] flex-1 overflow-y-auto px-6 pt-5 pb-16">
          <SavedList
            entry={entry}
            savedItems={savedItems}
            shown={shown}
            pickedMessageId={pickedMessageId}
            onOpen={(item) => pages.openSavedItem(savedMessageTarget(item), threadBefore)}
            onUpdate={update}
          />
        </div>
        {pick === null ? null : (
          <SavedPanel
            // Afresh for each message: what it keeps of one that left the tab is that one's.
            key={pickedMessageId}
            pick={pick}
            isOpening={pages.savedPickOpening}
            item={shown?.items.find((each) => each.messageId === pickedMessageId)}
            knownItemOf={(id) => savedItems.knownItemOf(accountId, workspaceId, id)}
            isListSettled={shown?.loadStatus === "loaded" && !shown.reloading}
            onLookUp={(id) => savedItems.lookUpItem(accountId, workspaceId, id)}
            isPickedSaved={isPickedSaved}
            parts={parts}
            listColumn={listColumn}
            onUpdate={update}
            onRemove={(id) => savedItems.removeItem(accountId, workspaceId, id)}
            onOpenIn={pane.onOpenIn}
            onClose={pages.closeSavedItem}
            focusWhenClosed={() =>
              list.current?.querySelector<HTMLElement>('[aria-current="true"]') ?? heading.current
            }
          />
        )}
      </div>
    </main>
  );
}

/** The tabs, and the messages of the one chosen or what stands in for them. */
function SavedList({
  entry,
  savedItems,
  shown,
  pickedMessageId,
  onOpen,
  onUpdate,
}: {
  entry: AccountWorkspace;
  savedItems: SavedItemsController;
  shown: ReturnType<typeof savedItemsOf>;
  pickedMessageId: string | null;
  onOpen: (item: SavedItemEntry) => void;
  onUpdate: (savedItemId: string, change: SavedItemUpdate) => Promise<unknown>;
}) {
  const now = new Date(useNow(30_000));
  const { act } = savedItems;
  const accountId = entry.accountId;
  const workspaceId = entry.workspace.id;
  const status = shown?.status ?? "in_progress";
  const remindersOnly = shown?.remindersOnly ?? false;
  const items = shown?.items ?? [];
  const inProgress = shown?.counts.inProgress ?? 0;
  const body = () => {
    if (items.length > 0) {
      return (
        <>
          <ul aria-label="Saved messages" className="flex flex-col divide-y divide-border">
            {items.map((item) => (
              <SavedRow
                key={item.id}
                item={item}
                viewerId={accountId}
                isPicked={item.messageId === pickedMessageId}
                now={now}
                onOpen={() => onOpen(item)}
                onUpdate={(change) => onUpdate(item.id, change)}
              />
            ))}
          </ul>
          {shown?.error == null ? null : (
            <p role="alert" className="pt-3 text-detail text-muted-foreground">
              {shown.error}
            </p>
          )}
          {shown?.hasMore === true ? (
            <Button
              variant="ghost"
              className="mx-auto mt-3 flex"
              pendingAnnouncement="Loading more saved messages"
              disabled={shown.loadingMore || shown.reloading}
              onClick={() => act(() => window.zeke.loadMoreSavedItems(accountId, workspaceId))}
            >
              Show more
            </Button>
          ) : null}
        </>
      );
    }
    if (shown?.loadStatus === "error") {
      return (
        <div className="flex flex-wrap items-center gap-x-2 py-6 text-sm">
          <p role="alert" className="text-muted-foreground">
            {shown.error}
          </p>
          <Button
            variant="link"
            size="inline"
            pendingAnnouncement="Loading"
            onClick={() => act(() => window.zeke.refreshSavedItems(accountId, workspaceId))}
          >
            Try again
          </Button>
        </div>
      );
    }
    if (shown?.loadStatus !== "loaded") {
      return (
        <p role="status" className="py-6 text-sm text-muted-foreground">
          Loading your saved messages…
        </p>
      );
    }
    return (
      <div data-saved-empty="" className="flex flex-col gap-1 py-16 text-center">
        <p className="text-sm font-medium">
          {remindersOnly && status === "in_progress" ? "No reminders set" : emptyWords[status]}
        </p>
        {status === "in_progress" ? (
          <p className="text-detail text-muted-foreground">
            Save a message from its bar to come back to it here.
          </p>
        ) : null}
      </div>
    );
  };
  return (
    <Tabs<SavedItemStatus>
      value={status}
      onValueChange={(next) => {
        if (next !== null) {
          void act(() => window.zeke.setSavedItemsStatus(accountId, workspaceId, next));
        }
      }}
      className="@container/saved mx-auto w-full max-w-[760px] gap-0"
    >
      <div className="flex items-end justify-between gap-3 border-b">
        <TabsList aria-label="Show in Saved" className="-mb-px">
          {tabs.map((value) => (
            <TabsTrigger key={value} value={value}>
              {savedItemStatusLabels[value]}
              {value === "in_progress" && inProgress > 0 ? (
                <span className="-ml-0.5 tabular-nums">{inProgress}</span>
              ) : null}
            </TabsTrigger>
          ))}
        </TabsList>
        <Button
          variant="ghost"
          size="sm"
          aria-label="Reminders"
          aria-pressed={remindersOnly}
          onClick={() =>
            act(() =>
              window.zeke.setSavedItemsRemindersOnly(accountId, workspaceId, !remindersOnly),
            )
          }
          className={cn(
            "mb-1 text-muted-foreground",
            remindersOnly && "bg-sidebar-accent text-foreground",
          )}
        >
          <AlarmClockIcon aria-hidden="true" />
          <span className="hidden @md/saved:inline">Reminders</span>
        </Button>
      </div>
      <TabsContent value={status}>{body()}</TabsContent>
    </Tabs>
  );
}

/** When an item reminds: "Due 11:00" in soft red once due, else "Tomorrow, 9:00" in grey. */
function ReminderChip({ item, now }: { item: SavedItemEntry; now: Date }) {
  if (item.remindAt === null) {
    return null;
  }
  return (
    <span
      data-reminder-chip={item.isDue ? "due" : "upcoming"}
      className={cn(
        "flex h-[22px] w-fit items-center self-start rounded-full px-[9px] text-xs font-medium whitespace-nowrap",
        // Under the words where the list is narrow, at the row's end where it is not.
        "col-start-2 mt-1 @lg/saved:col-start-3 @lg/saved:row-start-1 @lg/saved:mt-0",
        item.isDue
          ? "bg-pill-danger text-pill-danger-foreground"
          : "bg-muted text-muted-foreground",
      )}
    >
      {reminderLabel(item.remindAt, item.isDue, now)}
    </span>
  );
}

/**
 * One saved message: who wrote it, where and when, its words, and its
 * reminder; with the pointer on it, or the keyboard's focus, Complete (or
 * Reopen) and Remind at its end.
 */
function SavedRow({
  item,
  viewerId,
  isPicked,
  now,
  onOpen,
  onUpdate,
}: {
  item: SavedItemEntry;
  viewerId: string;
  isPicked: boolean;
  now: Date;
  onOpen: () => void;
  onUpdate: (update: SavedItemUpdate) => Promise<unknown>;
}) {
  const actions = useRef<HTMLDivElement>(null);
  usePressInPlace(actions);
  const name =
    item.author?.name ??
    (item.slackAuthor === null ? deletedAccountName : (item.slackAuthor.name ?? "Someone"));
  const text =
    item.docShared === null ? plainExcerpt(item.text, []) : `Shared ${item.docShared.title}`;
  const isCompleted = item.status === "completed";
  const meta = [
    shortDay(item.messageCreatedAt, now),
    ...(item.replyCount > 0 ? [repliesCount(item.replyCount)] : []),
    ...(item.fileCount > 0 && text !== "" ? [filesWords(item.fileCount)] : []),
  ];
  return (
    <li
      className={cn(
        "group/saved relative py-1",
        isPicked
          ? "[--row-bg:var(--sidebar-accent)]"
          : "[--row-bg:var(--background)] hover:[--row-bg:var(--accent)]",
      )}
    >
      <button
        type="button"
        data-saved-item={item.id}
        aria-current={isPicked ? "true" : undefined}
        onClick={onOpen}
        className={cn(
          "-mx-3 grid w-[calc(100%+1.5rem)] grid-cols-[2rem_minmax(0,1fr)_auto] gap-x-3 rounded-md bg-(--row-bg) px-3 py-3 text-left",
          "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
        )}
      >
        <InitialAvatar userId={item.author?.userId ?? null} name={name} />
        <span className="flex min-w-0 flex-col gap-[3px]">
          <span className="truncate text-detail text-muted-foreground">
            <span className="font-semibold text-foreground">{name}</span>{" "}
            {savedPlaceWords(item, viewerId)}
            {item.channelKind === "channel" && item.channelVisibility === "private" ? (
              <span className="sr-only">, private</span>
            ) : null}
            {meta.map((each) => ` · ${each}`).join("")}
          </span>
          <span
            className={cn(
              "line-clamp-2 text-message break-words",
              text === "" && "text-muted-foreground",
            )}
          >
            {text === "" ? (item.fileCount > 0 ? filesWords(item.fileCount) : "Message") : text}
          </span>
        </span>
        <ReminderChip item={item} now={now} />
      </button>
      <div
        ref={actions}
        className={cn(
          "absolute top-3 -right-1 flex gap-0.5 bg-(--row-bg) pl-2 opacity-0 group-focus-within/saved:opacity-100 group-hover/saved:opacity-100 has-aria-expanded:opacity-100",
          // Under the chip at the row's end, which says when it reminds.
          item.remindAt !== null && "@lg/saved:top-10",
        )}
      >
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={isCompleted ? `Reopen ${name}'s message` : `Complete ${name}'s message`}
                className="text-muted-foreground"
                onClick={() => onUpdate({ status: isCompleted ? "in_progress" : "completed" })}
              />
            }
          >
            {isCompleted ? <RotateCcwIcon aria-hidden="true" /> : <CheckIcon aria-hidden="true" />}
          </TooltipTrigger>
          <TooltipContent side="bottom">{isCompleted ? "Reopen" : "Complete"}</TooltipContent>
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
