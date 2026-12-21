import { AlarmClockIcon, ArchiveIcon, CheckIcon, InboxIcon, RotateCcwIcon } from "lucide-react";
import { useState } from "react";
import type { SavedItemUpdate } from "../../savedItemsIpc.ts";
import { isConversation, placeName } from "../lib/conversations.ts";
import { formatDay } from "../lib/days.ts";
import { reminderInstant, reminderLabel } from "../lib/reminders.ts";
import { useNow } from "../lib/useNow.ts";
import { applySavedItemUpdate, type SavedItemEntry } from "../lib/useSavedItems.ts";
import type { LaterPick } from "../lib/useWorkspacePage.ts";
import { RemindButton } from "./remind-me.tsx";
import type { ThreadPaneHeader } from "./thread-panel.tsx";
import type { PickedPaneParts } from "./threads-pane.tsx";
import { Button } from "./ui/button.tsx";

/**
 * What Later hands the channel page: the item picked, the item as the list
 * holds it now (`undefined` once it left the tab), a change of it, and
 * "Open in channel", which leaves for Home or DMs on its message.
 */
export interface LaterViewPane {
  readonly pick: LaterPick | null;
  readonly item: SavedItemEntry | undefined;
  readonly lastUpdate?: SavedItemUpdate | undefined;
  readonly actionError?: string | null | undefined;
  readonly onUpdate: (savedItemId: string, update: SavedItemUpdate) => Promise<unknown>;
  readonly onOpenIn: (target: {
    readonly channelId: string;
    readonly messageId: string;
    readonly isConversation: boolean;
  }) => void;
}

/** How long Snooze puts a reminder off. */
const snoozeMillis = 60 * 60 * 1000;

/**
 * Complete (or Reopen), Remind and Archive (or Move to In progress) of the
 * saved item, for the thread pane's header.
 */
function LaterActions({ item, pane }: { item: SavedItemEntry; pane: LaterViewPane }) {
  const update = (change: SavedItemUpdate) => pane.onUpdate(item.id, change);
  return (
    <>
      {item.status === "in_progress" ? (
        <Button
          variant="outline"
          size="md"
          className="shrink-0"
          pendingAnnouncement="Completing"
          onClick={() => update({ status: "completed" })}
        >
          <CheckIcon aria-hidden="true" />
          Complete
        </Button>
      ) : (
        <Button
          variant="outline"
          size="md"
          className="shrink-0"
          pendingAnnouncement="Reopening"
          onClick={() => update({ status: "in_progress" })}
        >
          <RotateCcwIcon aria-hidden="true" />
          {item.status === "completed" ? "Reopen" : "Move to In progress"}
        </Button>
      )}
      <RemindButton
        className="shrink-0"
        onRemind={(remindAt) => void update({ remindAt, status: "in_progress" })}
        onRemove={item.remindAt === null ? undefined : () => void update({ remindAt: null })}
      />
      {item.status === "archived" ? null : (
        <Button
          variant="ghost"
          size="md"
          className="shrink-0"
          pendingAnnouncement="Archiving"
          onClick={() => update({ status: "archived" })}
        >
          <ArchiveIcon aria-hidden="true" />
          Archive
        </Button>
      )}
    </>
  );
}

/**
 * Over the saved message, while it has a reminder: "Reminder due · 14:00"
 * or "Reminder set for Tomorrow, 9:00", with Snooze 1h and Clear. A calm
 * strip on the warm band, with a hairline under it: never a stripe.
 */
function ReminderStrip({ item, pane }: { item: SavedItemEntry; pane: LaterViewPane }) {
  const now = new Date(useNow(30_000));
  if (item.remindAt === null || item.status !== "in_progress") {
    return null;
  }
  return (
    <div
      role="status"
      data-reminder-strip={item.isDue ? "due" : "upcoming"}
      className="flex shrink-0 items-center gap-2 border-b border-border bg-thread-tint px-6 py-2 text-[13px]/5"
    >
      <AlarmClockIcon
        aria-hidden="true"
        className={item.isDue ? "size-4 text-destructive" : "size-4 text-muted-foreground"}
      />
      <p className="min-w-0 flex-1">
        {item.isDue
          ? `Reminder due · ${reminderLabel(item.remindAt, true, now).replace("Overdue · ", "")}`
          : `Reminder set for ${reminderLabel(item.remindAt, false, now)}`}
      </p>
      <Button
        variant="ghost"
        size="md"
        className="h-7 px-2 text-xs/4"
        pendingAnnouncement="Snoozing"
        onClick={() =>
          pane.onUpdate(item.id, { remindAt: reminderInstant(new Date(Date.now() + snoozeMillis)) })
        }
      >
        Snooze 1h
      </Button>
      <Button
        variant="ghost"
        size="md"
        className="h-7 px-2 text-xs/4"
        pendingAnnouncement="Clearing the reminder"
        onClick={() => pane.onUpdate(item.id, { remindAt: null })}
      >
        Clear
      </Button>
    </div>
  );
}

/**
 * Later's main column: the saved message picked in the list, beside it,
 * once its channel is on screen: its thread (the channel page's own
 * panel, filling the column, so replying works as anywhere), under a
 * header that says where it is with "Open in channel", Complete, Remind
 * and Archive, and, while it has a reminder, a strip saying when, with
 * Snooze 1h and Clear. With nothing picked, or while it opens, a calm line.
 */
export function LaterPane({
  parts,
  pane,
  pickedSaved,
}: {
  parts: PickedPaneParts;
  pane: LaterViewPane;
  /** Whether the picked message in the open thread currently reports `isSaved === true`. */
  pickedSaved?: boolean | undefined;
}) {
  const { channel, notices, viewerId } = parts;
  const pick = pane.pick;
  const target = pick?.target;
  // Track when the picked thread message was seen as saved, so only a live
  // transition `true -> false` (clicking "Remove from Later") clears the pane,
  // never a stale pre-refresh cached message saved on another device.
  const [sawSavedFor, setSawSavedFor] = useState<string | null>(null);
  const pickedId = pick?.savedItemId ?? null;
  if (pickedId !== null && pickedSaved === true && sawSavedFor !== pickedId) {
    setSawSavedFor(pickedId);
  } else if (pickedId === null && sawSavedFor !== null) {
    setSawSavedFor(null);
  }
  const removed =
    pane.item === undefined &&
    pickedId !== null &&
    sawSavedFor === pickedId &&
    pickedSaved === false;
  // An item that left the tab (completed, archived) keeps its pane until
  // another is picked, reflecting its latest applied status/reminder; if it
  // left because the message was unsaved ("Remove from Later"), clear the kept
  // copy so stale actions and reminder strip disappear.
  const [kept, setKept] = useState(pane.item);
  if (pane.item !== undefined) {
    if (pane.item !== kept) {
      setKept(pane.item);
    }
  } else if (removed && kept !== undefined && kept.id === pickedId) {
    setKept(undefined);
  }
  const item =
    pane.item ??
    (!removed && kept !== undefined && kept.id === pickedId
      ? applySavedItemUpdate(kept, pane.lastUpdate)
      : undefined);
  const onPicked = channel !== undefined && target !== undefined && channel.id === target.channelId;
  const header = (): ThreadPaneHeader | undefined => {
    if (channel === undefined || target === undefined) {
      return undefined;
    }
    if (item === undefined && !removed) {
      return undefined;
    }
    const placeWords = placeName(channel, viewerId);
    const conversation = isConversation(channel);
    return {
      placeWords,
      viewInLabel: conversation ? "Open in DM" : "Open in channel",
      onViewIn: () =>
        pane.onOpenIn({
          channelId: channel.id,
          messageId: target.parentMessageId,
          isConversation: conversation,
        }),
      ...(item === undefined ? {} : { actions: <LaterActions item={item} pane={pane} /> }),
      reveal:
        pick === null || target.messageId === null
          ? undefined
          : { messageId: target.messageId, id: pick.pick },
    };
  };
  const thread =
    onPicked && parts.openThreadParentId === target.parentMessageId
      ? parts.threadPanel(channel, header())
      : null;
  return (
    <main aria-label="Later" className="ph-no-capture flex min-w-0 flex-1 flex-col bg-background">
      {thread !== null ? (
        <>
          <div className="flex flex-col gap-2 px-6 pt-3 empty:hidden">
            {notices}
            {pane.actionError !== null && pane.actionError !== undefined ? (
              <p role="alert" className="text-[13px]/4 text-muted-foreground">
                {pane.actionError}
              </p>
            ) : null}
          </div>
          {item !== undefined ? (
            <>
              <ReminderStrip item={item} pane={pane} />
              <p className="shrink-0 px-6 pt-2 text-xs/4 text-muted-foreground">
                Saved {formatDay(item.savedAt)}
              </p>
            </>
          ) : removed ? (
            <p className="shrink-0 px-6 pt-2 text-xs/4 text-muted-foreground">Removed from Later</p>
          ) : null}
          <div className="flex min-h-0 flex-1">{thread}</div>
        </>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 py-6">
          {notices}
          <InboxIcon aria-hidden="true" className="size-6 text-muted-foreground" />
          <p className="max-w-sm text-center text-sm/5 text-muted-foreground">
            {pick === null ? "Select a saved message to see it here" : "Opening the saved message…"}
          </p>
        </div>
      )}
    </main>
  );
}
