import type { FileObjects } from "@zeke/db";
import { Effect } from "effect";
import { fileKeys, FileStore } from "../FileStore.ts";
import { MessageFiles } from "../MessageFiles.ts";
import { Rooms } from "../Rooms.ts";

/**
 * Removing the bytes of message files, after their rows were marked
 * `removing` (`@zeke/db`'s `messageFiles.ts` says the order that keeps
 * every stored byte under a row), and the hourly sweep that finishes what
 * any removal left half done.
 *
 * Nothing here logs a key, an id or a name: fixed sentences and counts
 * only.
 */

/** How many rows each step of the sweep takes per run, oldest first. */
export const sweepBatchSize = 100;

/** When the sweep runs: every hour, at 23 minutes past (a Workers Cron Trigger). */
export const sweepSchedule = "23 * * * *";

/**
 * Deletes from the store what `objects` may hold: aborts each unfinished
 * upload (one already finished or gone fails, which is fine: its file key
 * is deleted below), then deletes every file and preview key in one call.
 * Answers the ids whose bytes are now gone: all of them, or none when the
 * delete failed, so no row is forgotten while its bytes may remain.
 */
export const deleteFileObjects = (
  store: FileStore["Service"],
  objects: ReadonlyArray<FileObjects>,
) =>
  Effect.gen(function* () {
    if (objects.length === 0) {
      return [];
    }
    yield* Effect.forEach(
      objects.filter((object) => object.uploadId !== null),
      (object) =>
        store
          .abortUpload({
            key: fileKeys(object.workspaceId, object.fileId).file,
            uploadId: object.uploadId ?? "",
          })
          .pipe(Effect.ignore),
      { concurrency: 10, discard: true },
    );
    const keys = objects.flatMap((object) => {
      const { file, preview } = fileKeys(object.workspaceId, object.fileId);
      return [file, preview];
    });
    return yield* store.remove(keys).pipe(
      Effect.as(objects.map((object) => object.fileId)),
      Effect.catchTag("FileStoreUnavailable", () => Effect.succeed([])),
    );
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
      deleteFileObjects(store, objects).pipe(
        Effect.flatMap((deleted) => files.forget(deleted)),
        Effect.asVoid,
        Effect.catchCause(() =>
          Effect.logWarning("Removing a deleted message's files failed; the sweep will."),
        ),
      ),
    );
  });

/**
 * The sweep, run hourly from a Cron Trigger (`Server.ts`), idempotent and
 * bounded: each step takes at most {@link sweepBatchSize} rows, oldest
 * first, through its own index.
 *
 * 1. Uploads never sent, a day old: marked `removing`, their unfinished
 *    uploads aborted and their bytes deleted. Their rows stay through the
 *    removal grace (step 3 of a later run forgets them).
 * 2. The files of messages a Worker from before files deleted (after a
 *    rollback), which it left `ready`: marked `removing`, their bytes
 *    deleted and their rows forgotten at once, as for a delete now. This
 *    keeps every stored byte under a shown message's row across a rollback.
 * 3. Rows `removing` for longer than the grace: their bytes deleted once
 *    more (a writer that checked the row before it was marked may have
 *    stored something since), then the rows forgotten. This also finishes
 *    a sent file whose background removal failed or was lost.
 *
 * A step that fails is logged and the next run tries again. It logs one
 * fixed sentence with counts.
 */
export const sweepFiles = (store: FileStore["Service"], files: MessageFiles["Service"]) =>
  Effect.gen(function* () {
    const marked = yield* files.markUnsentRemoving(sweepBatchSize);
    yield* deleteFileObjects(store, marked);
    const ofDeleted = yield* files.markOfDeletedRemoving(sweepBatchSize);
    const ofDeletedForgotten = yield* files.forget(yield* deleteFileObjects(store, ofDeleted));
    const toForget = yield* files.listToForget(sweepBatchSize);
    const deleted = yield* deleteFileObjects(store, toForget);
    const forgotten = ofDeletedForgotten + (yield* files.forget(deleted));
    const counts = {
      unsentRemoved: marked.length,
      ofDeletedRemoved: ofDeleted.length,
      forgotten,
    };
    yield* Effect.logInfo("The message files sweep ran.").pipe(Effect.annotateLogs(counts));
    return counts;
  }).pipe(
    Effect.catchCause(() =>
      Effect.logWarning("The message files sweep failed; the next run tries again.").pipe(
        Effect.as({ unsentRemoved: 0, ofDeletedRemoved: 0, forgotten: 0 }),
      ),
    ),
  );
