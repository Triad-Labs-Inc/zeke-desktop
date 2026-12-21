/**
 * An instant as the server writes one in text and takes one back: ISO
 * 8601 in UTC, to the second, with up to six fractional digits (Postgres
 * keeps microseconds, which a `Date` would cut). In a file that imports
 * nothing, so the server, `@zeke/db` and the desktop window check a time
 * the same way without bundling Effect.
 */

/** The form of {@link isUtcInstantText}'s text, without the calendar check. */
export const utcInstantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

/**
 * Whether `text` is such an instant (`2026-12-07T09:00:00.000Z`): of
 * {@link utcInstantPattern}'s form, and a real instant to the second (no
 * February 30th or hour 24, which `Date` would roll over and Postgres
 * would refuse).
 */
export const isUtcInstantText = (text: string) => {
  if (!utcInstantPattern.test(text) || text.startsWith("0000-")) {
    return false;
  }
  const time = Date.parse(text);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 19) === text.slice(0, 19);
};
