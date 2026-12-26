import type { RevealMessageView } from "@zeke/shared";
import {
  AlarmClockIcon,
  ArchiveIcon,
  ArrowUpRightIcon,
  BookmarkMinusIcon,
  CheckIcon,
  RotateCcwIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useEffectEvent, useRef, useState } from "react";
import type { SavedItemAnswer, SavedItemUpdate } from "../../savedItemsIpc.ts";
import { isConversation, placeName } from "../lib/conversations.ts";
import { formatDay } from "../lib/days.ts";
import { reminderLabel, snoozedReminder } from "../lib/reminders.ts";
import { useNow } from "../lib/useNow.ts";
import { newerItem, type SavedItemEntry, savedMessageIdOf } from "../lib/useSavedItems.ts";
import type { SavedPick } from "../lib/useWorkspacePage.ts";
import { RemindButton } from "./remind-me.tsx";
import type { SavedViewPane } from "./saved-page.tsx";
import type { PickedPaneParts } from "./threads-pane.tsx";
import { Button } from "./ui/button.tsx";

/** A change of the picked item. */
type Update = (change: SavedItemUpdate) => Promise<unknown>;

/**
 * Complete (or Reopen), Remind and Archive (or Move to In progress) of the
 * saved item, and Remove from Saved for a doc's card, whose row in a list
 * has no menu to do it from.
 */
function SavedActions({
  item,
  update,
  remove,
}: {
  item: SavedItemEntry;
  update: Update;
  remove: () => Promise<unknown>;
}) {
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
      {item.docShared === null ? null : (
        <Button
          variant="ghost"
          size="sm"
          className="shrink-0"
          pendingAnnouncement="Removing"
          onClick={remove}
        >
          <BookmarkMinusIcon aria-hidden="true" />
          Remove from Saved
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

/** A panel as wide as a thread's, for what is not one: `title`, with Close. */
function SidePanel({
  ref,
  title,
  onClose,
  children,
}: {
  ref?: RefObject<HTMLElement | null>;
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <aside
      ref={ref}
      // Focusable from code only: where the focus goes when what had it goes.
      tabIndex={-1}
      aria-label="Saved message"
      className="flex w-[400px] min-w-0 shrink flex-col border-l border-pane-border outline-hidden"
    >
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-pane-border pr-2 pl-4">
        <h2 title={title} className="truncate text-sm font-semibold">
          {title}
        </h2>
        <Button variant="ghost" size="icon-sm" aria-label="Close" onClick={onClose}>
          <XIcon aria-hidden="true" />
        </Button>
      </div>
      {children}
    </aside>
  );
}

/** The words in place of a message that is not on screen. */
function EmptyPanel({ words, onClose }: { words: string; onClose: () => void }) {
  return (
    <SidePanel title="Saved message" onClose={onClose}>
      <p
        role="status"
        className="flex flex-1 items-center justify-center px-8 text-center text-sm text-muted-foreground"
      >
        {words}
      </p>
    </SidePanel>
  );
}

/**
 * The saved message picked in Saved's list, on the right of it: its thread,
 * in the channel page's own side panel, so replying and Close work as
 * anywhere, with a band under its header: when it was saved, "Open in
 * channel", Complete, Remind and Archive, and, while it has a reminder, a
 * strip saying when, with Snooze 1h and Clear. A doc's card, which can have
 * no thread, shows in its channel's list under the same band, as the Inbox
 * shows a message of the main list.
 */
export function SavedPanel({
  pick,
  isOpening,
  item: listed,
  knownItemOf,
  isListSettled,
  onLookUp,
  isPickedSaved,
  parts,
  listColumn,
  onUpdate,
  onRemove,
  onOpenIn,
  onClose,
  focusWhenClosed,
}: {
  pick: SavedPick;
  /** Whether the main process is still opening it. */
  isOpening: boolean;
  /** The item as the list holds it now; `undefined` once it left the tab. */
  item: SavedItemEntry | undefined;
  /** An item as the server last answered it, to a change made here or to `onLookUp`. */
  knownItemOf: (savedItemId: string) => SavedItemEntry | undefined;
  /** Whether the list is loaded, with no read of it under way. */
  isListSettled: boolean;
  /** Asks how an item is now that is not in the list. */
  onLookUp: (savedItemId: string) => Promise<void>;
  /** Whether the message is saved now, once it shows. */
  isPickedSaved: boolean | undefined;
  parts: PickedPaneParts;
  listColumn: (reveal: RevealMessageView | undefined) => ReactNode;
  onUpdate: (savedItemId: string, change: SavedItemUpdate) => Promise<unknown>;
  onRemove: (savedItemId: string) => Promise<SavedItemAnswer>;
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
  // An item that left the tab (completed, archived) stays here, as the server
  // last answered it, until the panel closes. One removed is let go of:
  // saved again, the message is another item, without the old reminder.
  const [kept, setKept] = useState(listed);
  const [removedId, setRemovedId] = useState<string | null>(null);
  const wasRemovedHere = removedId !== null && (kept === undefined || kept.id === removedId);
  const isRemoved =
    listed === undefined && (wasRemovedHere || (wasSaved && isPickedSaved === false));
  if (listed !== undefined && listed !== kept) {
    setKept(listed);
  } else if (isRemoved && kept !== undefined) {
    setKept(undefined);
  }
  const item =
    listed ?? (isRemoved || kept === undefined ? undefined : newerItem(kept, knownItemOf(kept.id)));
  // Another device may have been the one to change it: asked for each time
  // the list was read again without it.
  const missingId = listed === undefined ? item?.id : undefined;
  const lookUp = useEffectEvent((savedItemId: string) => void onLookUp(savedItemId));
  useEffect(() => {
    if (missingId !== undefined && isListSettled) {
      lookUp(missingId);
    }
  }, [missingId, isListSettled]);

  // A thread opened from the list of a doc's card closed, with what opened it gone.
  const side = useRef<HTMLElement>(null);
  const hasSideThread = target.parentMessageId === null && parts.openThreadParentId !== null;
  const hadSideThread = useRef(false);
  useEffect(() => {
    const focused = document.activeElement;
    if (
      hadSideThread.current &&
      !hasSideThread &&
      (focused === null || focused === document.body)
    ) {
      side.current?.focus();
    }
    hadSideThread.current = hasSideThread;
  }, [hasSideThread]);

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
  const conversation = isConversation(channel);
  // The message of the channel's list that "Open in channel" goes to.
  const openedId = target.parentMessageId ?? target.messageId;
  const reveal = { messageId: savedMessageIdOf(target), id: pick.pick };
  const update: Update = (change) =>
    item === undefined ? Promise.resolve() : onUpdate(item.id, change);
  const remove = async () => {
    if (item !== undefined && (await onRemove(item.id)).ok) {
      setRemovedId(item.id);
    }
  };
  const band = (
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
              openedId !== null &&
              onOpenIn({
                channelId: channel.id,
                messageId: openedId,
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
            <SavedActions item={item} update={update} remove={remove} />
          </div>
        )}
      </div>
      {item === undefined ? null : <ReminderStrip item={item} update={update} />}
    </>
  );
  if (target.parentMessageId === null) {
    // A thread opened from the list takes its place until it is closed.
    return parts.openThreadParentId === null ? (
      <SidePanel ref={side} title={placeName(channel, parts.viewerId)} onClose={close}>
        {band}
        <div className="flex min-h-0 flex-1">{listColumn(reveal)}</div>
      </SidePanel>
    ) : (
      parts.threadPanel(channel, undefined)
    );
  }
  if (parts.openThreadParentId !== target.parentMessageId) {
    return <EmptyPanel words="Opening the saved message…" onClose={close} />;
  }
  return parts.threadPanel(channel, undefined, { band, reveal, onClose, focusWhenClosed });
}
