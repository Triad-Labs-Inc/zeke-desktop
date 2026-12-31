import { inboxFilterLabels, inboxFilterValues, isInboxFilter } from "@zeke/shared/inboxFilters";
import { isNotificationsPaused } from "@zeke/shared/notifySettings";
import { CheckCheckIcon } from "lucide-react";
import type { SavedItemUpdate } from "../../savedItemsIpc.ts";
import { formatUntil } from "../lib/days.ts";
import {
  emptyInboxWords,
  type InboxDocEntry,
  inboxChoiceOf,
  isInboxDocItem,
  isInboxItem,
  markReadRequestOf,
} from "../lib/inboxItems.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { type InboxController, type InboxEntry, inboxOf } from "../lib/useInbox.ts";
import {
  type NotificationSettingsController,
  saveSettings,
  settingsInputOf,
  settingsOf,
} from "../lib/useNotificationSettings.ts";
import { useNow } from "../lib/useNow.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { cn } from "../lib/utils.ts";
import { InboxCard } from "./inbox-cards.tsx";
import { PagedDirectory } from "./paged-directory.tsx";
import { Button } from "./ui/button.tsx";
import { offTakesPointerClass } from "./ui/off-control.ts";
import { SegmentedControl, SegmentedControlItem } from "./ui/segmented-control.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/**
 * The Inbox, in the sidebar's place at the sidebar's width: "Inbox" with
 * the Unreads switch and Mark all read, the filter (All, Mentions,
 * Threads, Reactions), a quiet line while notifications are paused, then
 * each item, newest first, as a card (`PagedDirectory`). Picking one opens it beside the list
 * (`InboxPane`), and a saved reminder reads as read; a doc comment
 * instead opens its doc in Docs, its comment selected, and reads as read.
 * "Show older activity" asks for the next page. The main
 * process keeps the list (`Inbox`), the filter and the switch included,
 * which start over in each workspace.
 */
export function InboxDirectory({
  entry,
  pages,
  inbox,
  docs,
  notificationSettings,
}: {
  entry: AccountWorkspace;
  pages: WorkspacePageController;
  inbox: InboxController;
  /** Where a doc comment item opens: its doc, its comment selected. */
  docs: DocsController;
  notificationSettings: NotificationSettingsController;
}) {
  const now = useNow(30_000);
  const shown = inboxOf(inbox.view, entry);
  const { act } = inbox;
  const accountId = entry.accountId;
  const workspaceId = entry.workspace.id;
  const filter = shown?.filter ?? "all";
  const unreadsOnly = shown?.unreadsOnly ?? false;
  const items = shown?.items ?? [];
  const unreadCount = shown?.unreadCount ?? 0;
  const setUnreadsOnly = (on: boolean) =>
    act(() => window.zeke.setInboxUnreadsOnly(accountId, workspaceId, on));
  const picked = pages.inboxPick?.choice.itemKey ?? null;
  const markAllOff = unreadCount === 0 || shown?.markingAllRead === true;
  const readOnOpen = (item: InboxEntry) => {
    if (item.isUnread) {
      void act(() =>
        window.zeke.markInboxItemRead(accountId, workspaceId, markReadRequestOf(item)),
      );
    }
  };
  // A doc has no place beside the list: it opens in Docs, which the person
  // came for, so it reads as read at once (there is no Mark read there).
  const openDocItem = (item: InboxDocEntry) => {
    readOnOpen(item);
    if (isInboxItem(item, "InboxDocComment")) {
      docs.openComment(item.docId, item.commentId);
    } else {
      docs.open(item.docId);
    }
    pages.go("docs");
  };
  const openItem = (item: InboxEntry) => {
    if (isInboxDocItem(item)) {
      openDocItem(item);
      return;
    }
    // Nothing else reads a reminder: the channel's own unread marks don't know it.
    if (isInboxItem(item, "InboxSavedReminder")) {
      readOnOpen(item);
    }
    pages.openInboxItem(inboxChoiceOf(item));
  };
  // The main process takes the item off the list once the server took the change.
  const updateSaved = (savedItemId: string, update: SavedItemUpdate) =>
    window.zeke.updateSavedItem(accountId, workspaceId, savedItemId, update);

  return (
    <PagedDirectory
      title="Inbox"
      unreadsOnly={unreadsOnly}
      onUnreadsOnly={setUnreadsOnly}
      action={
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Mark all read"
                disabled={markAllOff}
                focusableWhenDisabled
                className={cn(
                  "shrink-0 text-muted-foreground",
                  offTakesPointerClass,
                  "data-disabled:hover:text-muted-foreground",
                )}
                onClick={() => act(() => window.zeke.markAllInboxRead(accountId, workspaceId))}
              />
            }
          >
            <CheckCheckIcon aria-hidden="true" />
          </TooltipTrigger>
          <TooltipContent side="bottom">Mark all read</TooltipContent>
        </Tooltip>
      }
      controls={
        <>
          {/* 2x2 grid until all 4 labels fit with breathing room (256px Geist, 292px Mono; always 2x2 in OpenDyslexic); font variants win over @[256px]:flex via `:is([data-font=…] *)` specificity. */}
          <div className="@container min-w-0">
            <SegmentedControl
              aria-label="Show in Inbox"
              className="grid grid-flow-row grid-cols-2 @[256px]:flex mono:@max-[292px]:grid opendyslexic:grid"
              value={filter}
              onValueChange={(next) => {
                if (next !== null && isInboxFilter(next)) {
                  void act(() => window.zeke.setInboxFilter(accountId, workspaceId, next));
                }
              }}
            >
              {inboxFilterValues.map((value) => (
                <SegmentedControlItem
                  key={value}
                  value={value}
                  className="min-w-0 flex-auto text-xs"
                >
                  {/* Inner span so `text-overflow: ellipsis` works inside the `inline-flex` button. */}
                  <span className="truncate">{inboxFilterLabels[value]}</span>
                </SegmentedControlItem>
              ))}
            </SegmentedControl>
          </div>
          <PausedLine accountId={accountId} notificationSettings={notificationSettings} now={now} />
        </>
      }
      list={shown}
      itemCount={items.length}
      loadingWords="Loading your Inbox…"
      onRetry={() => act(() => window.zeke.refreshInbox(accountId, workspaceId))}
      empty={
        <EmptyInbox
          words={emptyInboxWords(filter, unreadsOnly)}
          unreadsOnly={unreadsOnly}
          onShowRead={() => setUnreadsOnly(false)}
        />
      }
      more={{
        label: "Show older activity",
        announcement: "Loading older activity",
        load: () => act(() => window.zeke.loadMoreInbox(accountId, workspaceId)),
      }}
    >
      {items.map((item) => (
        <InboxCard
          key={item.itemKey}
          item={item}
          viewerId={accountId}
          current={item.itemKey === picked}
          now={now}
          onOpen={() => openItem(item)}
          onUpdateSaved={updateSaved}
        />
      ))}
    </PagedDirectory>
  );
}

/**
 * While the account's notifications are paused: a quiet line saying
 * until when, with Resume, which ends the pause. The Inbox reads the same
 * either way.
 */
function PausedLine({
  accountId,
  notificationSettings,
  now,
}: {
  accountId: string;
  notificationSettings: NotificationSettingsController;
  now: number;
}) {
  const settings = settingsOf(notificationSettings, accountId);
  const pausedUntil = settings?.status === "loaded" ? settings.pausedUntil : null;
  if (settings === undefined || pausedUntil === null || !isNotificationsPaused(pausedUntil, now)) {
    return null;
  }
  const resume = () =>
    saveSettings(notificationSettings, accountId, {
      ...settingsInputOf(settings),
      pausedUntil: null,
    });
  return (
    <div
      role="status"
      data-paused-line=""
      className="flex items-center gap-2 rounded-lg border border-border bg-muted/50 px-2.5 py-1.5 text-xs text-muted-foreground"
    >
      <p className="min-w-0 flex-1">Notifications paused until {formatUntil(pausedUntil, now)}</p>
      <Button
        variant="link"
        size="inline"
        className="shrink-0 text-xs"
        disabled={settings.saving}
        pendingAnnouncement="Resuming notifications"
        onClick={resume}
      >
        Resume
      </Button>
    </div>
  );
}

/** Nothing to list: all read with Unreads on, or nothing of the kind yet. */
function EmptyInbox({
  words,
  unreadsOnly,
  onShowRead,
}: {
  words: { readonly title: string; readonly line: string };
  unreadsOnly: boolean;
  onShowRead: () => Promise<unknown>;
}) {
  return (
    <div role="status" className="flex flex-col items-start gap-1 px-2.5 py-3">
      <p className="text-detail font-medium text-sidebar-foreground">{words.title}</p>
      <p className="text-detail text-muted-foreground">{words.line}</p>
      {unreadsOnly ? (
        <Button variant="link" size="inline" className="mt-1" onClick={onShowRead}>
          Show read activity
        </Button>
      ) : null}
    </div>
  );
}
