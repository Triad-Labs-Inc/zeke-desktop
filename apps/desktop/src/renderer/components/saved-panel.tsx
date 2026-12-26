import {
  AlarmClockIcon,
  ArchiveIcon,
  ArrowUpRightIcon,
  CheckIcon,
  RotateCcwIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";
import type { SavedItemUpdate } from "../../savedItemsIpc.ts";
import { isConversation } from "../lib/conversations.ts";
import { formatDay } from "../lib/days.ts";
import { reminderLabel, snoozedReminder } from "../lib/reminders.ts";
import { useNow } from "../lib/useNow.ts";
import { applySavedItemUpdate, type SavedItemEntry } from "../lib/useSavedItems.ts";
import type { SavedPick } from "../lib/useWorkspacePage.ts";
import { RemindButton } from "./remind-me.tsx";
import type { SavedViewPane } from "./saved-page.tsx";
import type { PickedPaneParts } from "./threads-pane.tsx";
import { Button } from "./ui/button.tsx";

/** A change of the picked item. */
type Update = (change: SavedItemUpdate) => Promise<unknown>;

/** Complete (or Reopen), Remind and Archive (or Move to In progress) of the saved item. */
function SavedActions({ item, update }: { item: SavedItemEntry; update: Update }) {
  return (
    <>
      {item.status === "in_progress" ? (
        <Button
          variant="outline"
          size="sm"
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
          size="sm"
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
          size="sm"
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
function ReminderStrip({ item, update }: { item: SavedItemEntry; update: Update }) {
  const now = new Date(useNow(30_000));
  if (item.remindAt === null || item.status !== "in_progress") {
    return null;
  }
  return (
    <div
      role="status"
      data-reminder-strip={item.isDue ? "due" : "upcoming"}
      className="flex shrink-0 items-center gap-2 border-b border-border bg-thread-tint px-4 py-2 text-detail"
    >
      <AlarmClockIcon
        aria-hidden="true"
        className={item.isDue ? "size-4 text-destructive" : "size-4 text-muted-foreground"}
      />
      <p className="min-w-0 flex-1">
        {item.isDue
          ? `Reminder due · ${reminderLabel(item.remindAt, true, now).replace("Due ", "")}`
          : `Reminder set for ${reminderLabel(item.remindAt, false, now)}`}
      </p>
      <Button
        variant="ghost"
        size="sm"
        pendingAnnouncement="Snoozing"
        onClick={() => update({ remindAt: snoozedReminder() })}
      >
        Snooze 1h
      </Button>
      <Button
        variant="ghost"
        size="sm"
        pendingAnnouncement="Clearing the reminder"
        onClick={() => update({ remindAt: null })}
      >
        Clear
      </Button>
    </div>
  );
}

/** The words in place of a message that is not on screen, in a panel as wide as its thread. */
function EmptyPanel({ words, onClose }: { words: string; onClose: () => void }) {
  return (
    <aside
      aria-label="Saved message"
      className="flex w-[400px] min-w-0 shrink flex-col border-l border-pane-border"
    >
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-pane-border pr-2 pl-4">
        <p className="text-sm font-semibold">Thread</p>
        <Button variant="ghost" size="icon-sm" aria-label="Close thread" onClick={onClose}>
          <XIcon aria-hidden="true" />
        </Button>
      </div>
      <p
        role="status"
        className="flex flex-1 items-center justify-center px-8 text-center text-sm text-muted-foreground"
      >
        {words}
      </p>
    </aside>
  );
}

/**
 * The saved message picked in Saved's list, on the right of it: its thread,
 * in the channel page's own side panel, so replying and Close work as
 * anywhere, with a band under its header: when it was saved, "Open in
 * channel", Complete, Remind and Archive, and, while it has a reminder, a
 * strip saying when, with Snooze 1h and Clear.
 */
export function SavedPanel({
  pick,
  isOpening,
  item: listed,
  lastUpdate,
  isPickedSaved,
  parts,
  onUpdate,
  onOpenIn,
  onClose,
  focusWhenClosed,
}: {
  pick: SavedPick;
  /** Whether the main process is still opening it. */
  isOpening: boolean;
  /** The item as the list holds it now; `undefined` once it left the tab. */
  item: SavedItemEntry | undefined;
  /** The last change of it that the server took. */
  lastUpdate: SavedItemUpdate | undefined;
  /** Whether the message in the open thread is saved now, once it shows. */
  isPickedSaved: boolean | undefined;
  parts: PickedPaneParts;
  onUpdate: Update;
  onOpenIn: SavedViewPane["onOpenIn"];
  onClose: () => void;
  focusWhenClosed: () => HTMLElement | null;
}) {
  const { channel } = parts;
  const { target } = pick;
  // Only a message seen saved here, then not, was removed ("Remove from
  // Saved"): a cached copy from before another device saved it never was.
  const [wasSaved, setWasSaved] = useState(false);
  if (isPickedSaved === true && !wasSaved) {
    setWasSaved(true);
  }
  const isRemoved = listed === undefined && wasSaved && isPickedSaved === false;
  // An item that left the tab (completed, archived) stays here, as it is
  // after its last change, until the panel closes.
  const [kept, setKept] = useState(listed);
  if (listed !== undefined && listed !== kept) {
    setKept(listed);
  }
  const item =
    listed ??
    (isRemoved || kept === undefined ? undefined : applySavedItemUpdate(kept, lastUpdate));

  const close = () => {
    focusWhenClosed()?.focus();
    onClose();
  };
  if (channel?.id !== target.channelId) {
    return (
      <EmptyPanel
        words={
          isOpening
            ? "Opening the saved message…"
            : "Zeke could not open this message. It may be in a channel you cannot see now."
        }
        onClose={close}
      />
    );
  }
  if (parts.openThreadParentId !== target.parentMessageId) {
    return <EmptyPanel words="Opening the saved message…" onClose={close} />;
  }
  const conversation = isConversation(channel);
  return parts.threadPanel(channel, undefined, {
    band: (
      <>
        <div className="flex shrink-0 flex-col gap-2 border-b border-border px-4 py-2.5">
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <p role={isRemoved ? "status" : undefined} className="truncate">
              {isRemoved
                ? "Removed from Saved"
                : item === undefined
                  ? null
                  : `Saved ${formatDay(item.savedAt)}`}
            </p>
            <Button
              variant="link"
              size="inline"
              className="shrink-0 text-muted-foreground"
              onClick={() =>
                onOpenIn({
                  channelId: channel.id,
                  messageId: target.parentMessageId,
                  isConversation: conversation,
                })
              }
            >
              {conversation ? "Open in DM" : "Open in channel"}
              <ArrowUpRightIcon aria-hidden="true" />
            </Button>
          </div>
          {item === undefined ? null : (
            <div className="flex flex-wrap gap-1.5">
              <SavedActions item={item} update={onUpdate} />
            </div>
          )}
        </div>
        {item === undefined ? null : <ReminderStrip item={item} update={onUpdate} />}
      </>
    ),
    reveal: target.messageId === null ? undefined : { messageId: target.messageId, id: pick.pick },
    onClose,
    focusWhenClosed,
  });
}
