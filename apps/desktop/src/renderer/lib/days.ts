/**
 * Dates as the window shows and picks them. Both use this computer's time
 * zone, as the main process does when it turns a picked day into the end
 * of that day, so a guest's end date reads back as the day picked.
 */

/**
 * The locale of every date and time the window writes. The window's words
 * are English, so its dates are written in English too, whatever the
 * computer's locale: otherwise a French computer would show "lundi 23
 * novembre" next to "Today". Only the time zone is the computer's.
 */
export const windowLocale = "en-GB";

const dayFormat = new Intl.DateTimeFormat(windowLocale, {
  day: "numeric",
  month: "short",
  year: "numeric",
});

/** "12 Dec 2026", for an ISO 8601 instant. */
export function formatDay(iso: string) {
  return dayFormat.format(new Date(iso));
}

const calendarDayFormat = new Intl.DateTimeFormat(windowLocale, {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

/**
 * "29 Nov 2026", for a calendar day written `YYYY-MM-DD`, such as a
 * release's day. A day is not an instant, so no time zone moves it.
 */
export function formatCalendarDay(day: string) {
  return calendarDayFormat.format(new Date(`${day}T00:00:00Z`));
}

/** The `YYYY-MM-DD` a date input shows for `date`, in this computer's time zone. */
function dayOf(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/** The `YYYY-MM-DD` a date input shows for an ISO 8601 instant. */
export function dayInputValue(iso: string) {
  return dayOf(new Date(iso));
}

/**
 * Today, as a date input's `min`: the earliest last day of access. The
 * main process and the server still refuse a day that has passed.
 */
export function todayInputValue() {
  return dayOf(new Date());
}

const timeFormat = new Intl.DateTimeFormat(windowLocale, { hour: "numeric", minute: "2-digit" });

const shortDayFormat = new Intl.DateTimeFormat(windowLocale, { day: "numeric", month: "short" });

/** Whether `a` and `b` fall on the same day in this computer's time zone. */
const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

/**
 * When something lasts until, from `nowMs`: "15:30" later today,
 * "tomorrow, 09:00", else "12 Dec, 09:00", for an ISO 8601 instant.
 */
export function formatUntil(iso: string, nowMs: number) {
  const end = new Date(iso);
  const time = timeFormat.format(end);
  const now = new Date(nowMs);
  if (sameDay(end, now)) {
    return time;
  }
  const tomorrow = new Date(nowMs);
  tomorrow.setDate(tomorrow.getDate() + 1);
  return sameDay(end, tomorrow) ? `tomorrow, ${time}` : `${shortDayFormat.format(end)}, ${time}`;
}
