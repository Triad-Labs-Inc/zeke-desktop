import { and, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { type DatabaseError, type Transaction, toDatabaseError } from "./Database.ts";
import { spacePublishes } from "./schema.ts";

/**
 * Drops the unfinished publishes (`spacePublishes.ts`) of a Space, of a
 * person, or of a person in one Space, inside a write that takes them
 * away, and answers their doc ids: each one's room may already hold a
 * seeded state that no doc will ever take, so the caller wipes it
 * (`DocRooms.docDeleted`). Finished publishes are left alone: their doc
 * is a real one, kept or deleted on its own. Run under the Space's lock
 * (or the member's), as every publish write is.
 */
export const dropUnfinishedPublishesLocked = (
  tx: Transaction,
  scope: {
    readonly workspaceId: string;
    readonly spaceId?: string;
    readonly userId?: string;
  },
): Effect.Effect<ReadonlyArray<string>, DatabaseError> =>
  tx
    .delete(spacePublishes)
    .where(
      and(
        eq(spacePublishes.workspaceId, scope.workspaceId),
        scope.spaceId === undefined ? undefined : eq(spacePublishes.spaceId, scope.spaceId),
        scope.userId === undefined ? undefined : eq(spacePublishes.userId, scope.userId),
        isNull(spacePublishes.finishedAt),
      ),
    )
    .returning({ docId: spacePublishes.docId })
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => rows.map((row) => row.docId).toSorted()),
    );
