import { plainMentionText } from "@zeke/shared/mentionClaims";
import {
  type SavedItemStatus,
  savedItemStatusLabels,
  savedReminderProblemOf,
  savedReminderRefusals,
} from "@zeke/shared/savedItemRules";
import { replyCountLabel, threadPlaceLabel, timeLabel } from "./messageModel.ts";
import { shortDayLabel } from "./pinsModel.ts";
import { relativeTimeLabel } from "./sidebarModel.ts";
import type { SavedItem, SavedItemCounts } from "./wire.ts";

/**
 * Saved messages on the phone: the reminder choices and how a reminder
 * reads, in the phone's time zone, and what the Saved list's rows show and
 * offer. Times go to the server as ISO 8601 instants in UTC; the server
 * checks them with its own clock (`savedReminderProblemOf`), and the sheet
 * greys out a choice that check would refuse.
 */

// ---------------------------------------------------------------------------
// Reminders.

/** One quick choice: its words, and when it reminds, worked out from `now`. */
export interface ReminderPreset {
  readonly key: "20m" | "1h" | "tomorrow" | "monday";
  readonly label: string;
  /** The time it names, beside it ("9:00 AM"), or `null` for a span. */
  readonly hint: string | null;
  readonly at: (now: Date) => Date;
}

/** 9:00 on the day `days` after `now`'s, in the phone's time zone. */
const morningAfter = (now: Date, days: number) =>
  new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 9, 0, 0, 0);

/** The days from `now`'s weekday to the next Monday (7 on a Monday). */
const daysToMonday = (now: Date) => {
  const days = (8 - now.getDay()) % 7;
  return days === 0 ? 7 : days;
};

export const reminderPresets: ReadonlyArray<ReminderPreset> = [
  {
    key: "20m",
    label: "In 20 minutes",
    hint: null,
    at: (now) => new Date(now.getTime() + 20 * 60_000),
  },
  { key: "1h", label: "In 1 hour", hint: null, at: (now) => new Date(now.getTime() + 3_600_000) },
  {
    key: "tomorrow",
    label: "Tomorrow morning",
    hint: "9:00 AM",
    at: (now) => morningAfter(now, 1),
  },
  {
    key: "monday",
    label: "Next Monday",
    hint: "9:00 AM",
    at: (now) => morningAfter(now, daysToMonday(now)),
  },
];

/** An instant as the server takes it: ISO 8601 in UTC, to the second. */
export const reminderInstant = (at: Date) => `${at.toISOString().slice(0, 19)}Z`;

/** Whether a reminder at `iso` may be set at `nowMs` (`savedReminderProblemOf`). */
export const reminderAllowed = (iso: string, nowMs: number) =>
  savedReminderProblemOf(iso, nowMs) === undefined;

const pad = (value: number, width = 2) => String(value).padStart(width, "0");

/**
 * The date and time a custom reminder opens with: the next whole hour from
 * `now`, worked out from a single `Date`, so 23:xx rolls into tomorrow at
 * 00:00 rather than today at 00:00.
 */
export const defaultCustomReminder = (
  now: Date,
): { readonly day: string; readonly time: string } => {
  const at = new Date(now.getTime());
  at.setMinutes(0, 0, 0);
  at.setHours(at.getHours() + 1);
  return {
    day: `${pad(at.getFullYear(), 4)}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`,
    time: `${pad(at.getHours())}:00`,
  };
};

/**
 * The instant a custom date and time name (`YYYY-MM-DD` and `HH:MM`, in the
 * phone's time zone), or `null` for one that is no calendar date and time:
 * February 31 never rolls into March, and a year past 1 through 9999 is
 * refused.
 */
export const customReminderInstant = (day: string, time: string): string | null => {
  const dayParts = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(day.trim());
  const timeParts = /^(\d{1,2}):(\d{2})$/u.exec(time.trim());
  if (dayParts === null || timeParts === null) {
    return null;
  }
  const year = Number(dayParts[1]);
  const month = Number(dayParts[2]);
  const date = Number(dayParts[3]);
  const hour = Number(timeParts[1]);
  const minute = Number(timeParts[2]);
  if (year < 1 || year > 9999) {
    return null;
  }
  const at = new Date(0);
  at.setFullYear(year, month - 1, date);
  at.setHours(hour, minute, 0, 0);
  if (
    Number.isNaN(at.getTime()) ||
    at.getFullYear() !== year ||
    at.getMonth() !== month - 1 ||
    at.getDate() !== date ||
    at.getHours() !== hour ||
    at.getMinutes() !== minute
  ) {
    return null;
  }
  return reminderInstant(at);
};

/** The custom reminder's instant, or why it cannot be set, in the server's words. */
export const customReminderCheck = (
  day: string,
  time: string,
  nowMs: number,
):
  | { readonly ok: true; readonly remindAt: string }
  | { readonly ok: false; readonly problem: string } => {
  const remindAt = customReminderInstant(day, time);
  if (remindAt === null) {
    return { ok: false, problem: "Enter a date like 2026-12-31 and a time like 09:00." };
  }
  const problem = savedReminderProblemOf(remindAt, nowMs);
  return problem === undefined
    ? { ok: true, remindAt }
    : { ok: false, problem: savedReminderRefusals[problem] };
};

const sameDay = (left: Date, right: Date) =>
  left.getFullYear() === right.getFullYear() &&
  left.getMonth() === right.getMonth() &&
  left.getDate() === right.getDate();

/**
 * How a reminder reads on a row: "Due 2:00 PM" (or "Due Dec 3, 2:00 PM"
 * from another day) once due, else "Today, 4:00 PM", "Tomorrow,
 * 9:00 AM", or "Dec 17, 9:00 AM".
 */
export const reminderLabel = (remindAt: string, isDue: boolean, now: number): string => {
  const at = new Date(remindAt);
  const today = new Date(now);
  const time = timeLabel(at.getTime());
  if (isDue) {
    return sameDay(at, today) ? `Due ${time}` : `Due ${shortDayLabel(at.getTime(), now)}, ${time}`;
  }
  if (sameDay(at, today)) {
    return `Today, ${time}`;
  }
  const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  if (sameDay(at, tomorrow)) {
    return `Tomorrow, ${time}`;
  }
  return `${shortDayLabel(at.getTime(), now)}, ${time}`;
};

/** The reminder an hour from now, for Snooze. */
export const snoozedReminder = (nowMs: number) => reminderInstant(new Date(nowMs + 3_600_000));

// ---------------------------------------------------------------------------
// The Saved list.

/** The list's tabs, in order: In progress (with its count), Completed, Archived. */
export const savedTabOptions = (
  counts: SavedItemCounts | null,
): ReadonlyArray<{ readonly value: SavedItemStatus; readonly label: string }> => [
  {
    value: "in_progress",
    label:
      counts === null || counts.inProgress === 0
        ? savedItemStatusLabels.in_progress
        : `${savedItemStatusLabels.in_progress} ${counts.inProgress}`,
  },
  { value: "completed", label: savedItemStatusLabels.completed },
  { value: "archived", label: savedItemStatusLabels.archived },
];

/** What a saved message's row offers; the first is also its swipe. */
export type SavedActionKey =
  "complete" | "reopen" | "remind" | "snooze" | "clear" | "archive" | "remove";

export const savedActionsOf = (
  item: Pick<SavedItem, "status" | "remindAt">,
): ReadonlyArray<{ readonly key: SavedActionKey; readonly label: string }> => [
  item.status === "in_progress"
    ? { key: "complete", label: "Complete" }
    : { key: "reopen", label: item.status === "archived" ? "Move to In progress" : "Reopen" },
  ...(item.status === "in_progress" ? [{ key: "remind" as const, label: "Remind me…" }] : []),
  ...(item.status === "in_progress" && item.remindAt !== null
    ? [
        { key: "snooze" as const, label: "Snooze 1h" },
        { key: "clear" as const, label: "Clear reminder" },
      ]
    : []),
  ...(item.status === "archived" ? [] : [{ key: "archive" as const, label: "Archive" }]),
  { key: "remove", label: "Remove from Saved" },
];

/** What a screen reader says for Home's Saved button: its name, and how many are in progress. */
export const savedButtonLabel = (inProgressCount: number) =>
  inProgressCount > 0 ? `Saved, ${inProgressCount} in progress` : "Saved";

/** What an empty list says, by tab and filter. */
export const savedEmptyText = (
  status: SavedItemStatus,
  remindersOnly: boolean,
): { readonly title: string; readonly body: string } => {
  if (remindersOnly) {
    return {
      title: "No reminders set",
      body: "Messages you ask to be reminded about show here.",
    };
  }
  switch (status) {
    case "archived":
      return { title: "No archived items", body: "Messages you archive show here." };
    case "completed":
      return { title: "No completed items", body: "Messages you complete show here." };
    default:
      return {
        title: "Nothing saved",
        body: "Press and hold a message and choose Save to keep it here.",
      };
  }
};

/** How a row's reminder chip looks: overdue in the problem tint, upcoming quiet. */
export type ReminderTone = "overdue" | "upcoming";

export interface SavedRowView {
  /** "#design", "Direct message", or a group conversation's title. */
  readonly place: string;
  readonly author: string;
  /** Names the message over its menu and the reminder sheet: "Ada in #design". */
  readonly title: string;
  readonly excerpt: string;
  readonly reminder: { readonly label: string; readonly tone: ReminderTone } | null;
  readonly accessibilityLabel: string;
}

const filesWords = (count: number) => (count === 1 ? "1 file" : `${count} files`);

/** One row's words. What the row leaves out (when, replies, files) a screen reader still says. */
export const savedRowOf = (
  item: SavedItem,
  context: {
    readonly viewerId: string;
    readonly now: number;
    readonly nameOf: (userId: string) => string | undefined;
  },
): SavedRowView => {
  const others = item.people.filter(({ userId }) => userId !== context.viewerId);
  const place =
    item.channelKind === "conversation" && others.length + item.slackPeople.length === 1
      ? "Direct message"
      : threadPlaceLabel(item, context.viewerId);
  const author = item.author?.name ?? item.slackAuthor?.name ?? "Unknown person";
  const plain = plainMentionText(item.text, context.nameOf).replace(/\s+/gu, " ").trim();
  const excerpt =
    item.docShared !== null
      ? `Shared a doc: ${item.docShared.title === "" ? "Untitled" : item.docShared.title}`
      : plain !== ""
        ? plain
        : item.fileCount > 0
          ? "Shared a file"
          : "";
  const notes = [
    item.parentMessageId === null ? null : "In a thread",
    item.replyCount > 0 ? replyCountLabel(item.replyCount) : null,
    item.fileCount > 0 ? filesWords(item.fileCount) : null,
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");
  const reminder =
    item.remindAt === null
      ? null
      : {
          label: reminderLabel(item.remindAt, item.isDue, context.now),
          tone: item.isDue ? ("overdue" as const) : ("upcoming" as const),
        };
  const time = relativeTimeLabel(Date.parse(item.messageCreatedAt), context.now);
  return {
    place,
    author,
    title: place === "Direct message" ? `${author}, direct message` : `${author} in ${place}`,
    excerpt,
    reminder,
    accessibilityLabel: [
      author,
      place,
      excerpt,
      notes,
      reminder === null
        ? null
        : reminder.tone === "overdue"
          ? reminder.label
          : `Reminder ${reminder.label}`,
      time,
    ]
      .filter((part): part is string => part !== null && part !== "")
      .join(", "),
  };
};
