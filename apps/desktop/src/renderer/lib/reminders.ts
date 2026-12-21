import { savedReminderProblemOf } from "@zeke/shared/savedItemRules";
import { dayAndTime, formatTime } from "./messageGroups.ts";

/**
 * "Remind me about this": the quick choices and how a reminder reads, in
 * this computer's time zone. Times cross IPC as ISO 8601 instants in UTC;
 * the server checks them with its own clock (`savedReminderProblemOf`),
 * and the window greys out a choice that check would refuse.
 */

/** One quick choice: its words, and when it reminds, worked out from `now`. */
export interface ReminderPreset {
  readonly key: "20m" | "1h" | "tomorrow" | "monday";
  readonly label: string;
  /** The time it names, beside it ("9:00"), or `null` for a span. */
  readonly hint: string | null;
  readonly at: (now: Date) => Date;
}

/** 9:00 on the day `days` after `now`'s, in this computer's time zone. */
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
    hint: "9:00",
    at: (now) => morningAfter(now, 1),
  },
  {
    key: "monday",
    label: "Next Monday",
    hint: "9:00",
    at: (now) => morningAfter(now, daysToMonday(now)),
  },
];

/** An instant as the server takes it: ISO 8601 in UTC, to the second. */
export const reminderInstant = (at: Date) => `${at.toISOString().slice(0, 19)}Z`;

/** Whether a reminder at `iso` may be set at `nowMs` (`savedReminderProblemOf`). */
export const reminderAllowed = (iso: string, nowMs: number) =>
  savedReminderProblemOf(iso, nowMs) === undefined;

/**
 * The instant a custom date and time names (`YYYY-MM-DD` and `HH:MM`, from
 * a date input and a time input, in this computer's time zone), or `null`
 * for one that does not read as a date and time.
 */
export const customReminderInstant = (day: string, time: string): string | null => {
  const dayParts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  const timeParts = /^(\d{2}):(\d{2})$/.exec(time);
  if (dayParts === null || timeParts === null) {
    return null;
  }
  const at = new Date(
    Number(dayParts[1]),
    Number(dayParts[2]) - 1,
    Number(dayParts[3]),
    Number(timeParts[1]),
    Number(timeParts[2]),
  );
  return Number.isNaN(at.getTime()) ? null : reminderInstant(at);
};

/** Whether two dates fall on the same day, in this computer's time zone. */
const sameDay = (left: Date, right: Date) =>
  left.getFullYear() === right.getFullYear() &&
  left.getMonth() === right.getMonth() &&
  left.getDate() === right.getDate();

/**
 * How a reminder reads on a card and in the pane: "Overdue · 14:00" (or
 * "Overdue · 23 Nov at 14:00" from another day) once due, else "Today,
 * 16:00", "Tomorrow, 9:00", or "17 Dec at 9:00".
 */
export const reminderLabel = (remindAt: string, isDue: boolean, now: Date) => {
  const at = new Date(remindAt);
  if (isDue) {
    return `Overdue · ${sameDay(at, now) ? formatTime(remindAt) : dayAndTime(remindAt, now)}`;
  }
  if (sameDay(at, now)) {
    return `Today, ${formatTime(remindAt)}`;
  }
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  if (sameDay(at, tomorrow)) {
    return `Tomorrow, ${formatTime(remindAt)}`;
  }
  return dayAndTime(remindAt, now);
};
