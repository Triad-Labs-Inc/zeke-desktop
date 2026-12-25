import { formatDay } from "./days.ts";

const minute = 60 * 1000;
const hour = 60 * minute;

/** Whether `a` and `b` fall on the same calendar day in this computer's time zone. */
const isSameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

/**
 * How long ago `then` was, seen at `now` (both epoch milliseconds), in the
 * words that follow "Last checked": "just now" under a minute, "1 minute
 * ago", "5 minutes ago", "1 hour ago", "3 hours ago", "yesterday", then
 * "on 12 Dec 2026". A time in the future (a clock moved back) reads as
 * "just now".
 */
export function relativeTime(then: number, now: number): string {
  const elapsed = now - then;
  if (elapsed < minute) {
    return "just now";
  }
  if (elapsed < hour) {
    const minutes = Math.floor(elapsed / minute);
    return minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`;
  }
  if (elapsed < 24 * hour) {
    const hours = Math.floor(elapsed / hour);
    return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
  }
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (isSameDay(new Date(then), yesterday)) {
    return "yesterday";
  }
  return `on ${formatDay(new Date(then).toISOString())}`;
}

// The DMs list writes month first ("Nov 24"), as its design does.
const weekdayFormat = new Intl.DateTimeFormat("en-US", { weekday: "short" });
const monthDayFormat = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const monthDayYearFormat = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
});

/**
 * How long ago `then` was, seen at `now` (both epoch milliseconds), in the
 * two or three letters a narrow row has room for: "now" under a minute,
 * "2m", "3h", "6d", then the date as {@link shortRelativeTime} writes it. A
 * time in the future (a clock moved back) reads as "now".
 */
export function compactRelativeTime(then: number, now: number): string {
  const elapsed = now - then;
  if (elapsed < minute) {
    return "now";
  }
  if (elapsed < hour) {
    return `${Math.floor(elapsed / minute)}m`;
  }
  if (elapsed < 24 * hour) {
    return `${Math.floor(elapsed / hour)}h`;
  }
  const days = Math.floor(elapsed / (24 * hour));
  return days < 7 ? `${days}d` : shortRelativeTime(then, now);
}

/** Midnight starting `date`'s calendar day, in this computer's time zone. */
const startOfDay = (date: Date) =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

/**
 * When `then` was, seen at `now` (both epoch milliseconds), as short as
 * the DMs list's rows write it: "now" under a minute, "2m", "3h" earlier
 * today, "Yesterday", the weekday ("Mon") within the last week, "Nov 24"
 * this year, then "Nov 24, 2025". A time in the future (a clock moved
 * back) reads as "now".
 */
export function shortRelativeTime(then: number, now: number): string {
  const elapsed = now - then;
  if (elapsed < minute) {
    return "now";
  }
  if (elapsed < hour) {
    return `${Math.floor(elapsed / minute)}m`;
  }
  const thenDate = new Date(then);
  const nowDate = new Date(now);
  const today = startOfDay(nowDate);
  if (then >= today) {
    return `${Math.floor(elapsed / hour)}h`;
  }
  const yesterday = new Date(nowDate);
  yesterday.setDate(yesterday.getDate() - 1);
  if (isSameDay(thenDate, yesterday)) {
    return "Yesterday";
  }
  const weekAgo = new Date(nowDate);
  weekAgo.setDate(weekAgo.getDate() - 6);
  if (then >= startOfDay(weekAgo)) {
    return weekdayFormat.format(thenDate);
  }
  return thenDate.getFullYear() === nowDate.getFullYear()
    ? monthDayFormat.format(thenDate)
    : monthDayYearFormat.format(thenDate);
}
