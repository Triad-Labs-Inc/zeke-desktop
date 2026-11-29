/**
 * The most unread messages the server counts in one channel. Counting stops
 * there (a `limit` in the count's subquery, `readPositions.ts` in
 * `@zeke/db`), so a channel someone is far behind in costs no more to list
 * than one they are a little behind in. The window shows any count past 99
 * as "99+", so the exact number past that never matters.
 *
 * This file imports nothing, so the desktop window can use it without
 * bundling Effect.
 */
export const unreadCountCap = 100;

/** What a count badge says: the number, or "99+" past 99. */
export const unreadCountLabel = (count: number) => (count > 99 ? "99+" : String(count));

/**
 * A count badge's words for screen readers: "3 unread messages",
 * "1 mention", "more than 99 mentions", as `unreadCountLabel` shows it.
 */
export const unreadCountWords = (count: number, singular: string, plural: string) =>
  `${count > 99 ? "more than 99" : count} ${count === 1 ? singular : plural}`;
