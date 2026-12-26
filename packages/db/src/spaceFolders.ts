import { normalizeDocFolderName } from "@zeke/shared/docRules";
import { and, eq, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { DocFolderNameNotValid } from "./docFolders.ts";
import { type PlaceChanged, placeOnTop } from "./placeOrder.ts";
import { docs, spaceFolders } from "./schema.ts";
import { type SpaceFolder, spaceFolderColumns } from "./spaceFolderRows.ts";
import {
  type DocInSpace,
  lockSpaceForEdit,
  type NoSpaceAccess,
  readSpaceMembers,
  type SpaceAccess,
  type SpaceRoleNotAllowed,
} from "./spaces.ts";
import { type NotAWorkspaceMember, uuidShape } from "./workspaces.ts";

/**
 * Folders in a Space: one level, shared by everyone in it. Anyone in the
 * Space with `edit` makes, renames and deletes them, and puts any document
 * of the Space in one; nothing here reads a workspace role. A folder gives
 * nobody anything: who has a document stays the Space's membership alone.
 * Unrelated to a person's own folders of their own docs (`docFolders.ts`).
 *
 * Every write holds the `spaces` row `FOR UPDATE`, so a folder a write found
 * stays until it commits, and folder writes and drops in one Space take
 * turns. Deleting a folder never deletes a document.
 */

/**
 * The folder does not exist, is not a uuid, or belongs to another Space: one
 * error for every case, so nobody learns about a Space they are not in.
 */
export class SpaceFolderNotFound extends Schema.TaggedError<
  SpaceFolderNotFound,
  { readonly brand: unique symbol }
>()("SpaceFolderNotFound", {}) {}

/** A Space a write holds locked, by either proof of being in it. */
type LockedSpace = Pick<SpaceAccess | DocInSpace, "workspaceId" | "spaceId">;

/** Whose lists a write changed, for the live notices. */
export interface ArrangedFor {
  readonly docsChangedFor: ReadonlyArray<string>;
  /** Whose Spaces changed: a Space's folders, or the order of the person's own list. */
  readonly spacesChangedFor: ReadonlyArray<string>;
}

export const nobodyTold: ArrangedFor = { docsChangedFor: [], spacesChangedFor: [] };

/** The Space's active members, for the lists that `changed`. */
export const toldInSpace = (
  tx: Transaction,
  space: LockedSpace,
  changed: PlaceChanged,
): Effect.Effect<ArrangedFor, DatabaseError> =>
  Effect.gen(function* () {
    if (!changed.docs && !changed.folders) {
      return nobodyTold;
    }
    const members = yield* readSpaceMembers(tx, space.workspaceId, space.spaceId);
    const userIds = members.map((member) => member.userId).toSorted();
    return {
      docsChangedFor: changed.docs ? userIds : [],
      spacesChangedFor: changed.folders ? userIds : [],
    };
  });

/** One folder of a Space, by an id already known to be a uuid. */
const oneFolder = (space: LockedSpace, folderId: string) =>
  and(
    eq(spaceFolders.id, folderId),
    eq(spaceFolders.workspaceId, space.workspaceId),
    eq(spaceFolders.spaceId, space.spaceId),
  );

/**
 * Inside a write that holds the Space's row: the id of its folder
 * `folderId`, or {@link SpaceFolderNotFound}.
 */
export const findSpaceFolder = (tx: Transaction, space: LockedSpace, folderId: string) =>
  Effect.gen(function* () {
    if (!uuidShape.test(folderId)) {
      return yield* new SpaceFolderNotFound();
    }
    const [folder] = yield* tx
      .select({ id: spaceFolders.id })
      .from(spaceFolders)
      .where(oneFolder(space, folderId))
      .pipe(Effect.mapError(toDatabaseError));
    if (folder === undefined) {
      return yield* new SpaceFolderNotFound();
    }
    return folder.id;
  });

/**
 * Inside a write that holds the Space's row `FOR UPDATE` and the doc's:
 * moves a doc of the Space into its folder `folderId`, or to the Space's top
 * with `null`, above what is there. One that is there already keeps its
 * place. Not an edit: `updated_at` stays.
 */
export const moveToSpaceFolderLocked = (
  tx: Transaction,
  space: LockedSpace,
  docId: string,
  folderId: string | null,
): Effect.Effect<ArrangedFor, DatabaseError> =>
  Effect.gen(function* () {
    const moved = yield* tx
      .update(docs)
      .set({ spaceFolderId: folderId, position: null, updatedAt: sql`${docs.updatedAt}` })
      .where(
        and(
          eq(docs.workspaceId, space.workspaceId),
          eq(docs.id, docId),
          eq(docs.spaceId, space.spaceId),
          sql`${docs.spaceFolderId} is distinct from ${folderId}::uuid`,
        ),
      )
      .returning({ id: docs.id })
      .pipe(Effect.mapError(toDatabaseError));
    if (moved.length === 0) {
      return nobodyTold;
    }
    const placed = yield* placeOnTop(
      tx,
      {
        kind: "space",
        workspaceId: space.workspaceId,
        spaceId: space.spaceId,
        folderId,
      },
      docId,
    );
    return yield* toldInSpace(tx, space, { ...placed, docs: true });
  });

const folderNameOrFail = (name: string) => {
  const normalized = normalizeDocFolderName(name);
  return normalized === null
    ? Effect.fail(new DocFolderNameNotValid())
    : Effect.succeed(normalized);
};

/** What {@link createSpaceFolder} and {@link renameSpaceFolder} answer. */
export interface SpaceFolderChanged extends ArrangedFor {
  readonly folder: SpaceFolder;
}

type SpaceWriteFailure = SpaceRoleNotAllowed | NoSpaceAccess | NotAWorkspaceMember | DatabaseError;

/** Creates a folder in the Space, on top. */
export const createSpaceFolder = (
  access: SpaceAccess,
  input: { readonly name: string },
): Effect.Effect<SpaceFolderChanged, DocFolderNameNotValid | SpaceWriteFailure, Database> =>
  Effect.gen(function* () {
    const name = yield* folderNameOrFail(input.name);
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockSpaceForEdit(tx, access, "update");
        const [folder] = yield* tx
          .insert(spaceFolders)
          .values({ workspaceId: access.workspaceId, spaceId: access.spaceId, name })
          .returning(spaceFolderColumns)
          .pipe(Effect.mapError(toDatabaseError));
        if (folder === undefined) {
          return yield* Effect.die(new Error("Creating a Space folder returned no row."));
        }
        return { folder, ...(yield* toldInSpace(tx, access, { docs: false, folders: true })) };
      }),
    );
  }).pipe(Effect.withSpan("createSpaceFolder"));

/** Renames a folder of the Space. */
export const renameSpaceFolder = (
  access: SpaceAccess,
  input: { readonly folderId: string; readonly name: string },
): Effect.Effect<
  SpaceFolderChanged,
  DocFolderNameNotValid | SpaceFolderNotFound | SpaceWriteFailure,
  Database
> =>
  Effect.gen(function* () {
    const name = yield* folderNameOrFail(input.name);
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockSpaceForEdit(tx, access, "update");
        const folderId = yield* findSpaceFolder(tx, access, input.folderId);
        const [folder] = yield* tx
          .update(spaceFolders)
          .set({ name })
          .where(oneFolder(access, folderId))
          .returning(spaceFolderColumns)
          .pipe(Effect.mapError(toDatabaseError));
        if (folder === undefined) {
          return yield* new SpaceFolderNotFound();
        }
        return { folder, ...(yield* toldInSpace(tx, access, { docs: false, folders: true })) };
      }),
    );
  }).pipe(Effect.withSpan("renameSpaceFolder"));

/** What {@link deleteSpaceFolder} answers. */
export interface DeletedSpaceFolder extends ArrangedFor {
  readonly id: string;
}

/**
 * Deletes a folder of the Space. Its documents are kept: they move to the
 * Space's top, newest first, in the same write.
 */
export const deleteSpaceFolder = (
  access: SpaceAccess,
  input: { readonly folderId: string },
): Effect.Effect<DeletedSpaceFolder, SpaceFolderNotFound | SpaceWriteFailure, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockSpaceForEdit(tx, access, "update");
        const folderId = yield* findSpaceFolder(tx, access, input.folderId);
        const movedOut = yield* tx
          .update(docs)
          .set({ spaceFolderId: null, position: null, updatedAt: sql`${docs.updatedAt}` })
          .where(and(eq(docs.workspaceId, access.workspaceId), eq(docs.spaceFolderId, folderId)))
          .returning({ id: docs.id })
          .pipe(Effect.mapError(toDatabaseError));
        yield* tx
          .delete(spaceFolders)
          .where(oneFolder(access, folderId))
          .pipe(Effect.mapError(toDatabaseError));
        const told = yield* toldInSpace(tx, access, { docs: movedOut.length > 0, folders: true });
        return { id: folderId, ...told };
      }),
    );
  }).pipe(Effect.withSpan("deleteSpaceFolder"));
