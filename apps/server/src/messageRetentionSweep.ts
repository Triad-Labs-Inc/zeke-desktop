import {
  type Database,
  deleteExpiredMessages,
  type FileObjects,
  listRetentionDueChannels,
} from "@zeke/db";
import { Clock, Effect } from "effect";
import { deleteFileObjects } from "./files/fileRemoval.ts";
import type { FileStore } from "./FileStore.ts";
import type { MessageFiles } from "./MessageFiles.ts";
import type { Rooms } from "./Rooms.ts";
import { tellRetentionDeleted } from "./tellRooms.ts";
import { runOn } from "./Workspaces.ts";

/**
 * The "Keep messages" sweep (`@zeke/db`'s `messageRetention.ts` says the
 * rules), run hourly from the Cron Trigger apart from the other sweeps
 * (`Server.ts`, `hourlySweeps.ts`).
 *
 * Each round lists the channels with a message past their cutoff, least
 * recently swept first, and deletes one batch of {@link retentionBatchSize}
 * messages in each, oldest first, so one channel with a long history never
 * holds up the others: a channel with more to do was stamped by its batch
 * and comes back at the end of the next round. Rounds go on until nothing
 * is due or {@link retentionSweepMillis} have passed; the next hour goes on
 * where this one stopped.
 *
 * After each batch: one quiet `MessagesChanged` for the channel
 * (`tellRetentionDeleted`), and its files' bytes deleted from the store,
 * within {@link retentionStoreCalls} a run; files whose bytes are left
 * stay `removing`, and the files sweep deletes them after its grace. The
 * storage pool stopped counting them when they were marked. Nothing is
 * written to Slack.
 *
 * What it costs the apps: each batch is one notice to the channel's room;
 * an app with the channel on screen reads its `?changedAfter=` page (at
 * most `messageChangesMaxLimit` rows a page, so a batch of 200 is one
 * page), an app with the channel cached catches it up into the cache in
 * its own pass (`cachedPassDelayMillis`), and apps whose read position is
 * before the largest counted sequence ask for fresh counts once.
 *
 * It logs fixed sentences and counts only, never an id.
 */

/** How many messages one batch deletes in one channel, in one transaction. */
export const retentionBatchSize = 200;

/** How many due channels each round lists. */
export const retentionChannelsPerRound = 50;

/**
 * How long one run goes on taking batches: 20 seconds of wall time, the
 * run spending it waiting on Postgres and the store (a Cron Trigger has
 * minutes of wall time).
 */
export const retentionSweepMillis = 20_000;

/**
 * The most calls to the store one run makes for the deleted files' bytes,
 * well inside a Worker invocation's subrequest limit beside the rooms'
 * notices and the database's calls.
 */
export const retentionStoreCalls = 300;

/** What one run did: counts only. */
export interface RetentionSweepCounts {
  /** Messages turned into tombstones. */
  readonly deleted: number;
  /** Channels a batch deleted something in (a channel counts once per batch). */
  readonly batches: number;
  /** Files whose rows were forgotten after their bytes were deleted. */
  readonly filesForgotten: number;
  /** Whether it stopped at its time with channels still due. */
  readonly workLeft: boolean;
  /** Whether a database call failed (logged); the next run tries again. */
  readonly failed: boolean;
}

/** The sweep, given the store and the message files' rows; `Rooms` comes from the caller. */
export type RetentionSweep = (
  store: FileStore["Service"],
  files: MessageFiles["Service"],
) => Effect.Effect<RetentionSweepCounts, never, Rooms>;

/** For a server without a database: nothing to sweep. */
export const noRetentionSweep: RetentionSweep = () =>
  Effect.succeed({ deleted: 0, batches: 0, filesForgotten: 0, workLeft: false, failed: false });

/**
 * The sweep over `database`. `scope.onlyWorkspaceIds` keeps it to those
 * workspaces, for tests, which share one database (`sweepOnly`).
 */
export const makeRetentionSweep =
  (
    database: Database["Service"],
    scope: { readonly onlyWorkspaceIds?: ReadonlyArray<string> } = {},
  ): RetentionSweep =>
  (store, files) =>
    Effect.gen(function* () {
      const run = runOn(database);
      const deadline = (yield* Clock.currentTimeMillis) + retentionSweepMillis;
      let storeCallsLeft = retentionStoreCalls;
      let deleted = 0;
      let batches = 0;
      let filesForgotten = 0;
      let workLeft = false;

      /** Deletes the bytes of `objects` while the run's store calls allow, then forgets their rows. */
      const removeBytes = (objects: ReadonlyArray<FileObjects>) =>
        Effect.gen(function* () {
          if (objects.length === 0 || storeCallsLeft < objects.length * 2) {
            return;
          }
          const done = yield* deleteFileObjects(store, files, objects);
          storeCallsLeft -= done.storeCalls;
          filesForgotten += yield* files.forget(done.deleted);
        }).pipe(
          // Their rows stay `removing`: the files sweep finishes them.
          Effect.catchCause(() =>
            Effect.logWarning("Removing expired messages' files failed; the files sweep will."),
          ),
        );

      const rounds = Effect.gen(function* () {
        for (;;) {
          const places = yield* run(listRetentionDueChannels(retentionChannelsPerRound, scope));
          if (places.length === 0) {
            return;
          }
          let deletedThisRound = 0;
          for (const place of places) {
            if ((yield* Clock.currentTimeMillis) >= deadline) {
              workLeft = true;
              return;
            }
            const batch = yield* run(deleteExpiredMessages(place, retentionBatchSize));
            if (batch.deleted === 0 || batch.change === null) {
              continue;
            }
            deleted += batch.deleted;
            deletedThisRound += batch.deleted;
            batches += 1;
            yield* tellRetentionDeleted(place, { ...batch, change: batch.change });
            yield* removeBytes(batch.removedFiles);
          }
          if (deletedThisRound === 0) {
            // Listed as due, yet nothing went (a choice changed between the
            // list and the lock): the next run looks again.
            return;
          }
        }
      });

      const failed = yield* rounds.pipe(
        Effect.as(false),
        Effect.catchCause(() =>
          Effect.logWarning(
            "A step of the message retention sweep failed; the next run goes on.",
          ).pipe(Effect.as(true)),
        ),
      );
      const counts: RetentionSweepCounts = { deleted, batches, filesForgotten, workLeft, failed };
      yield* Effect.logInfo("The message retention sweep ran.").pipe(
        Effect.annotateLogs({ ...counts }),
      );
      if (workLeft) {
        yield* Effect.logWarning(
          "The message retention sweep stopped with work left; the next run goes on.",
        ).pipe(Effect.annotateLogs({ ...counts }));
      }
      return counts;
    });
