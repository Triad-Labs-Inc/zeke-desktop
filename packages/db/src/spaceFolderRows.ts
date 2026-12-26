import { and, asc, eq, inArray, type SQL } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { type Transaction, toDatabaseError } from "./Database.ts";
import { spaceFolders, spaceMembers } from "./schema.ts";

/** Reading Space folders, for `spaces.ts` and `spaceFolders.ts`. */

/** A folder in a Space, as everyone in the Space sees it. */
export interface SpaceFolder {
  readonly id: string;
  readonly name: string;
  /** Its key among the documents and folders at the Space's top (`placeOrder.ts`). */
  readonly position: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export const spaceFolderColumns = {
  id: spaceFolders.id,
  name: spaceFolders.name,
  position: spaceFolders.position,
  createdAt: spaceFolders.createdAt,
  updatedAt: spaceFolders.updatedAt,
};

type Db = EffectPgDatabase | Transaction;

const selectFolders = (db: Db, workspaceId: string, where: SQL) =>
  db
    .select({ spaceId: spaceFolders.spaceId, folder: spaceFolderColumns })
    .from(spaceFolders)
    .where(and(eq(spaceFolders.workspaceId, workspaceId), where))
    .orderBy(asc(spaceFolders.name), asc(spaceFolders.id))
    .pipe(Effect.mapError(toDatabaseError));

/** The folders of one Space, by name. */
export const readSpaceFolders = (db: Db, workspaceId: string, spaceId: string) =>
  Effect.map(selectFolders(db, workspaceId, eq(spaceFolders.spaceId, spaceId)), (rows) =>
    rows.map((row) => row.folder),
  );

/** The folders of every Space `userId` is in, by name, by Space id. */
export const readFoldersOfSpacesOf = (db: Db, workspaceId: string, userId: string) =>
  Effect.map(
    selectFolders(
      db,
      workspaceId,
      inArray(
        spaceFolders.spaceId,
        db
          .select({ spaceId: spaceMembers.spaceId })
          .from(spaceMembers)
          .where(and(eq(spaceMembers.workspaceId, workspaceId), eq(spaceMembers.userId, userId))),
      ),
    ),
    (rows): ReadonlyMap<string, ReadonlyArray<SpaceFolder>> =>
      new Map(
        [...Map.groupBy(rows, (row) => row.spaceId)].map(([spaceId, ofSpace]) => [
          spaceId,
          ofSpace.map((row) => row.folder),
        ]),
      ),
  );
