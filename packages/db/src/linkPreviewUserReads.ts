import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import { linkPreviewUserReads } from "./schema.ts";

/**
 * A person's link preview fetches across every workspace
 * (`link_preview_user_reads`), beside the rooms' count per workspace
 * (`live/windowLimits.ts` in the server). The rooms keep their windows in
 * memory, one room per workspace, so someone in many workspaces gets a
 * window in each; this count is the one place a person's fetches meet.
 * It lives in Postgres because nothing else is shared by every workspace
 * without a new cloud resource: no Durable Object is keyed by person.
 *
 * The same fixed window as the rooms': at most `limit` fetches per
 * `windowSeconds`, the window starting at the first, a refused fetch
 * counted too. One upsert per fetch the room let through: a page read for
 * a message's link (rare: a person's own messages, at most three links
 * each, and only pages not read in the workspace that day), and a picture
 * only when the cache does not hold it.
 *
 * Keyed by the user alone, as `notification_settings` is (decision 1's
 * exceptions): only a message's author read from our rows, or the
 * session's user, reaches it, and it answers a yes or a no. The hourly
 * sweep deletes rows whose window ended over an hour ago
 * ({@link pruneLinkPreviewUserReads}). It acts on every person, which a
 * test of another file cannot notice: a window that ended reads the same
 * as no row.
 */

/** What a fetch is for: a message's page, or a picture a reader asked for. */
export type LinkPreviewUserFetch = "page" | "picture";

/** A limit: how many fetches per window. */
export interface LinkPreviewUserLimit {
  readonly limit: number;
  readonly windowSeconds: number;
}

/** The largest count kept: a loop that ignores refusals never overflows the column. */
const takenCap = 1_000_000;

/**
 * Counts one fetch of `kind` for `userId` and answers whether it may go:
 * one statement. A window that ended starts again at this fetch.
 */
export const admitLinkPreviewUserFetch = (
  userId: string,
  kind: LinkPreviewUserFetch,
  rule: LinkPreviewUserLimit,
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const ended = sql`row.window_started_at <= now() - make_interval(secs => ${rule.windowSeconds})`;
    const [row] = yield* drizzle
      .execute<{ readonly taken: number }>(
        sql`insert into ${linkPreviewUserReads} as row (user_id, kind, window_started_at, taken)
          values (${userId}, ${kind}, now(), 1)
          on conflict (user_id, kind) do update set
            window_started_at = case when ${ended} then now() else row.window_started_at end,
            taken = case when ${ended} then 1 else least(row.taken + 1, ${takenCap}) end
          returning taken`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return row !== undefined && row.taken <= rule.limit;
  }).pipe(Effect.withSpan("admitLinkPreviewUserFetch"));

/** How many rows one prune deletes at most. */
const prunePerRun = 10_000;

/**
 * Deletes the counts whose window started over an hour ago (every window
 * is minutes long), at most {@link prunePerRun}; answers how many. One
 * statement through `link_preview_user_reads_window_idx`.
 */
export const pruneLinkPreviewUserReads = (): Effect.Effect<number, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .execute<{ readonly removed: number }>(
        sql`with removed as (
            delete from ${linkPreviewUserReads}
            where ctid in (
              select ctid from ${linkPreviewUserReads}
              where window_started_at < now() - interval '1 hour'
              limit ${prunePerRun}
            )
            returning 1
          )
          select count(*)::int as removed from removed`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return row?.removed ?? 0;
  }).pipe(Effect.withSpan("pruneLinkPreviewUserReads"));

/** For tests: moves `userId`'s window of `kind` back by `seconds`. */
export const ageLinkPreviewUserReadsForTests = (
  userId: string,
  kind: LinkPreviewUserFetch,
  seconds: number,
) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .execute(
        sql`update ${linkPreviewUserReads}
          set window_started_at = window_started_at - make_interval(secs => ${seconds})
          where user_id = ${userId} and kind = ${kind}`,
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

/** For tests: whether `userId` has a count of `kind`. */
export const hasLinkPreviewUserReadsForTests = (userId: string, kind: LinkPreviewUserFetch) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .execute<{ readonly found: number }>(
        sql`select 1 as found from ${linkPreviewUserReads} where user_id = ${userId} and kind = ${kind}`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.length > 0;
  });
