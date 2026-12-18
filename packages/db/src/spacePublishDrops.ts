import { and, eq, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type DatabaseError, type Transaction, toDatabaseError, uuidArray } from "./Database.ts";
import { docImages, spacePublishes } from "./schema.ts";

/**
 * Marks the images staged for the unfinished publishes `docIds`
 * (`stageSpacePublishImage`) `removing`, in id order: they stop counting
 * toward the workspace's pool at once, and the images' sweep deletes their
 * bytes (`DocMedia.sweep`). Run before the publish rows are deleted: the
 * delete clears their `publish_doc_id`. Images already moved to a doc are
 * left alone.
 */
export const markStagedImagesRemovingLocked = (
  tx: Transaction,
  docIds: ReadonlyArray<string>,
): Effect.Effect<void, DatabaseError> =>
  docIds.length === 0
    ? Effect.void
    : tx
        .execute(
          sql`with locked as materialized (
                select id from ${docImages}
                where publish_doc_id = any(${uuidArray(docIds)})
                  and doc_id is null and status <> 'removing'
                order by id
                for update
              )
              update ${docImages} as image
              set status = 'removing', removing_at = now()
              from locked
              where image.id = locked.id`,
        )
        .pipe(Effect.asVoid, Effect.mapError(toDatabaseError));

/**
 * Drops the unfinished publishes of `docIds` that `tx` already holds
 * locked: their staged images first ({@link markStagedImagesRemovingLocked}),
 * then the rows. Answers the doc ids, sorted.
 */
export const dropLockedPublishes = (
  tx: Transaction,
  docIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<string>, DatabaseError> =>
  Effect.gen(function* () {
    if (docIds.length === 0) {
      return [];
    }
    yield* markStagedImagesRemovingLocked(tx, docIds);
    yield* tx
      .delete(spacePublishes)
      .where(
        and(
          sql`${spacePublishes.docId} = any(${uuidArray(docIds)})`,
          isNull(spacePublishes.finishedAt),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return docIds.toSorted();
  });

/**
 * Drops the unfinished publishes (`spacePublishes.ts`) of a Space, of a
 * person, or of a person in one Space, inside a write that takes them
 * away, and answers their doc ids: each one's room may already hold a
 * seeded state that no doc will ever take, so the caller wipes it
 * (`DocRooms.docDeleted`). Their staged images turn `removing`.
 * Finished publishes are left alone: their doc is a real one, kept or
 * deleted on its own. Run under the Space's lock (or the member's), as
 * every publish write is.
 */
export const dropUnfinishedPublishesLocked = (
  tx: Transaction,
  scope: {
    readonly workspaceId: string;
    readonly spaceId?: string;
    readonly userId?: string;
  },
): Effect.Effect<ReadonlyArray<string>, DatabaseError> =>
  Effect.gen(function* () {
    const rows = yield* tx
      .select({ docId: spacePublishes.docId })
      .from(spacePublishes)
      .where(
        and(
          eq(spacePublishes.workspaceId, scope.workspaceId),
          scope.spaceId === undefined ? undefined : eq(spacePublishes.spaceId, scope.spaceId),
          scope.userId === undefined ? undefined : eq(spacePublishes.userId, scope.userId),
          isNull(spacePublishes.finishedAt),
        ),
      )
      .for("update")
      .pipe(Effect.mapError(toDatabaseError));
    return yield* dropLockedPublishes(
      tx,
      rows.map((row) => row.docId),
    );
  });
