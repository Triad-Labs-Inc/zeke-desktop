import { type OrderChange, type Ordered, type OrderedRef, placeAfter } from "@zeke/shared/docOrder";
import { and, eq, isNull, type SQL, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  DatabaseError,
  drizzleOf,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { docFolders, docs, spaceFolders } from "./schema.ts";

/**
 * Reading and writing the order of one place of docs and folders. The order
 * itself, and which keys a drop changes, is `docOrder.ts` in
 * `@zeke/shared`; who may arrange a place is up to the callers
 * (`arranging.ts` for a drop, and the writes that move a doc into a place).
 *
 * Whoever calls {@link placeItem} holds the lock everyone else who arranges
 * the place waits for: the owner's `workspace_members` row for a person's
 * own place, the `spaces` row `FOR UPDATE` for one in a Space. So two drops
 * take turns, and the second reads the first's keys. A write that takes a
 * doc from one place and puts it in another holds the locks of both, taken
 * before the doc's row: it writes to other docs while it holds that one. A
 * doc may still leave meanwhile (deleted, or moved by a Worker from before
 * the order), so each write names the place again and never gives a key of
 * one place to a doc now in another.
 */

/** A place docs are arranged in: `folderId` is `null` for its top, where its folders are too. */
export type DocPlace = { readonly workspaceId: string; readonly folderId: string | null } & (
  | { readonly kind: "own"; readonly ownerId: string }
  | { readonly kind: "space"; readonly spaceId: string }
);

/** An item of a place: a doc, or one of its folders. */
export type PlacedRef = OrderedRef<"doc" | "folder">;

/**
 * The item, or the one it was to go after, is not in this place (any more):
 * moved or deleted meanwhile, or never there. One error for every case, so
 * an id tells nothing about a doc or folder elsewhere.
 */
export class DocPlaceChanged extends Schema.TaggedError<
  DocPlaceChanged,
  { readonly brand: unique symbol }
>()("DocPlaceChanged", {}) {}

/** How often {@link fromWhereDocIs} starts again: each time, someone moved the doc in between. */
const followMovesMax = 5;

/**
 * Runs `move`, which takes `access`'s doc out of the Space `from` (`null` for
 * none) wherever it goes, and locks that Space before the doc's row. When the
 * doc went to another Space in between, `move` answers `"moved"` having
 * written nothing, and runs again from where the doc is by then: where it was
 * is no part of what the person asked, so the last move wins, as with one
 * lock.
 */
export const fromWhereDocIs = <A, E>(
  access: { readonly workspaceId: string; readonly docId: string; readonly spaceId: string | null },
  move: (from: string | null) => Effect.Effect<A | "moved", E, Database>,
): Effect.Effect<A, E | DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    let from = access.spaceId;
    for (let again = 0; again <= followMovesMax; again += 1) {
      const answer = yield* move(from);
      if (answer !== "moved") {
        return answer;
      }
      const [doc] = yield* drizzle
        .select({ spaceId: docs.spaceId })
        .from(docs)
        .where(and(eq(docs.workspaceId, access.workspaceId), eq(docs.id, access.docId)))
        .pipe(Effect.mapError(toDatabaseError));
      // Deleted meanwhile: `move` answers that itself.
      from = doc?.spaceId ?? null;
    }
    return yield* new DatabaseError({
      reason: "query",
      cause: new Error("The doc kept moving to other Spaces."),
    });
  });

/** The docs of `place`, by an index on its owner, folder or Space. */
export const docsOfPlace = (place: DocPlace): SQL | undefined =>
  place.kind === "own"
    ? and(
        eq(docs.workspaceId, place.workspaceId),
        eq(docs.ownerId, place.ownerId),
        isNull(docs.spaceId),
        place.folderId === null ? isNull(docs.folderId) : eq(docs.folderId, place.folderId),
      )
    : and(
        eq(docs.workspaceId, place.workspaceId),
        eq(docs.spaceId, place.spaceId),
        place.folderId === null
          ? isNull(docs.spaceFolderId)
          : eq(docs.spaceFolderId, place.folderId),
      );

/** The folders at the top of `place`'s person or Space. */
const foldersOf = (place: DocPlace) =>
  place.kind === "own"
    ? {
        table: docFolders,
        where: and(
          eq(docFolders.workspaceId, place.workspaceId),
          eq(docFolders.ownerId, place.ownerId),
        ),
      }
    : {
        table: spaceFolders,
        where: and(
          eq(spaceFolders.workspaceId, place.workspaceId),
          eq(spaceFolders.spaceId, place.spaceId),
        ),
      };

interface OrderRow {
  readonly id: string;
  readonly position: string | null;
  readonly createdAt: Date;
}

const orderedOf =
  <Kind extends string>(kind: Kind) =>
  (row: OrderRow): Ordered & OrderedRef<Kind> => ({
    kind,
    id: row.id,
    position: row.position,
    createdAt: row.createdAt.toISOString(),
  });

/** The docs of a place, as its order reads them. Exported for its plan test only. */
export const placeDocsQuery = (tx: Pick<Transaction, "select">, place: DocPlace) =>
  tx
    .select({ id: docs.id, position: docs.position, createdAt: docs.createdAt })
    .from(docs)
    .where(docsOfPlace(place));

const readPlace = (tx: Transaction, place: DocPlace) =>
  Effect.gen(function* () {
    const placed = (yield* placeDocsQuery(tx, place).pipe(Effect.mapError(toDatabaseError))).map(
      orderedOf<"doc" | "folder">("doc"),
    );
    if (place.folderId !== null) {
      return placed;
    }
    const { table, where } = foldersOf(place);
    const folders = yield* tx
      .select({ id: table.id, position: table.position, createdAt: table.createdAt })
      .from(table)
      .where(where)
      .pipe(Effect.mapError(toDatabaseError));
    return [...placed, ...folders.map(orderedOf<"doc" | "folder">("folder"))];
  });

/** `changes` as rows of one statement, `placed.id` and `placed.position`, in one bound value. */
export const placedRows = (changes: ReadonlyArray<OrderChange>) =>
  sql`jsonb_to_recordset(${JSON.stringify(
    changes.map(({ id, position }) => ({ id, position })),
  )}::jsonb) as placed(id uuid, position text)`;

/** Plain SQL, not Drizzle's `update`, whose `$onUpdate` would move `updated_at`. */
const writeKeys = (tx: Transaction, place: DocPlace, changes: ReadonlyArray<OrderChange>) =>
  Effect.gen(function* () {
    const ofDocs = changes.filter((change) => change.kind === "doc");
    if (ofDocs.length > 0) {
      yield* tx
        .execute(
          sql`update ${docs} set position = placed.position from ${placedRows(ofDocs)}
              where ${docs.id} = placed.id and ${docsOfPlace(place)}`,
        )
        .pipe(Effect.mapError(toDatabaseError));
    }
    const ofFolders = changes.filter((change) => change.kind === "folder");
    if (ofFolders.length > 0) {
      const { table, where } = foldersOf(place);
      yield* tx
        .execute(
          sql`update ${table} set position = placed.position from ${placedRows(ofFolders)}
              where ${table.id} = placed.id and ${where}`,
        )
        .pipe(Effect.mapError(toDatabaseError));
    }
  });

/** Which lists a write of a place changed. */
export interface PlaceChanged {
  readonly docs: boolean;
  readonly folders: boolean;
}

/**
 * Puts `moving` right after `after` in `place`, or on top with `null`: one
 * key, unless its neighbours leave no room or have none yet (`placeAfter`).
 * Fails with {@link DocPlaceChanged} when `after` is not another item of the
 * place. The caller holds the place's lock (see the top of this file) and
 * has checked that `moving` is in it.
 */
export const placeItem = (
  tx: Transaction,
  place: DocPlace,
  moving: PlacedRef,
  after: PlacedRef | null,
): Effect.Effect<PlaceChanged, DocPlaceChanged | DatabaseError> =>
  Effect.gen(function* () {
    const changes = placeAfter(
      yield* readPlace(tx, place),
      moving,
      // Ids are kept in lower case; a client may send another.
      after === null ? null : { kind: after.kind, id: after.id.toLowerCase() },
    );
    if (changes === undefined) {
      return yield* new DocPlaceChanged();
    }
    yield* writeKeys(tx, place, changes);
    return {
      docs: changes.some((change) => change.kind === "doc"),
      folders: changes.some((change) => change.kind === "folder"),
    };
  });

/** {@link placeItem} on top, for a doc a write just moved into `place` with no key. */
export const placeOnTop = (
  tx: Transaction,
  place: DocPlace,
  docId: string,
): Effect.Effect<PlaceChanged, DatabaseError> =>
  placeItem(tx, place, { kind: "doc", id: docId }, null).pipe(
    Effect.catchTag("DocPlaceChanged", () =>
      Effect.die(new Error("The top of a place was not found in it.")),
    ),
  );
