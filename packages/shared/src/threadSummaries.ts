/**
 * Small rules about a thread's summary that the server, the desktop main
 * process and its tests share.
 *
 * This file imports nothing, so the desktop window can use it without
 * bundling Effect.
 */

/**
 * How many of the most recent different people who replied a thread's
 * summary keeps, newest first: what the reply line shows as avatars. The
 * server keeps them when a reply is counted (`countReply` in `@zeke/db`),
 * so listing a page costs no aggregate over the replies.
 */
export const maxRecentRepliers = 3;

/**
 * The Slack person's id of a thread's recent replier named
 * `slack:<slackPersonId>` (someone only in Slack, as reactions name them
 * too, `replierKeyOf` in `@zeke/db`), or `null` for a member's user id.
 */
export const slackReplierPersonId = (userId: string): string | null =>
  userId.startsWith("slack:") ? userId.slice("slack:".length) : null;

/** What {@link threadHasNewReplies} reads of a summary. */
export interface ThreadSeenFacts {
  /** Whether the person follows the thread: they wrote its parent, or replied in or opened it. */
  readonly following: boolean;
  readonly lastReplySequence: number;
  /** The last reply sequence the person has seen in the thread: 0 when none. */
  readonly lastSeenSequence: number;
  /** The most recent different people who replied, newest first. */
  readonly recentRepliers: ReadonlyArray<{ readonly userId: string }>;
}

/**
 * Whether a thread shows "New" for the person `userId`: they follow it,
 * it has a reply past the last one they have seen, and the newest reply is
 * someone else's.
 *
 * - Following: a thread the person never touched never nags them.
 * - Past what they have seen: seen positions only move forward (opening
 *   the thread with the window focused, on any of their computers).
 * - Someone else's: the person's own reply never makes a thread new,
 *   even before the server's answer moves their seen position to it.
 *   An account deleted since still counts as someone else.
 */
export const threadHasNewReplies = (summary: ThreadSeenFacts, userId: string) =>
  summary.following &&
  summary.lastReplySequence > summary.lastSeenSequence &&
  summary.recentRepliers[0]?.userId !== userId;
