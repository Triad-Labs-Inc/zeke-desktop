import {
  type Database,
  deleteExpiredMessages,
  type ExpiredMessagesDeleted,
  type FileObjects,
  listRetentionDueChannels,
  type RetentionPlace,
} from "@zeke/db";
import { Clock, Effect } from "effect";
import { deleteFileObjects } from "./files/fileRemoval.ts";
import type { FileStore } from "./FileStore.ts";
import type { MessageFiles } from "./MessageFiles.ts";
import type { Rooms } from "./Rooms.ts";
import { makeSweepBudget, type SweepBudget } from "./sweepBudget.ts";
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
 * Calls to other services come from the hourly run's shared budget
 * (`sweepBudget.ts`), after the files sweep took its part. Each batch
 * needs one notice: the run takes a batch only while
 * {@link retentionNoticesPerRun} and the budget still allow one, so it
 * never deletes without telling, and stops with work left for the next
 * hour instead (choosing this over deleting on untold: fewer calls a run,
 * and the cost of a long first shortening spread over more hours). The
 * bytes of a batch's files are deleted only from what the budget has left
 * beyond the notices still allowed. A notice that fails is logged and the
 * sweep goes on (`tellRetentionDeleted` per batch, its failure caught): a
 * notice can be lost anyway, and every app reads the channel's latest
 * change again at its next live check or open (`reloadAll`, the
 * catch-up's `latestChange`), which brings the tombstones through
 * `?changedAfter=`.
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

/**
 * The most notices one run sends, one per batch (so at most this many
 * batches, 20,000 messages, an hour), from the run's shared budget.
 */
export const retentionNoticesPerRun = 100;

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
  /** Notices that failed (each logged); the apps catch up at their next check. */
  readonly noticesFailed: number;
}

/** The sweep, given the store and the message files' rows; `Rooms` comes from the caller. */
export type RetentionSweep = (
  store: FileStore["Service"],
  files: MessageFiles["Service"],
  /** The hourly run's shared budget; a run alone has one of its own. */
  budget?: SweepBudget,
) => Effect.Effect<RetentionSweepCounts, never, Rooms>;

/** For a server without a database: nothing to sweep. */
export const noRetentionSweep: RetentionSweep = () =>
  Effect.succeed({
    deleted: 0,
    batches: 0,
    filesForgotten: 0,
    workLeft: false,
    failed: false,
    noticesFailed: 0,
  });

/**
 * The sweep over `database`. `scope.onlyWorkspaceIds` keeps it to those
 * workspaces, for tests, which share one database (`sweepOnly`).
 */
export const makeRetentionSweep =
  (
    database: Database["Service"],
    scope: { readonly onlyWorkspaceIds?: ReadonlyArray<string> } = {},
  ): RetentionSweep =>
  (store, files, budget = makeSweepBudget(retentionStoreCalls + retentionNoticesPerRun)) =>
    Effect.gen(function* () {
      const run = runOn(database);
      const deadline = (yield* Clock.currentTimeMillis) + retentionSweepMillis;
      let storeCallsLeft = retentionStoreCalls;
      let noticesLeft = retentionNoticesPerRun;
      let deleted = 0;
      let batches = 0;
      let filesForgotten = 0;
      let noticesFailed = 0;
      let workLeft = false;

      /** Whether the run may still take a batch: one notice must be left for it. */
      const mayTell = () => noticesLeft > 0 && budget.left() > 0;

      /** Tells the channel's room of a batch; a failure is logged, never stops the run. */
      const tell = (place: RetentionPlace, batch: ExpiredMessagesDeleted & { change: number }) =>
        Effect.suspend(() => {
          noticesLeft -= 1;
          budget.spend(1);
          return tellRetentionDeleted(place, batch);
        }).pipe(
          Effect.catchCause(() =>
            Effect.sync(() => {
              noticesFailed += 1;
            }).pipe(
              Effect.andThen(
                Effect.logWarning(
                  "Telling a room about expired messages failed; its apps catch up at their next check.",
                ),
              ),
            ),
          ),
        );

      /**
       * Deletes the bytes of `objects` while the run's store calls allow,
       * keeping the notices still allowed out of the shared budget, then
       * forgets their rows.
       */
      const removeBytes = (objects: ReadonlyArray<FileObjects>) =>
        Effect.gen(function* () {
          const worst = objects.length * 2;
          if (
            objects.length === 0 ||
            storeCallsLeft < worst ||
            budget.left() - noticesLeft < worst
          ) {
            return;
          }
          const done = yield* deleteFileObjects(store, files, objects);
          storeCallsLeft -= done.storeCalls;
          budget.spend(done.storeCalls);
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
            if ((yield* Clock.currentTimeMillis) >= deadline || !mayTell()) {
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
            yield* tell(place, { ...batch, change: batch.change });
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
      const counts: RetentionSweepCounts = {
        deleted,
        batches,
        filesForgotten,
        workLeft,
        failed,
        noticesFailed,
      };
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
