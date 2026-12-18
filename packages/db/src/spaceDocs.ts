import { type DocKind, olderClientDocKinds } from "@zeke/shared/docRules";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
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
 * Creates a document directly inside `space`. Requires `edit` role in the
 * Space.
 */
export const createDocInSpace = (
  space: SpaceAccess,
  input: {
    readonly title?: string;
    readonly kind?: DocKind;
    /** The stored format of a doc started from a given state; the first when left out. */
    readonly formatVersion?: number;
  },
): Effect.Effect<
  DocCreatedInSpace,
  DocTitleNotValid | SpaceRoleNotAllowed | NoSpaceAccess | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const title = yield* titleOrFail(input.title ?? "");
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockSpaceForEdit(tx, space, "share");
        const doc = yield* insertDoc(tx, {
          workspaceId: space.workspaceId,
          ownerId: space.userId,
          folderId: null,
          spaceId: space.spaceId,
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
 * one already in a Space has neither. It leaves its owner's folder. Moving to
 * the Space it is already in changes nothing.
 *
 * Only the document's owner may move it, and only into a Space where they
 * have `edit` role. Only the destination Space row is locked (after the
 * member rows, before the doc row), never the one it leaves, so two moves
 * never lock two `spaces` rows in different orders. `affectedUserIds` holds
 * everyone who had the doc before (the old Space's members too) or has it
 * after.
 */
export const moveDocToSpace = (
  access: DocAccess,
  space: SpaceAccess,
): Effect.Effect<
  DocMovedToSpace,
  | DocRoleNotAllowed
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
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockSpaceForEdit(tx, space, "share");
        const lockedDoc = yield* lockDocRow(tx, access.workspaceId, access.userId, access.docId);
        if (lockedDoc.kind !== "access") {
          return yield* new NoDocAccess();
        }
        if (!lockedDoc.access.isOwner) {
          return yield* new DocRoleNotAllowed();
        }
        if (lockedDoc.access.spaceId === space.spaceId) {
          const doc = yield* readDetails(tx, access);
          return {
            doc: doc ?? (yield* docVanished),
            affectedUserIds: [],
            changedUserIds: [],
            ownerInboxChanged: false,
          };
        }
        const before = yield* readAudience(tx, access.workspaceId, access.docId);
        const link =
          lockedDoc.access.spaceId === null
            ? yield* clearDocSharingLocked(tx, access.workspaceId, access.docId, access.userId)
            : { ownerInboxChanged: false };
        yield* tx
          .update(docs)
          .set({ spaceId: space.spaceId, folderId: null })
          .where(and(eq(docs.workspaceId, access.workspaceId), eq(docs.id, access.docId)))
          .pipe(Effect.mapError(toDatabaseError));
        const after = yield* readAudience(tx, access.workspaceId, access.docId);
        const doc = yield* readDetails(tx, access);
        const affectedUserIds = unionOf(before, after);
        return {
          doc: doc ?? (yield* docVanished),
          affectedUserIds,
          changedUserIds: affectedUserIds,
          ownerInboxChanged: link.ownerInboxChanged,
        };
      }),
    );
  }).pipe(Effect.withSpan("moveDocToSpace"));
