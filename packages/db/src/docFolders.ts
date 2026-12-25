import { normalizeDocFolderName } from "@zeke/shared/docRules";
import { and, asc, eq, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { docFolders, docs } from "./schema.ts";
import { lockActor, NotAWorkspaceMember, uuidShape, type WorkspaceMember } from "./workspaces.ts";

/**
 * Doc folders: one person's own folders of their own docs, in one
 * workspace, one level deep.
 *
 * A folder is private to its owner. Every operation here is scoped by
 * the caller's workspace and their own user id, so another person's
 * folder, owners' and admins' included, is the same
 * {@link DocFolderNotFound} as one that does not exist. Deleting a folder
 * never deletes a doc: its docs move out of it first, in the same
 * transaction. Moving a doc in or out of a folder is `moveDocToFolder` in
 * `docs.ts`.
 *
 * Every write locks the caller's `workspace_members` row first
 * (`lockActor`, step 2 of the lock order in `workspaces.ts`), then the
 * folder row, then the folder's docs. `moveDocToFolder` and `createDoc`
 * lock the same member row before they touch a folder, and only the
 * folder's owner may do either, so a folder's deletion and a move into it
 * take turns on that row and never wait for each other in a circle.
 */

/** A folder, as its owner sees it. */
export interface DocFolder {
  readonly id: string;
  readonly name: string;
  /** Its key among its owner's docs and folders outside Spaces (`placeOrder.ts`). */
  readonly position: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/**
 * The folder does not exist, is not a uuid, belongs to another workspace,
 * or belongs to someone else: one error for every case, so nobody learns
 * about another person's folders.
 */
export class DocFolderNotFound extends Schema.TaggedError<
  DocFolderNotFound,
  { readonly brand: unique symbol }
>()("DocFolderNotFound", {}) {}

/** The folder name is blank or longer than `docFolderNameMaxLength` once trimmed. */
export class DocFolderNameNotValid extends Schema.TaggedError<
  DocFolderNameNotValid,
  { readonly brand: unique symbol }
>()("DocFolderNameNotValid", {}) {}

const folderColumns = {
  id: docFolders.id,
  name: docFolders.name,
  position: docFolders.position,
  createdAt: docFolders.createdAt,
  updatedAt: docFolders.updatedAt,
};

/** `userId`'s own folders in `workspaceId`, by name. */
export const selectFoldersOf = (
  db: EffectPgDatabase | Transaction,
  workspaceId: string,
  userId: string,
) =>
  db
    .select(folderColumns)
    .from(docFolders)
    .where(and(eq(docFolders.workspaceId, workspaceId), eq(docFolders.ownerId, userId)))
    // The id breaks ties between folders of the same name.
    .orderBy(asc(docFolders.name), asc(docFolders.id))
    .pipe(Effect.mapError(toDatabaseError));

/**
 * Inside a write that holds `ownerId`'s member row: whether `folderId` is
 * `ownerId`'s own folder in `workspaceId`, taking a share lock on it so it
 * stays until the transaction ends. Fails with {@link DocFolderNotFound}.
 */
export const lockOwnFolder = (
  tx: Transaction,
  workspaceId: string,
  ownerId: string,
  folderId: string,
) =>
  Effect.gen(function* () {
    if (!uuidShape.test(folderId)) {
      return yield* new DocFolderNotFound();
    }
    const [folder] = yield* tx
      .select({ id: docFolders.id })
      .from(docFolders)
      .where(
        and(
          eq(docFolders.id, folderId),
          eq(docFolders.workspaceId, workspaceId),
          eq(docFolders.ownerId, ownerId),
        ),
      )
      .for("key share")
      .pipe(Effect.mapError(toDatabaseError));
    if (folder === undefined) {
      return yield* new DocFolderNotFound();
    }
    return folder.id;
  });

/** One of `ownerId`'s own folders, by an id already known to be a uuid. */
const ownFolder = (workspaceId: string, ownerId: string, folderId: string) =>
  and(
    eq(docFolders.id, folderId),
    eq(docFolders.workspaceId, workspaceId),
    eq(docFolders.ownerId, ownerId),
  );

/** `ownerId`'s own folder as they see it, for a write that holds it locked. */
export const readOwnFolder = (
  tx: Transaction,
  workspaceId: string,
  ownerId: string,
  folderId: string,
) =>
  tx
    .select(folderColumns)
    .from(docFolders)
    .where(ownFolder(workspaceId, ownerId, folderId))
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => rows[0]),
    );

const folderNameOrFail = (name: string) => {
  const normalized = normalizeDocFolderName(name);
  return normalized === null
    ? Effect.fail(new DocFolderNameNotValid())
    : Effect.succeed(normalized);
};

/** Creates a folder of the member's own in their workspace. */
export const createDocFolder = (
  member: WorkspaceMember,
  input: { readonly name: string },
): Effect.Effect<
  DocFolder,
  DocFolderNameNotValid | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const name = yield* folderNameOrFail(input.name);
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockActor(tx, member);
        const [folder] = yield* tx
          .insert(docFolders)
          .values({ workspaceId: member.workspaceId, ownerId: member.userId, name })
          .returning(folderColumns)
          .pipe(Effect.mapError(toDatabaseError));
        if (folder === undefined) {
          return yield* Effect.die(new Error("Creating a doc folder returned no row."));
        }
        return folder;
      }),
    );
  }).pipe(Effect.withSpan("createDocFolder"));

/** Renames one of the member's own folders. */
export const renameDocFolder = (
  member: WorkspaceMember,
  input: { readonly folderId: string; readonly name: string },
): Effect.Effect<
  DocFolder,
  DocFolderNameNotValid | DocFolderNotFound | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const name = yield* folderNameOrFail(input.name);
    if (!uuidShape.test(input.folderId)) {
      return yield* new DocFolderNotFound();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockActor(tx, member);
        const [folder] = yield* tx
          .update(docFolders)
          .set({ name })
          .where(
            and(
              eq(docFolders.id, input.folderId),
              eq(docFolders.workspaceId, member.workspaceId),
              eq(docFolders.ownerId, member.userId),
            ),
          )
          .returning(folderColumns)
          .pipe(Effect.mapError(toDatabaseError));
        if (folder === undefined) {
          return yield* new DocFolderNotFound();
        }
        return folder;
      }),
    );
  }).pipe(Effect.withSpan("renameDocFolder"));

/**
 * Deletes one of the member's own folders. Its docs are kept: they move
 * out of it (`folder_id` cleared) before the folder row goes, since the
 * foreign key from `docs` has no `ON DELETE` action (see `docs` in
 * `schema.ts`). Answers the ids of the docs it moved out.
 */
export const deleteDocFolder = (
  member: WorkspaceMember,
  input: { readonly folderId: string },
): Effect.Effect<
  ReadonlyArray<string>,
  DocFolderNotFound | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.folderId)) {
      return yield* new DocFolderNotFound();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockActor(tx, member);
        const own = and(
          eq(docFolders.id, input.folderId),
          eq(docFolders.workspaceId, member.workspaceId),
          eq(docFolders.ownerId, member.userId),
        );
        const [folder] = yield* tx
          .select({ id: docFolders.id })
          .from(docFolders)
          .where(own)
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (folder === undefined) {
          return yield* new DocFolderNotFound();
        }
        const movedOut = yield* (
          tx
            .update(docs)
            // On top, newest first. Not an edit, so `updated_at` stays.
            .set({ folderId: null, position: null, updatedAt: sql`${docs.updatedAt}` })
            .where(
              and(
                eq(docs.workspaceId, member.workspaceId),
                eq(docs.ownerId, member.userId),
                eq(docs.folderId, folder.id),
              ),
            )
            .returning({ id: docs.id })
            .pipe(Effect.mapError(toDatabaseError))
        );
        yield* tx.delete(docFolders).where(own).pipe(Effect.mapError(toDatabaseError));
        return movedOut.map((doc) => doc.id).toSorted();
      }),
    );
  }).pipe(Effect.withSpan("deleteDocFolder"));
