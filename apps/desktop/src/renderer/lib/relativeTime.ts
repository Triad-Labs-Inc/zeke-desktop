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
