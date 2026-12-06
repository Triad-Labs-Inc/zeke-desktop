import {
  type RetentionChoice,
  type RetentionPeriod,
  retentionForever,
} from "@zeke/shared/messageRetention";

/**
 * Keeping a cached run within "Keep messages" (`@zeke/shared/messageRetention`),
 * as pure rules, for `Cache.dropRunsPastRetention`.
 *
 * The server deletes a message once it is older than its channel's cutoff,
 * in its hourly sweep, and the app learns it through the catch-up of
 * changes, which turns the cached row into a tombstone with no text, for
 * the channel on screen and, by the cached pass, for every channel with a
 * cached run. This is the second way, for what the catch-up has not
 * reached yet (the app offline, or closed since): a run that still holds a
 * message older than the cutoff, with its text, is dropped whole
 * (`emptyRun`, its rows deleted in the background and the write-ahead log
 * truncated after), and the next open reads the channel from the server,
 * which no longer shows those messages.
 *
 * Why the whole run, and why by position:
 *
 * - Deleting some rows of a run would make it claim it holds every
 *   main-list message of its span while it does not (`messageRuns.ts`);
 *   moving its start up past them would need a delete of a run's rows in
 *   place, which nothing else does (rows go only with a dropped run).
 *   Dropping it costs one newest page at the next open, and it happens
 *   only for what the catch-up missed.
 * - A message's `position` is its time (twice its microseconds since 1970,
 *   `messagePositions.ts` in `@zeke/db`) and the cache indexes it
 *   (`messages_position_key`), while `created_at` has no index, and one
 *   would be built over every row of every file. The two differ only by
 *   the clamp against a clock that went back (a position later than its
 *   time: kept longer here, never dropped early) and by a copied Slack
 *   message stepped down a few microseconds; the grace below covers both.
 * - The cutoff here is {@link retentionGraceDays} older than the one the
 *   server goes by, so the server has deleted those messages before a run
 *   is dropped for them: otherwise a run dropped for a message the sweep
 *   has not reached yet (it runs hourly, and a first shortening of a long
 *   history takes a few hours) would come back with the next page and be
 *   dropped again. Each period is counted in its most days
 *   ({@link retentionMostDays}: a year of 366, six months of 184), so the
 *   cutoff here is never later than Postgres' calendar one.
 * - Only a written message not deleted counts, as only such a row is the
 *   server's to delete (`isRetentionCandidateRow` in `@zeke/db`): a
 *   tombstone holds no text, and a deleted parent that still has replies
 *   is shown by the server, so a run that holds it must stay; a history
 *   line ("Ada added Linus") and a Slack link's line (read by position as
 *   not deleted) carry an `event` and are kept for ever, so a short
 *   conversation or a quiet linked channel is never dropped for them. The
 *   look is bounded ({@link retentionLookRows} rows below the cutoff,
 *   newest first, those lines among them): the server deletes the oldest
 *   first, so when the newest written rows past the cutoff are all
 *   tombstones, the older ones are too.
 */

/** Days added to a choice's period before a cached run is dropped for it: see the top. */
export const retentionGraceDays = 4;

/** How many rows below the cutoff the look for one not deleted reads at most: see the top. */
export const retentionLookRows = 200;

const dayMillis = 24 * 60 * 60 * 1000;

/**
 * The most days each period can step back by on Postgres' calendar
 * (`now() - interval`, by which the server decides): a month of 31 days
 * at most, a year of 366. Counted this way, the app never drops a run for
 * a message the server still keeps.
 */
export const retentionMostDays: Readonly<Record<RetentionPeriod, number>> = {
  "2y": 731,
  "1y": 366,
  "6m": 184,
  "90d": 90,
  "30d": 30,
  "7d": 7,
};

/**
 * The position below which a cached run must hold no message with its
 * text, for a channel that keeps `keep`, seen from `nowMillis`: twice the
 * microseconds of the cutoff less the grace. `undefined` for
 * `forever`, which keeps everything.
 */
export const retentionPositionBelow = (
  keep: RetentionChoice,
  nowMillis: number,
): number | undefined => {
  if (keep === retentionForever) {
    return undefined;
  }
  const days = retentionMostDays[keep] + retentionGraceDays;
  return positionAtMillis(nowMillis - days * dayMillis);
};

/**
 * The position of a moment, `millis`, on the scale of
 * {@link retentionPositionBelow}: a conversation's newest entry saved
 * before the position below is past what it keeps, and so is its preview.
 */
export const positionAtMillis = (millis: number) => 2 * millis * 1000;

/**
 * What a cached channel keeps: its own choice when its row says one (a
 * channel with a choice of its own), else its workspace's as the
 * workspace's row says it now (a channel that follows the workspace, a
 * conversation, or a row from a server before it), else forever.
 *
 * Never the channel row's `keep`: the server answered it with that channel
 * list, and a change of the workspace's choice reaches the workspace's row
 * (every workspace in the rail is listed again) without listing the
 * channels of a workspace not selected again, so that `keep` can be stale:
 * a `keep` of 30 days left from before the workspace chose a year would
 * drop history the server still keeps.
 */
export const keepOfCachedChannel = (
  own: RetentionChoice | null | undefined,
  workspaceKeep: RetentionChoice | undefined,
): RetentionChoice => own ?? workspaceKeep ?? retentionForever;
