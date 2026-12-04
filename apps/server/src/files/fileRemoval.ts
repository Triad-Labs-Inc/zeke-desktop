import type { FileObjects, SweepScope } from "@zeke/db";
import { Clock, Effect } from "effect";
import { fileKeys, FileStore, storeMaxKeysPerRemove } from "../FileStore.ts";
import { MessageFiles } from "../MessageFiles.ts";
import { Rooms } from "../Rooms.ts";
import { makeSweepBudget, type SweepBudget } from "../sweepBudget.ts";

/**
 * Removing the bytes of message files, after their rows were marked
 * `removing` (`@zeke/db`'s `messageFiles.ts` says the order that keeps
 * every stored byte under a row), and the hourly sweep that finishes what
 * any removal left half done.
 *
 * Nothing here logs a key, an id or a name: fixed sentences and counts
 * only.
 */

/** How many rows each batch of a sweep step takes, oldest first. */
export const sweepBatchSize = 100;

/**
 * How long each of the sweep's three steps may go on taking batches: 10
 * seconds of wall time, so a run lasts about 30 seconds at most. A
 * scheduled run may last far longer (Cloudflare's limits, as recalled and
 * not checked again when this was written: 15 minutes of wall time for a
 * Cron Trigger, 30 seconds of CPU time by default); the run spends its
 * time waiting on Postgres and R2, not on the CPU.
 */
export const sweepStepMillis = 10_000;

/**
 * The most calls to the store one run makes, taken from the hourly run's
 * shared budget (`sweepBudget.ts`), so the run stays well inside a Worker
 * invocation's subrequest limit and the retention sweep after it keeps
 * the rest. A batch is taken only while a whole batch's worst case still
 * fits: one abort per row and its removal calls.
 */
export const sweepStoreCalls = 800;

/** When the sweep runs: every hour, at 23 minutes past (a Workers Cron Trigger). */
export const sweepSchedule = "23 * * * *";

/** Every key a file can have makes one removal hold this many files at most. */
const filesPerRemove = Math.floor(storeMaxKeysPerRemove / fileKeys("w", "f").all.length);

/** The store calls {@link deleteFileObjects} makes at most for `count` files. */
const worstStoreCallsOf = (count: number) => count + Math.ceil(count / filesPerRemove);

/** What {@link deleteFileObjects} did. */
export interface FileObjectsDeleted {
  /** The ids whose bytes are now gone: their rows may be forgotten. */
  readonly deleted: ReadonlyArray<string>;
  /** How many calls it made to the store. */
  readonly storeCalls: number;
}

/**
 * Deletes from the store what `objects` may hold: aborts each unfinished
 * upload, then forgets those upload ids on the rows so no later removal
 * aborts them again, then deletes every key of the files, in calls of at
 * most {@link storeMaxKeysPerRemove} keys. A failed abort is ignored: the
 * file key is deleted below, and the bucket's lifecycle rule aborts an
 * upload left unfinished after a day. Answers the ids whose bytes are now
 * gone (those of every removal call that succeeded), so no row is
 * forgotten while its bytes may remain.
 */
export const deleteFileObjects = (
  store: FileStore["Service"],
  files: MessageFiles["Service"],
  objects: ReadonlyArray<FileObjects>,
) =>
  Effect.gen(function* () {
    if (objects.length === 0) {
      return { deleted: [], storeCalls: 0 } satisfies FileObjectsDeleted;
    }
    const unfinished = objects.flatMap(({ workspaceId, fileId, uploadId }) =>
      uploadId === null ? [] : [{ fileId, key: fileKeys(workspaceId, fileId).file, uploadId }],
    );
    const aborted = yield* Effect.forEach(
      unfinished,
      (upload) =>
        store.abortUpload(upload).pipe(
          Effect.as([upload.fileId]),
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
        ),
      { concurrency: 10 },
    );
    yield* files.forgetUploadIds(aborted.flat()).pipe(Effect.ignore);
    const chunks: Array<ReadonlyArray<FileObjects>> = [];
    for (let start = 0; start < objects.length; start += filesPerRemove) {
      chunks.push(objects.slice(start, start + filesPerRemove));
    }
    const deleted = yield* Effect.forEach(chunks, (chunk) =>
      store.remove(chunk.flatMap((object) => fileKeys(object.workspaceId, object.fileId).all)).pipe(
        Effect.as(chunk.map((object) => object.fileId)),
        Effect.catchTag("FileStoreUnavailable", () => Effect.succeed<ReadonlyArray<string>>([])),
      ),
    );
    return {
      deleted: deleted.flat(),
      storeCalls: unfinished.length + chunks.length,
    } satisfies FileObjectsDeleted;
  });

/**
 * After a message's delete committed: deletes its files' bytes and then
 * their rows, in the background (`Rooms.inBackground`, the request's
 * `waitUntil`), so the delete is neither delayed nor failed by it. A
 * failure is logged as a fixed sentence; the sweep finishes the removal.
 * The work gets only the two services it uses, never the request's
 * context.
 */
export const removeFilesInBackground = (objects: ReadonlyArray<FileObjects>) =>
  Effect.gen(function* () {
    if (objects.length === 0) {
      return;
    }
    const store = yield* FileStore;
    const files = yield* MessageFiles;
    const rooms = yield* Rooms;
    yield* rooms.inBackground(
      deleteFileObjects(store, files, objects).pipe(
        Effect.flatMap(({ deleted }) => files.forget(deleted)),
        Effect.asVoid,
        Effect.catchCause(() =>
          Effect.logWarning("Removing a deleted message's files failed; the sweep will."),
        ),
      ),
    );
  });

/**
 * After unsent uploads were marked `removing` by a request: deletes their
 * bytes in the background, so the answer does not wait for the store.
 * Their rows wait out the removal grace, and the sweep deletes the bytes
 * once more and forgets them; it also finishes a removal that failed here.
 */
export const removeUnsentInBackground = (objects: ReadonlyArray<FileObjects>) =>
  Effect.gen(function* () {
    if (objects.length === 0) {
      return;
    }
    const store = yield* FileStore;
    const files = yield* MessageFiles;
    const rooms = yield* Rooms;
    yield* rooms.inBackground(
      deleteFileObjects(store, files, objects).pipe(
        Effect.asVoid,
        Effect.catchCause(() =>
          Effect.logWarning("Removing unsent uploads' bytes failed; the sweep will."),
        ),
      ),
    );
  });

/** What one run of the sweep did: counts only. */
export interface SweepCounts {
  /** Unsent uploads a day old marked `removing` (rows marked, not bytes deleted). */
  readonly unsentRemoved: number;
  /** Files of messages a Worker from before files deleted, marked `removing`. */
  readonly ofDeletedRemoved: number;
  /** Rows forgotten after their bytes were deleted. */
  readonly forgotten: number;
  /** Steps that failed (each logged); the next run tries them again. */
  readonly failedSteps: number;
  /** Whether a step stopped at its time or the run's store calls with work left. */
  readonly workLeft: boolean;
}

/**
 * The sweep, run hourly from a Cron Trigger (`Server.ts`), idempotent and
 * bounded. Each step takes batches of {@link sweepBatchSize} rows, oldest
 * first through its own index, until a batch comes back short (nothing
 * left), its {@link sweepStepMillis} have passed, or the run's
 * {@link sweepStoreCalls} (within the hourly run's shared budget) could
 * not hold another batch.
 *
 * 1. Uploads never sent, a day old: marked `removing`, their unfinished
 *    uploads aborted and their bytes deleted. Their rows stay through the
 *    removal grace (step 3 of a later run forgets them).
 * 2. The files of messages a Worker from before files deleted (after a
 *    rollback), which it left `ready`: marked `removing`, their bytes
 *    deleted and their rows forgotten, as for a delete now. This
 *    keeps every stored byte under a shown message's row across a rollback.
 *    Then, in a step of its own, one batch a run: Slack's copied files
 *    that Worker left `ready` on a message it deleted from Slack in the
 *    last days (its count at 0, so step 2 cannot see them).
 * 3. Rows `removing` for longer than the grace: their bytes deleted once
 *    more (a writer that checked the row before it was marked may have
 *    stored something since), then the rows forgotten. This also finishes
 *    a sent file whose background removal failed or was lost.
 *
 * Each step's failure is caught and logged on its own, so one failing
 * never skips the others (step 3 is the one that finishes every
 * removal). It logs one fixed sentence with counts, and another when it
 * stopped with work left. `scope` is for tests only.
 */
export const sweepFiles = (
  store: FileStore["Service"],
  files: MessageFiles["Service"],
  scope?: SweepScope,
  /** The hourly run's shared budget; a run alone has one of its own. */
  budget: SweepBudget = makeSweepBudget(sweepStoreCalls),
) =>
  Effect.gen(function* () {
    // Its own cap within the run's budget: whatever the run has left, at
    // most `sweepStoreCalls`.
    let storeCallsLeft = Math.min(sweepStoreCalls, budget.left());
    let workLeft = false;
    let failedSteps = 0;

    /**
     * Runs `batch` until it answers `false` (a short batch: nothing left),
     * its time is up, or no worst-case batch fits the store calls left.
     * Answers how many rows it handled; a failure is logged and ends the step.
     */
    const runStep = (batch: Effect.Effect<boolean, unknown>) =>
      Effect.gen(function* () {
        const deadline = (yield* Clock.currentTimeMillis) + sweepStepMillis;
        for (;;) {
          if (storeCallsLeft < worstStoreCallsOf(sweepBatchSize)) {
            workLeft = true;
            return;
          }
          if (!(yield* batch)) {
            return;
          }
          if ((yield* Clock.currentTimeMillis) >= deadline) {
            workLeft = true;
            return;
          }
        }
      }).pipe(
        Effect.catchCause(() =>
          Effect.sync(() => {
            failedSteps += 1;
          }).pipe(
            Effect.andThen(
              Effect.logWarning(
                "A step of the message files sweep failed; the next run tries again.",
              ),
            ),
          ),
        ),
      );

    const deleteBytes = (objects: ReadonlyArray<FileObjects>) =>
      deleteFileObjects(store, files, objects).pipe(
        Effect.tap(({ storeCalls }) =>
          Effect.sync(() => {
            storeCallsLeft -= storeCalls;
            budget.spend(storeCalls);
          }),
        ),
        Effect.map(({ deleted }) => deleted),
      );

    let unsentRemoved = 0;
    yield* runStep(
      Effect.gen(function* () {
        const marked = yield* files.markUnsentRemoving(sweepBatchSize, scope);
        unsentRemoved += marked.length;
        yield* deleteBytes(marked);
        return marked.length === sweepBatchSize;
      }),
    );

    let ofDeletedRemoved = 0;
    let forgotten = 0;
    yield* runStep(
      Effect.gen(function* () {
        const ofDeleted = yield* files.markOfDeletedRemoving(sweepBatchSize, scope);
        ofDeletedRemoved += ofDeleted.files.length;
        forgotten += yield* files.forget(yield* deleteBytes(ofDeleted.files));
        return ofDeleted.messages === sweepBatchSize;
      }),
    );

    // Its own statement and its own step, one batch a run: it never fails
    // or holds up the step above.
    yield* runStep(
      Effect.gen(function* () {
        const copies = yield* files.markSlackCopiesRemoving(sweepBatchSize, scope);
        ofDeletedRemoved += copies.length;
        forgotten += yield* files.forget(yield* deleteBytes(copies));
        return false;
      }),
    );

    yield* runStep(
      Effect.gen(function* () {
        const toForget = yield* files.listToForget(sweepBatchSize, scope);
        const forgottenNow = yield* files.forget(yield* deleteBytes(toForget));
        forgotten += forgottenNow;
        // Rows left (their bytes could not be deleted) would be listed
        // again at once: the next run tries them.
        return toForget.length === sweepBatchSize && forgottenNow === toForget.length;
      }),
    );

    const counts: SweepCounts = {
      unsentRemoved,
      ofDeletedRemoved,
      forgotten,
      failedSteps,
      workLeft,
    };
    yield* Effect.logInfo("The message files sweep ran.").pipe(Effect.annotateLogs({ ...counts }));
    if (workLeft) {
      yield* Effect.logWarning(
        "The message files sweep stopped with work left; the next run goes on.",
      ).pipe(Effect.annotateLogs({ ...counts }));
    }
    return counts;
  });
