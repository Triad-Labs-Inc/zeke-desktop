/**
 * Dates as the window shows and picks them. Both use this computer's time
 * zone, as the main process does when it turns a picked day into the end
 * of that day, so a guest's end date reads back as the day picked.
 */

const dayFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
});

/** "12 Dec 2026", for an ISO 8601 instant. */
export function formatDay(iso: string) {
  return dayFormat.format(new Date(iso));
}

/** The `YYYY-MM-DD` a date input shows for an ISO 8601 instant. */
export function dayInputValue(iso: string) {
  const date = new Date(iso);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}
