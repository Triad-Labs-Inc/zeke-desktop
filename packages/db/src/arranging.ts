import { type OrderedRef, placeAfter } from "@zeke/shared/docOrder";
import { and, asc, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { type DocFolder, DocFolderNotFound, lockOwnFolder, readOwnFolder } from "./docFolders.ts";
import { type DocSummary, readSummary } from "./docReads.ts";
import {
  type DocAccess,
  DocNotShareable,
  type DocRoleNotAllowed,
  docVanished,
  lockDocRow,
  lockOwnDoc,
  NoDocAccess,
} from "./docs.ts";
import {
  type DocPlace,
  DocPlaceChanged,
  type PlaceChanged,
  type PlacedRef,
  placedRows,
  placeItem,
} from "./placeOrder.ts";
import { docs, spaceMembers, spaces } from "./schema.ts";
import { readSpaceFolders, type SpaceFolder } from "./spaceFolderRows.ts";
import {
  type ArrangedFor,
  findSpaceFolder,
  moveToSpaceFolderLocked,
  nobodyTold,
  SpaceFolderNotFound,
  toldInSpace,
} from "./spaceFolders.ts";
import {
  type DocInSpace,
  lockSpaceForEdit,
  NoSpaceAccess,
  type SpaceAccess,
  type SpaceRoleNotAllowed,
} from "./spaces.ts";
import {
  lockActor,
  lockActorAmong,
  type NotAWorkspaceMember,
  type WorkspaceMember,
} from "./workspaces.ts";

/**
 * Arranging: putting a doc, a folder or a Space right after another one of
 * the same list, and a Space's document in one of its folders. The order of
 * a Space is shared by everyone in it, and anyone with `edit` changes it; a
 * person's own docs, own folders and own list of Spaces are theirs alone to
 * arrange. Nothing here reads a workspace role.
 *
 * The caller names the item it dropped below, never a key: that item is
 * looked up in the same place under the lock of the place (`placeOrder.ts`)
 * and refused with `DocPlaceChanged` when it is not there. It may also name
 * the place it has the doc in, compared under the same lock: the doc may
 * have been moved since it was listed. The locks are in
 * the order of `workspaces.ts`: member row, `spaces` row, `docs` rows.
 *
 * Arranging is not an edit: it leaves `updated_at` and `edited_at` alone
 * and tells nobody's Inbox.
 */

const isInSpace = (access: DocAccess): access is DocInSpace => access.spaceId !== null;

/** Whose lists `changed` changed in `place`. A person's folders come with their docs list. */
const toldOf = (tx: Transaction, place: DocPlace, changed: PlaceChanged) => {
  if (place.kind === "space") {
    return toldInSpace(tx, place, changed);
  }
  return Effect.succeed<ArrangedFor>(
    changed.docs || changed.folders
      ? { docsChangedFor: [place.ownerId], spacesChangedFor: [] }
      : nobodyTold,
  );
};

/**
 * Locks a doc of a Space for someone who may arrange it, the Space's row
 * and then the doc's, and answers their access to it now.
 */
const lockDocInSpace = (tx: Transaction, access: DocInSpace) =>
  Effect.gen(function* () {
    yield* lockSpaceForEdit(tx, access, "update").pipe(
      // Out of the Space since `access` was read: the doc is not theirs to see.
      Effect.catchTag("NoSpaceAccess", () => Effect.fail(new NoDocAccess())),
    );
    const locked = yield* lockDocRow(tx, access.workspaceId, access.userId, access.docId);
    if (locked.kind !== "access") {
      return yield* new NoDocAccess();
    }
    if (locked.access.spaceId !== access.spaceId) {
      return yield* new DocPlaceChanged();
    }
    return locked.access;
  });

/**
 * Locks the doc and the place it is in, for someone who may arrange it: in
 * a Space, an editor of it; outside one, the doc's owner. A doc that went
 * into, out of or between Spaces since `access` was read is
 * {@link DocPlaceChanged}.
 */
const lockPlaceOfDoc = (tx: Transaction, access: DocAccess) =>
  Effect.gen(function* () {
    if (isInSpace(access)) {
      yield* lockDocInSpace(tx, access);
    } else if ((yield* lockOwnDoc(tx, access)).access.spaceId !== null) {
      return yield* new DocPlaceChanged();
    }
    const [doc] = yield* tx
      .select({ folderId: docs.folderId, spaceFolderId: docs.spaceFolderId })
      .from(docs)
      .where(and(eq(docs.workspaceId, access.workspaceId), eq(docs.id, access.docId)))
      .pipe(Effect.mapError(toDatabaseError));
    if (doc === undefined) {
      return yield* docVanished;
    }
    const place: DocPlace = isInSpace(access)
      ? {
          kind: "space",
          workspaceId: access.workspaceId,
          spaceId: access.spaceId,
          folderId: doc.spaceFolderId,
        }
      : {
          kind: "own",
          workspaceId: access.workspaceId,
          ownerId: access.userId,
          folderId: doc.folderId,
        };
    return place;
  });

/** What {@link arrangeDoc} and {@link moveDocToSpaceFolder} answer: the doc as the person sees it. */
export interface DocArranged extends ArrangedFor {
  readonly doc: DocSummary;
}

const arrangedDoc = (tx: Transaction, access: DocAccess, told: ArrangedFor) =>
  Effect.gen(function* () {
    const doc = yield* readSummary(tx, access.workspaceId, access.userId, access.docId);
    return { doc: doc ?? (yield* docVanished), ...told };
  });

type DocArrangeFailure =
  | DocPlaceChanged
  | DocRoleNotAllowed
  | SpaceRoleNotAllowed
  | NoDocAccess
  | NotAWorkspaceMember
  | DatabaseError;

/** Where a caller has a doc: `null` outside a Space, and at the top. */
export interface ExpectedPlace {
  readonly spaceId: string | null;
  readonly folderId: string | null;
}

/** Whether `place` is the one named; ids are kept in lower case, and a client may send another. */
const isExpected = (place: DocPlace, { spaceId, folderId }: ExpectedPlace) =>
  (place.kind === "space" ? place.spaceId : null) === (spaceId?.toLowerCase() ?? null) &&
  place.folderId === (folderId?.toLowerCase() ?? null);

/**
 * Puts the doc right after `after` in the place it is in (its folder, or the
 * top of its Space or of its owner's docs), or on top with `null`. With
 * `place`, a doc that is anywhere else by now is {@link DocPlaceChanged}.
 */
export const arrangeDoc = (
  access: DocAccess,
  input: { readonly after: PlacedRef | null; readonly place?: ExpectedPlace | undefined },
): Effect.Effect<DocArranged, DocArrangeFailure, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const place = yield* lockPlaceOfDoc(tx, access);
        if (input.place !== undefined && !isExpected(place, input.place)) {
          return yield* new DocPlaceChanged();
        }
        const changed = yield* placeItem(tx, place, { kind: "doc", id: access.docId }, input.after);
        return yield* arrangedDoc(tx, access, yield* toldOf(tx, place, changed));
      }),
    );
  }).pipe(Effect.withSpan("arrangeDoc"));

/**
 * Moves a document of a Space into one of the Space's folders, or out of any
 * with `null`, on top of what is there. Anyone in the Space with `edit` may,
 * whoever owns the document. A doc outside a Space is
 * {@link DocNotShareable} (its owner's folders are `moveDocToFolder`), and
 * one in another Space than `spaceId`, when given, {@link DocPlaceChanged}.
 */
export const moveDocToSpaceFolder = (
  access: DocAccess,
  input: { readonly folderId: string | null; readonly spaceId?: string | undefined },
): Effect.Effect<
  DocArranged,
  DocArrangeFailure | DocNotShareable | SpaceFolderNotFound,
  Database
> =>
  Effect.gen(function* () {
    if (!isInSpace(access)) {
      return yield* new DocNotShareable();
    }
    // `lockDocInSpace` refuses a doc that left the Space of `access` since.
    if (input.spaceId !== undefined && input.spaceId.toLowerCase() !== access.spaceId) {
      return yield* new DocPlaceChanged();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockDocInSpace(tx, access);
        const folderId =
          input.folderId === null ? null : yield* findSpaceFolder(tx, access, input.folderId);
        const told = yield* moveToSpaceFolderLocked(tx, access, access.docId, folderId);
        return yield* arrangedDoc(tx, access, told);
      }),
    );
  }).pipe(Effect.withSpan("moveDocToSpaceFolder"));

/** Puts one of the member's own folders right after `after` among their docs and folders. */
export const arrangeDocFolder = (
  member: WorkspaceMember,
  input: { readonly folderId: string; readonly after: PlacedRef | null },
): Effect.Effect<
  { readonly folder: DocFolder } & ArrangedFor,
  DocPlaceChanged | DocFolderNotFound | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockActor(tx, member);
        const { workspaceId, userId } = member;
        const folderId = yield* lockOwnFolder(tx, workspaceId, userId, input.folderId);
        const place: DocPlace = { kind: "own", workspaceId, ownerId: userId, folderId: null };
        const changed = yield* placeItem(tx, place, { kind: "folder", id: folderId }, input.after);
        const folder = yield* readOwnFolder(tx, workspaceId, userId, folderId);
        if (folder === undefined) {
          return yield* new DocFolderNotFound();
        }
        return { folder, ...(yield* toldOf(tx, place, changed)) };
      }),
    );
  }).pipe(Effect.withSpan("arrangeDocFolder"));

/** Puts a folder of the Space right after `after` at the Space's top; its editors only. */
export const arrangeSpaceFolder = (
  access: SpaceAccess,
  input: { readonly folderId: string; readonly after: PlacedRef | null },
): Effect.Effect<
  { readonly folder: SpaceFolder } & ArrangedFor,
  | DocPlaceChanged
  | SpaceFolderNotFound
  | SpaceRoleNotAllowed
  | NoSpaceAccess
  | NotAWorkspaceMember
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockSpaceForEdit(tx, access, "update");
        const { workspaceId, spaceId } = access;
        const folderId = yield* findSpaceFolder(tx, access, input.folderId);
        const place: DocPlace = { kind: "space", workspaceId, spaceId, folderId: null };
        const changed = yield* placeItem(tx, place, { kind: "folder", id: folderId }, input.after);
        const folder = (yield* readSpaceFolders(tx, workspaceId, spaceId)).find(
          (each) => each.id === folderId,
        );
        if (folder === undefined) {
          return yield* new SpaceFolderNotFound();
        }
        return { folder, ...(yield* toldOf(tx, place, changed)) };
      }),
    );
  }).pipe(Effect.withSpan("arrangeSpaceFolder"));

const spaceRef = (id: string): OrderedRef<"space"> => ({ kind: "space", id });

/**
 * Puts the Space right after the Space `afterSpaceId` in the person's own
 * list, or on top with `null`. Any role may: nobody else's list changes.
 * Answers whether anything did.
 *
 * Their `space_members` rows are locked in Space id order, as the sweep that
 * promotes editors takes them (`spaceSettling.ts`), without the `spaces`
 * rows.
 */
export const arrangeSpace = (
  access: SpaceAccess,
  input: { readonly afterSpaceId: string | null },
): Effect.Effect<
  boolean,
  DocPlaceChanged | NoSpaceAccess | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const { workspaceId, userId, spaceId } = access;
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockActorAmong(tx, workspaceId, userId);
        const mine = and(
          eq(spaceMembers.workspaceId, workspaceId),
          eq(spaceMembers.userId, userId),
        );
        const listed = yield* tx
          .select({
            id: spaceMembers.spaceId,
            position: spaceMembers.position,
            createdAt: spaces.createdAt,
          })
          .from(spaceMembers)
          .innerJoin(
            spaces,
            and(
              eq(spaces.id, spaceMembers.spaceId),
              eq(spaces.workspaceId, spaceMembers.workspaceId),
            ),
          )
          .where(mine)
          .orderBy(asc(spaceMembers.spaceId))
          .for("no key update", { of: spaceMembers })
          .pipe(Effect.mapError(toDatabaseError));
        if (!listed.some((space) => space.id === spaceId)) {
          return yield* new NoSpaceAccess();
        }
        const changes = placeAfter(
          listed.map((space) => ({
            ...spaceRef(space.id),
            position: space.position,
            createdAt: space.createdAt.toISOString(),
          })),
          spaceRef(spaceId),
          input.afterSpaceId === null ? null : spaceRef(input.afterSpaceId.toLowerCase()),
        );
        if (changes === undefined) {
          return yield* new DocPlaceChanged();
        }
        if (changes.length === 0) {
          return false;
        }
        yield* tx
          .execute(
            sql`update ${spaceMembers} set position = placed.position from ${placedRows(changes)}
                where ${spaceMembers.spaceId} = placed.id and ${mine}`,
          )
          .pipe(Effect.mapError(toDatabaseError));
        return true;
      }),
    );
  }).pipe(Effect.withSpan("arrangeSpace"));
