import { type DocKind, olderClientDocKinds } from "@zeke/shared/docRules";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import {
  type DocDetails,
  type DocSummary,
  readAudience,
  docsInSpace,
  readDetails,
  readSummaries,
} from "./docReads.ts";
import {
  type DocAccess,
  DocRoleNotAllowed,
  type DocTitleNotValid,
  docVanished,
  insertDoc,
  lockDocRow,
  NoDocAccess,
  titleOrFail,
} from "./docs.ts";
import { clearDocSharingLocked } from "./docSharing.ts";
import { fromWhereDocIs, placeOnTop } from "./placeOrder.ts";
import { docs } from "./schema.ts";
import {
  lockSpaceForEdit,
  NoSpaceAccess,
  readSpaceAccess,
  readSpaceMembers,
  type SpaceAccess,
  type SpaceRoleNotAllowed,
} from "./spaces.ts";
import { unionOf } from "./shareTargets.ts";
import {
  findSpaceFolder,
  moveToSpaceFolderLocked,
  nobodyTold,
  type SpaceFolderNotFound,
  toldInSpace,
} from "./spaceFolders.ts";
import type { NotAWorkspaceMember } from "./workspaces.ts";

/**
 * Documents inside a Space: listing a Space's documents, creating a document
 * directly in a Space, and moving an existing document into a Space.
 */

/** What {@link createDocInSpace} answers. */
export interface DocCreatedInSpace {
  readonly doc: DocSummary;
  readonly affectedUserIds: ReadonlyArray<string>;
}

/** What {@link moveDocToSpace} answers. */
export interface DocMovedToSpace {
  readonly doc: DocDetails;
  readonly affectedUserIds: ReadonlyArray<string>;
  /** Whose role on the doc may have changed: all of `affectedUserIds`. */
  readonly changedUserIds: ReadonlyArray<string>;
  /** Whether the owner's Inbox lost the item of a public link someone else turned on. */
  readonly ownerInboxChanged: boolean;
  /** Everyone in the Space when putting the doc on top gave its folders keys; else none. */
  readonly spacesChangedFor: ReadonlyArray<string>;
}

/**
 * Lists the documents in the Space of `kinds` (prose docs only when left
 * out, `olderClientDocKinds`),
 * most recently changed first. Re-checks Space membership in the same
 * snapshot so a member removed since `access` was read fails with
 * {@link NoSpaceAccess}.
 */
export const listSpaceDocs = (
  access: SpaceAccess,
  options: { readonly kinds?: ReadonlyArray<DocKind> } = {},
): Effect.Effect<ReadonlyArray<DocSummary>, NoSpaceAccess | DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(
      drizzle,
      (tx) =>
        Effect.gen(function* () {
          const check = yield* readSpaceAccess(
            tx,
            access.workspaceId,
            access.userId,
            access.spaceId,
          );
          if (check.kind !== "access") {
            return yield* new NoSpaceAccess();
          }
          return yield* readSummaries(
            tx,
            access.workspaceId,
            access.userId,
            docsInSpace(access.workspaceId, access.spaceId),
            options.kinds ?? olderClientDocKinds,
          );
        }),
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }).pipe(Effect.withSpan("listSpaceDocs"));

/**
 * Creates a document directly inside `space`, optionally in one of its
 * folders ({@link SpaceFolderNotFound} for any other). Requires `edit` role
 * in the Space.
 */
export const createDocInSpace = (
  space: SpaceAccess,
  input: DocToCreateInSpace,
): Effect.Effect<DocCreatedInSpace, CreateDocInSpaceError, Database> =>
  createDocInSpaceChecked(space, input, (_, locking) => Effect.as(locking, null));

/** What {@link createDocInSpace} is given. */
export interface DocToCreateInSpace {
  /** An id chosen before the row; a new one when left out. */
  readonly id?: string;
  readonly title?: string;
  readonly folderId?: string | null;
  readonly kind?: DocKind;
  /** The stored format of a doc started from a given state; the first when left out. */
  readonly formatVersion?: number;
}

type CreateDocInSpaceError =
  | DocTitleNotValid
  | SpaceFolderNotFound
  | SpaceRoleNotAllowed
  | NoSpaceAccess
  | NotAWorkspaceMember
  | DatabaseError;

/**
 * {@link createDocInSpace} with a say in how it takes its locks, those of the
 * person's member row and the Space: when `lock` fails, nothing is created, and
 * nothing more is when it answers a doc. `index.ts` does not export it.
 */
export const createDocInSpaceChecked = <E>(
  space: SpaceAccess,
  input: DocToCreateInSpace,
  lock: (
    tx: Transaction,
    locking: ReturnType<typeof lockSpaceForEdit>,
  ) => Effect.Effect<DocSummary | null, E>,
): Effect.Effect<DocCreatedInSpace, CreateDocInSpaceError | E, Database> =>
  Effect.gen(function* () {
    const title = yield* titleOrFail(input.title ?? "");
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const known = yield* lock(tx, lockSpaceForEdit(tx, space, "share"));
        if (known !== null) {
          return { doc: known, affectedUserIds: [] };
        }
        const spaceFolderId =
          input.folderId === undefined || input.folderId === null
            ? null
            : yield* findSpaceFolder(tx, space, input.folderId);
        const doc = yield* insertDoc(tx, {
          ...(input.id === undefined ? {} : { id: input.id }),
          workspaceId: space.workspaceId,
          ownerId: space.userId,
          folderId: null,
          spaceId: space.spaceId,
          spaceFolderId,
          kind: input.kind,
          formatVersion: input.formatVersion,
          title,
        });
        const members = yield* readSpaceMembers(tx, space.workspaceId, space.spaceId);
        return {
          doc,
          affectedUserIds: members.map((member) => member.userId).toSorted(),
        };
      }),
    );
  }).pipe(Effect.withSpan("createDocInSpace"));

/**
 * Moves a document into a Space, from outside any Space or from another
 * Space, in one atomic write. A document coming from outside a Space loses
 * all its `doc_access` entries and any public link in the same transaction;
 * one already in a Space has neither. It leaves its folder, its owner's or
 * the old Space's, and goes on top of `folderId`'s in the new Space, or of
 * the Space itself with `null` or none. Moving to the Space it is already in
 * changes nothing, except its folder when one (or `null`) is named.
 *
 * Only the document's owner may move it, and only into a Space where they
 * have `edit` role. The Space it leaves is locked with the one it goes to,
 * though nothing else there changes: while this holds the doc's row it may
 * write keys to others in the new Space, and a move the other way does the
 * same, so without both locks each could wait for the other's doc. A doc in
 * neither of them by then moves from where it is (`fromWhereDocIs`).
 * `affectedUserIds` holds
 * everyone who had the doc before (the old Space's members too) or has it
 * after.
 */
export const moveDocToSpace = (
  access: DocAccess,
  space: SpaceAccess,
  input: { readonly folderId?: string | null } = {},
): Effect.Effect<
  DocMovedToSpace,
  | DocRoleNotAllowed
  | SpaceFolderNotFound
  | SpaceRoleNotAllowed
  | NoDocAccess
  | NoSpaceAccess
  | NotAWorkspaceMember
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (access.workspaceId !== space.workspaceId || access.userId !== space.userId) {
      return yield* new NoSpaceAccess();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* fromWhereDocIs(access, (from) =>
      inTransaction(drizzle, (tx) =>
        Effect.gen(function* () {
          yield* lockSpaceForEdit(tx, space, "update", [], from === null ? [] : [from]);
          const lockedDoc = yield* lockDocRow(tx, access.workspaceId, access.userId, access.docId);
          if (lockedDoc.kind !== "access") {
            return yield* new NoDocAccess();
          }
          if (!lockedDoc.access.isOwner) {
            return yield* new DocRoleNotAllowed();
          }
          // There already is fine: the same move sent again.
          const now = lockedDoc.access.spaceId;
          if (now !== from && now !== space.spaceId) {
            return "moved" as const;
          }
          const folderId =
            input.folderId === undefined || input.folderId === null
              ? null
              : yield* findSpaceFolder(tx, space, input.folderId);
          if (lockedDoc.access.spaceId === space.spaceId) {
            const told =
              input.folderId === undefined
                ? nobodyTold
                : yield* moveToSpaceFolderLocked(tx, space, access.docId, folderId);
            const doc = yield* readDetails(tx, access);
            return {
              doc: doc ?? (yield* docVanished),
              affectedUserIds: told.docsChangedFor,
              changedUserIds: [],
              ownerInboxChanged: false,
              spacesChangedFor: told.spacesChangedFor,
            };
          }
          const before = yield* readAudience(tx, access.workspaceId, access.docId);
          const link =
            lockedDoc.access.spaceId === null
              ? yield* clearDocSharingLocked(tx, access.workspaceId, access.docId, access.userId)
              : { ownerInboxChanged: false };
          yield* tx
            .update(docs)
            .set({
              spaceId: space.spaceId,
              folderId: null,
              spaceFolderId: folderId,
              position: null,
            })
            .where(and(eq(docs.workspaceId, access.workspaceId), eq(docs.id, access.docId)))
            .pipe(Effect.mapError(toDatabaseError));
          const placed = yield* placeOnTop(
            tx,
            {
              kind: "space",
              workspaceId: space.workspaceId,
              spaceId: space.spaceId,
              folderId,
            },
            access.docId,
          );
          const after = yield* readAudience(tx, access.workspaceId, access.docId);
          const doc = yield* readDetails(tx, access);
          const affectedUserIds = unionOf(before, after);
          return {
            doc: doc ?? (yield* docVanished),
            affectedUserIds,
            changedUserIds: affectedUserIds,
            ownerInboxChanged: link.ownerInboxChanged,
            spacesChangedFor: (yield* toldInSpace(tx, space, { ...placed, docs: false }))
              .spacesChangedFor,
          };
        }),
      ),
    );
  }).pipe(Effect.withSpan("moveDocToSpace"));
