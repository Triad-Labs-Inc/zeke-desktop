import { canEditWithDocRole, type DocKind, normalizeDocTitle } from "@zeke/shared/docRules";
import { canDeleteOthersSharedDoc } from "@zeke/shared/workspacePermissions";
import { and, eq, ne, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { DocFolderNotFound, lockOwnFolder } from "./docFolders.ts";
import { deletePublicLinkLocked } from "./docPublicLinkRows.ts";
import {
  type DocAccessFields,
  type DocDetails,
  type DocDetailsOptions,
  type DocRow,
  type DocSummary,
  readAudience,
  readDetails,
  readDocAccess,
  readDocAccesses,
  readSummary,
} from "./docReads.ts";
import { placeOnTop } from "./placeOrder.ts";
import { docImages, docs } from "./schema.ts";
import { lockSpaceRows, mayDeleteInSpace, readSpaceDeleteContext } from "./spaces.ts";
import {
  findWorkspaceMember,
  lockActor,
  lockActorAmong,
  makeWorkspaceMember,
  NotAWorkspaceMember,
  uuidShape,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/**
 * Docs: who has one, and its metadata. The text itself lives in the doc's
 * room (a Durable Object), which keeps the editing copy; this package keeps
 * who may open it. Reads are in `docReads.ts`, changes of the access list
 * in `docSharing.ts`.
 *
 * The doc check lives here, in {@link findDocAccess}: it is the only way to
 * get a {@link DocAccess}, as `findChannelAccess` is the only way to get a
 * `ChannelAccess`. An operation on one doc takes a `DocAccess`, never a
 * bare doc id; the one that must also reach a doc the caller has no role
 * on (`deleteDoc`, for an owner or admin) takes the `WorkspaceMember` and
 * checks it itself.
 *
 * Who has a doc:
 *
 * - its owner, always, with `edit`;
 * - with no `doc_access` entries it is Private: nobody else, owners and
 *   admins of the workspace included, can open it, delete it, or learn it
 *   exists;
 * - each entry gives its role to one active member of the workspace, or to
 *   everyone in one named channel (guests in it included). Someone
 *   reached by several entries gets the highest role (`edit` over
 *   `comment` over `view`), decided in SQL by `grantedRankOf` in
 *   `docReads.ts`.
 *
 * Every refusal to see a doc is the one error {@link NoDocAccess}: a doc
 * that does not exist, an id that is not a uuid, a doc of another
 * workspace, and a doc the person has no role on all look the same.
 *
 * The owner's folder (`folder_id`) is theirs alone: everyone else reads it
 * as `null`.
 *
 * Every write runs in one transaction that locks, in the lock order next
 * to `lockMemberRows` in `workspaces.ts`: the `workspace_members` rows of
 * the actor (and of the person a doc is shared with), then the `docs` row,
 * then reads the actor's role again under those locks. Inserting an entry
 * takes share locks on the channel or member row it references (the
 * foreign keys' checks), rows no write waits on while it holds a doc row.
 * Removing someone from the workspace deletes their entries through the
 * foreign key after locking their member row, which keeps the order too.
 */

/**
 * Proof that a person may open one doc, with their role on it, as our rows
 * said when it was read. Only {@link findDocAccess} builds one.
 *
 * Like `WorkspaceMember`, the class is not exported (`index.ts` exports its
 * type only), and the `private declare` brand makes the type nominal.
 */
class DocAccess implements DocAccessFields {
  declare private readonly brand: never;

  readonly workspaceId: string;
  readonly docId: string;
  readonly docKind: DocKind;
  readonly spaceId: string | null;
  readonly userId: string;
  readonly workspaceRole: DocAccessFields["workspaceRole"];
  readonly docRole: DocAccessFields["docRole"];
  readonly isOwner: boolean;
  readonly isShared: boolean;
  readonly formatVersion: number;
  readonly readAtMicros: number;

  constructor(fields: DocAccessFields) {
    this.workspaceId = fields.workspaceId;
    this.docId = fields.docId;
    this.docKind = fields.docKind;
    this.spaceId = fields.spaceId;
    this.userId = fields.userId;
    this.workspaceRole = fields.workspaceRole;
    this.docRole = fields.docRole;
    this.isOwner = fields.isOwner;
    this.isShared = fields.isShared;
    this.formatVersion = fields.formatVersion;
    this.readAtMicros = fields.readAtMicros;
    Object.freeze(this);
  }
}

export type { DocAccess };

/**
 * The person may not see this doc, or it does not exist. One error,
 * holding only its tag, for every case: see the top of this file.
 */
export class NoDocAccess extends Schema.TaggedError<
  NoDocAccess,
  { readonly brand: unique symbol }
>()("NoDocAccess", {}) {}

/**
 * The person sees the doc, but their role on it does not allow this: a
 * viewer or commenter renaming it, or anyone but its owner moving it or
 * changing its access list.
 */
export class DocRoleNotAllowed extends Schema.TaggedError<
  DocRoleNotAllowed,
  { readonly brand: unique symbol }
>()("DocRoleNotAllowed", {}) {}

/**
 * The doc cannot take this change of who has it: a doc in a Space (which
 * its Space's members have, with no access list, public link or folder),
 * or a deck or sheet, which stays private to its owner outside a Space
 * (`canHaveDocAccessList`).
 */
export class DocNotShareable extends Schema.TaggedError<
  DocNotShareable,
  { readonly brand: unique symbol }
>()("DocNotShareable", {}) {}

/**
 * The title is longer than `docTitleMaxLength` once trimmed, or holds a
 * character Postgres cannot store (`normalizeDocTitle`).
 */
export class DocTitleNotValid extends Schema.TaggedError<
  DocTitleNotValid,
  { readonly brand: unique symbol }
>()("DocTitleNotValid", {}) {}

/**
 * The person or channel to share with cannot hold an entry: not an active
 * member of the workspace, the doc's owner, a person a guest rule keeps
 * the owner from reaching (`canShareDocWithPerson`), a conversation, or a
 * channel the owner may not see. One error for every case, so the owner
 * learns nothing about people or channels they cannot reach.
 */
export class DocShareTargetInvalid extends Schema.TaggedError<
  DocShareTargetInvalid,
  { readonly brand: unique symbol }
>()("DocShareTargetInvalid", {}) {}

/** What {@link renameDoc} answers: the doc as the person sees it, and who has it, for the live notice. */
export interface RenamedDoc {
  readonly doc: DocSummary;
  readonly affectedUserIds: ReadonlyArray<string>;
}

/**
 * What {@link deleteDoc} answers, for the live notice and closing the doc's
 * room. No title: an admin may delete a Shared doc they could not open.
 */
export interface DeletedDoc {
  readonly id: string;
  readonly ownerId: string;
  readonly wasShared: boolean;
  /** Everyone who had the doc when it was deleted. */
  readonly affectedUserIds: ReadonlyArray<string>;
  /** Whether the owner's Inbox lost the item of a public link someone else turned on. */
  readonly ownerInboxChanged: boolean;
}

/**
 * Whether a doc of `kind` is one the caller's client can open: every kind
 * when it named none. A client that cannot open a kind must not learn such
 * a doc exists, or delete it unseen.
 */
const isOfKinds = (kind: DocKind, kinds: ReadonlyArray<DocKind> | undefined) =>
  kinds === undefined || kinds.includes(kind);

/**
 * Combined workspace membership and doc access check in a single query.
 *
 * Keeps the exact error precedence of `findWorkspaceMember` followed by
 * `findDocAccess`: an invalid workspace id or inactive/missing membership
 * fails with {@link NotAWorkspaceMember} even when `docId` is invalid, and
 * an active member who cannot see `docId` fails with {@link NoDocAccess}.
 * Returns both the verified {@link WorkspaceMember} and {@link DocAccess}.
 */
export const findDocAccessForUser = (input: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly docId: string;
  /** The kinds the caller's client can open; a doc of another kind is {@link NoDocAccess}. */
  readonly kinds?: ReadonlyArray<DocKind> | undefined;
}): Effect.Effect<
  { readonly member: WorkspaceMember; readonly access: DocAccess },
  NotAWorkspaceMember | NoDocAccess | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId) || input.userId.includes("\u0000")) {
      return yield* new NotAWorkspaceMember();
    }
    if (!uuidShape.test(input.docId)) {
      yield* findWorkspaceMember({ workspaceId: input.workspaceId, userId: input.userId });
      return yield* new NoDocAccess();
    }
    const drizzle = drizzleOf(yield* Database);
    const read = yield* readDocAccess(drizzle, input.workspaceId, input.userId, input.docId);
    if (read.kind === "not-member") {
      return yield* new NotAWorkspaceMember();
    }
    if (read.kind !== "access" || !isOfKinds(read.doc.kind, input.kinds)) {
      return yield* new NoDocAccess();
    }
    return {
      member: makeWorkspaceMember({
        workspaceId: read.access.workspaceId,
        userId: read.access.userId,
        role: read.access.workspaceRole,
      }),
      access: new DocAccess(read.access),
    };
  }).pipe(Effect.withSpan("findDocAccessForUser"));

/**
 * The doc check: reads, in one query scoped by `member.workspaceId`, the
 * person's `workspace_members` row again, the doc `docId` names, and the
 * role its entries give them.
 *
 * Fails with {@link NotAWorkspaceMember} when the person's member row is
 * gone or no longer active, as `findChannelAccess` does. Every other
 * refusal is {@link NoDocAccess}, an id that is not a uuid included, which
 * is never sent to Postgres, and a doc of a kind not in `options.kinds`.
 */
export const findDocAccess = (
  member: WorkspaceMember,
  docId: string,
  options: { readonly kinds?: ReadonlyArray<DocKind> } = {},
): Effect.Effect<DocAccess, NotAWorkspaceMember | NoDocAccess | DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(docId)) {
      return yield* new NoDocAccess();
    }
    const { access } = yield* findDocAccessForUser({
      workspaceId: member.workspaceId,
      userId: member.userId,
      docId,
      kinds: options.kinds,
    });
    return access;
  }).pipe(Effect.withSpan("findDocAccess"));

/**
 * {@link findDocAccess} for many docs in one query, by the same rules: the
 * docs of `docIds` the person may open, by id in lower case. One that does
 * not exist, that they may not see, of another workspace, or whose id is
 * not a uuid is not in the answer, and nothing tells those apart.
 */
export const findDocAccesses = (
  member: WorkspaceMember,
  docIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlyMap<string, DocAccess>, NotAWorkspaceMember | DatabaseError, Database> =>
  Effect.gen(function* () {
    const ids = [...new Set(docIds.filter((id) => uuidShape.test(id)))];
    const accesses = new Map<string, DocAccess>();
    if (ids.length === 0) {
      return accesses;
    }
    const drizzle = drizzleOf(yield* Database);
    for (const read of yield* readDocAccesses(drizzle, member.workspaceId, member.userId, ids)) {
      if (read.kind === "not-member") {
        return yield* new NotAWorkspaceMember();
      }
      if (read.kind === "access") {
        accesses.set(read.doc.id, new DocAccess(read.access));
      }
    }
    return accesses;
  }).pipe(Effect.withSpan("findDocAccesses"));

/** The doc a write locked, and what the actor may do with it under those locks. */
type LockedDoc =
  | { readonly kind: "not-found" }
  | { readonly kind: "no-access"; readonly doc: DocRow; readonly isShared: boolean }
  | {
      readonly kind: "access";
      readonly doc: DocRow;
      readonly isShared: boolean;
      readonly access: DocAccess;
    };

/**
 * Locks the `docs` row (caller already holds `workspace_members` lock in lock
 * order) and re-reads `userId`'s access to it under that lock. Shared by
 * {@link lockDoc} and `moveDocToSpace`.
 */
export const lockDocRow = (
  tx: Transaction,
  workspaceId: string,
  userId: string,
  docId: string,
): Effect.Effect<LockedDoc, DatabaseError> =>
  Effect.gen(function* () {
    const [locked] = yield* tx
      .select({ id: docs.id })
      .from(docs)
      .where(and(eq(docs.workspaceId, workspaceId), eq(docs.id, docId)))
      .for("update")
      .pipe(Effect.mapError(toDatabaseError));
    if (locked === undefined) {
      return { kind: "not-found" };
    }
    const read = yield* readDocAccess(tx, workspaceId, userId, docId);
    if (read.kind === "not-member") {
      // The member row is locked and was active a statement ago.
      return yield* Effect.die(new Error("A locked active member row was not read as one."));
    }
    return read.kind === "access" ? { ...read, access: new DocAccess(read.access) } : read;
  });

/**
 * The checks every write to one doc starts with, inside its transaction,
 * in the lock order at the top of this file: locks the member rows of the
 * actor and of `otherUserIds`, refuses an actor who is no longer active,
 * locks the `spaces` rows of `spaceIds` (for a write that also writes other
 * docs), locks the doc row, and reads the actor's access again under those locks.
 * It is up to the caller which error a `not-found` or `no-access` is.
 */
export const lockDoc = (
  tx: Transaction,
  workspaceId: string,
  userId: string,
  docId: string,
  otherUserIds: ReadonlyArray<string> = [],
  spaceIds: ReadonlyArray<string> = [],
) =>
  Effect.gen(function* () {
    const { actor, memberRows } = yield* lockActorAmong(tx, workspaceId, userId, otherUserIds);
    yield* lockSpaceRows(tx, workspaceId, spaceIds, "update");
    const doc = yield* lockDocRow(tx, workspaceId, userId, docId);
    return { actor, memberRows, doc };
  });

/** {@link lockDoc} for a write that needs the actor to be the doc's owner. */
export const lockOwnDoc = (
  tx: Transaction,
  access: DocAccess,
  otherUserIds: ReadonlyArray<string> = [],
  spaceIds: ReadonlyArray<string> = [],
) =>
  Effect.gen(function* () {
    const locked = yield* lockDoc(
      tx,
      access.workspaceId,
      access.userId,
      access.docId,
      otherUserIds,
      spaceIds,
    );
    if (locked.doc.kind !== "access") {
      return yield* new NoDocAccess();
    }
    if (!locked.doc.access.isOwner) {
      return yield* new DocRoleNotAllowed();
    }
    return { actor: locked.actor, memberRows: locked.memberRows, access: locked.doc.access };
  });

/**
 * {@link lockOwnDoc} for a write that only applies outside a Space (per-doc
 * folders): refuses a doc in a Space with {@link DocNotShareable}.
 */
export const lockOwnDocOutsideSpace = (
  tx: Transaction,
  access: DocAccess,
  otherUserIds: ReadonlyArray<string> = [],
) =>
  Effect.gen(function* () {
    const locked = yield* lockOwnDoc(tx, access, otherUserIds);
    if (locked.access.spaceId !== null) {
      return yield* new DocNotShareable();
    }
    return locked;
  });

/**
 * {@link lockDoc} for a write that needs the actor to edit the doc: its
 * owner or an editor, as their role reads under the doc's lock.
 */
export const lockDocForEdit = (tx: Transaction, access: DocAccess) =>
  Effect.gen(function* () {
    const locked = yield* lockDoc(tx, access.workspaceId, access.userId, access.docId);
    if (locked.doc.kind !== "access") {
      return yield* new NoDocAccess();
    }
    if (!canEditWithDocRole(locked.doc.access.docRole)) {
      return yield* new DocRoleNotAllowed();
    }
    return locked.doc.access;
  });

/** What {@link raiseDocFormatVersion} answers: the doc's stored format now, and whether it rose. */
export interface DocFormatRaised {
  readonly formatVersion: number;
  readonly formatVersionUpgraded: boolean;
}

/**
 * Raises the stored format of the doc `locked` names to at least
 * `version`, inside the transaction that holds its row locked (`locked`
 * was read under that lock, so its `formatVersion` is current). Never
 * lowers it, and leaves `updated_at` alone: the doc's list order moves
 * with its changes, not its format. One statement, or none when the doc
 * already is at `version`.
 */
export const raiseDocFormatVersion = (
  tx: Transaction,
  locked: DocAccess,
  version: number,
): Effect.Effect<DocFormatRaised, DatabaseError> =>
  locked.formatVersion >= version
    ? Effect.succeed({ formatVersion: locked.formatVersion, formatVersionUpgraded: false })
    : tx
        .execute(
          sql`update ${docs} set format_version = greatest(format_version, ${version}::integer)
            where ${docs.workspaceId} = ${locked.workspaceId}::uuid
              and ${docs.id} = ${locked.docId}::uuid`,
        )
        .pipe(
          Effect.mapError(toDatabaseError),
          Effect.as({ formatVersion: version, formatVersionUpgraded: true }),
        );

/**
 * Raises the stored format of the doc `access` names to at least
 * `version`, for its owner or an editor (as their role reads under the
 * doc's lock): a version opened as a new doc keeps the format its text
 * was saved in, so an app that cannot read it opens the copy read-only.
 * Never lowers it. One transaction: the lock, then at most one statement.
 */
export const raiseDocFormat = (
  access: DocAccess,
  version: number,
): Effect.Effect<
  DocFormatRaised,
  DocRoleNotAllowed | NoDocAccess | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.flatMap(lockDocForEdit(tx, access), (locked) =>
        raiseDocFormatVersion(tx, locked, version),
      ),
    );
  }).pipe(Effect.withSpan("raiseDocFormat"));

export const titleOrFail = (title: string) => {
  const normalized = normalizeDocTitle(title);
  return normalized === null ? Effect.fail(new DocTitleNotValid()) : Effect.succeed(normalized);
};

/** For a read of a doc the same transaction holds locked. */
export const docVanished = Effect.die(new Error("A doc row vanished inside its own transaction."));

/**
 * Inside a write that holds the owner's member row: inserts one doc and
 * answers it as its owner sees it in their list.
 */
export const insertDoc = (
  tx: Transaction,
  values: {
    /** An id chosen before the row (a publish's, `spacePublishes.ts`); a new one when left out. */
    readonly id?: string;
    readonly workspaceId: string;
    readonly ownerId: string;
    readonly folderId: string | null;
    readonly spaceId: string | null;
    /** A folder of `spaceId`; none when left out. */
    readonly spaceFolderId?: string | null;
    readonly kind: DocKind | undefined;
    /** The stored format; the first when `undefined`. */
    readonly formatVersion: number | undefined;
    readonly title: string;
  },
) =>
  Effect.gen(function* () {
    const [created] = yield* tx
      .insert(docs)
      .values(values)
      .returning({ id: docs.id })
      .pipe(Effect.mapError(toDatabaseError));
    if (created === undefined) {
      return yield* Effect.die(new Error("Creating a doc returned no row."));
    }
    const summary = yield* readSummary(tx, values.workspaceId, values.ownerId, created.id);
    return summary ?? (yield* docVanished);
  });

/**
 * Creates a Private doc owned by the member, optionally in one of their
 * own folders ({@link DocFolderNotFound} for any other). Every role may,
 * guests included.
 */
export const createDoc = (
  member: WorkspaceMember,
  input: {
    readonly title?: string;
    readonly folderId?: string | null;
    readonly kind?: DocKind;
    /** The stored format of a doc started from a given state; the first when left out. */
    readonly formatVersion?: number;
  },
): Effect.Effect<
  DocSummary,
  DocTitleNotValid | DocFolderNotFound | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const title = yield* titleOrFail(input.title ?? "");
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockActor(tx, member);
        const folderId =
          input.folderId === undefined || input.folderId === null
            ? null
            : yield* lockOwnFolder(tx, member.workspaceId, member.userId, input.folderId);
        return yield* insertDoc(tx, {
          workspaceId: member.workspaceId,
          ownerId: member.userId,
          folderId,
          spaceId: null,
          kind: input.kind,
          formatVersion: input.formatVersion,
          title,
        });
      }),
    );
  }).pipe(Effect.withSpan("createDoc"));

/**
 * One doc with its owner and access list as the person may see it
 * ({@link DocDetails}). Fails with {@link NoDocAccess} when the doc is gone,
 * or the person no longer has a role on it, since `access` was read.
 */
export const getDoc = (
  access: DocAccess,
  options: DocDetailsOptions = {},
): Effect.Effect<DocDetails, NoDocAccess | DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    // One snapshot for the caller's role and the access list, so a person
    // removed between the two reads never sees entries added after.
    const details = yield* inTransaction(drizzle, (tx) => readDetails(tx, access, options), {
      isolationLevel: "repeatable read",
      accessMode: "read only",
    });
    if (details === undefined) {
      return yield* new NoDocAccess();
    }
    return details;
  }).pipe(Effect.withSpan("getDoc"));

/**
 * Renames the doc. Its owner and editors may, as their role says inside the
 * write.
 */
export const renameDoc = (
  access: DocAccess,
  input: { readonly title: string },
): Effect.Effect<
  RenamedDoc,
  DocTitleNotValid | DocRoleNotAllowed | NoDocAccess | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const title = yield* titleOrFail(input.title);
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockDocForEdit(tx, access);
        yield* tx
          .update(docs)
          .set({ title })
          .where(and(eq(docs.workspaceId, access.workspaceId), eq(docs.id, access.docId)))
          .pipe(Effect.mapError(toDatabaseError));
        const doc = yield* readSummary(tx, access.workspaceId, access.userId, access.docId);
        return {
          doc: doc ?? (yield* docVanished),
          affectedUserIds: yield* readAudience(tx, access.workspaceId, access.docId),
        };
      }),
    );
  }).pipe(Effect.withSpan("renameDoc"));

/**
 * Moves the doc into one of its owner's folders, or out of any with
 * `null`, on top of what is there. Its owner only. A shared doc keeps its
 * folder, which only its owner sees, and moves between them without
 * changing who has it. Arranging is not an edit: `updated_at` stays.
 */
export const moveDocToFolder = (
  access: DocAccess,
  input: { readonly folderId: string | null },
): Effect.Effect<
  DocSummary,
  | DocFolderNotFound
  | DocRoleNotAllowed
  | DocNotShareable
  | NoDocAccess
  | NotAWorkspaceMember
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockOwnDocOutsideSpace(tx, access);
        const folderId =
          input.folderId === null
            ? null
            : yield* lockOwnFolder(tx, access.workspaceId, access.userId, input.folderId);
        const moved = yield* tx
          .update(docs)
          .set({ folderId, position: null, updatedAt: sql`${docs.updatedAt}` })
          .where(
            and(
              eq(docs.workspaceId, access.workspaceId),
              eq(docs.id, access.docId),
              // Already there: it keeps its place.
              sql`${docs.folderId} is distinct from ${folderId}::uuid`,
            ),
          )
          .returning({ id: docs.id })
          .pipe(Effect.mapError(toDatabaseError));
        if (moved.length > 0) {
          yield* placeOnTop(
            tx,
            {
              kind: "own",
              workspaceId: access.workspaceId,
              ownerId: access.userId,
              folderId,
            },
            access.docId,
          );
        }
        const doc = yield* readSummary(tx, access.workspaceId, access.userId, access.docId);
        return doc ?? (yield* docVanished);
      }),
    );
  }).pipe(Effect.withSpan("moveDocToFolder"));

/**
 * Deletes a doc for good, with its access list, comments, versions and
 * list of link preview pages; its images turn `removing` for the sweep.
 *
 * - For a doc in a Space: its owner or the Space's creator may delete it,
 *   each while an active member of the Space. When neither is one any more,
 *   anyone in the Space with `edit` may, so no document is left that nobody
 *   can delete. Anyone outside the Space — workspace owners and admins
 *   included — fails with {@link NoDocAccess}; other Space members fail
 *   with {@link WorkspaceRoleNotAllowed}.
 * - Outside a Space: its owner may; so may an owner or admin of the workspace
 *   (`canDeleteOthersSharedDoc`) when it is Shared, whether or not they are
 *   on its list. A Private doc of someone else is {@link NoDocAccess} to
 *   everyone, as if it did not exist; someone else who has the doc is
 *   refused with {@link WorkspaceRoleNotAllowed}.
 *
 * A doc of a kind not in `options.kinds` is {@link NoDocAccess} to everyone.
 */
export const deleteDoc = (
  member: WorkspaceMember,
  docId: string,
  options: { readonly kinds?: ReadonlyArray<DocKind> } = {},
): Effect.Effect<
  DeletedDoc,
  NoDocAccess | WorkspaceRoleNotAllowed | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(docId)) {
      return yield* new NoDocAccess();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, doc } = yield* lockDoc(tx, member.workspaceId, member.userId, docId);
        if (doc.kind === "not-found" || !isOfKinds(doc.doc.kind, options.kinds)) {
          return yield* new NoDocAccess();
        }
        const isOwner = doc.doc.ownerId === member.userId;
        if (doc.doc.spaceId !== null) {
          if (doc.kind !== "access") {
            return yield* new NoDocAccess();
          }
          const { createdBy, privilegedStillIn } = yield* readSpaceDeleteContext(
            tx,
            member.workspaceId,
            doc.doc.spaceId,
            doc.doc.ownerId,
          );
          if (
            !mayDeleteInSpace({
              isPrivileged: isOwner || createdBy === member.userId,
              privilegedStillIn,
              role: doc.access.docRole,
            })
          ) {
            return yield* new WorkspaceRoleNotAllowed();
          }
        } else {
          if (!isOwner && !doc.isShared) {
            return yield* new NoDocAccess();
          }
          if (!isOwner && !canDeleteOthersSharedDoc(actor.role)) {
            return yield* doc.kind === "access" ? new WorkspaceRoleNotAllowed() : new NoDocAccess();
          }
        }
        const affectedUserIds = yield* readAudience(tx, member.workspaceId, docId);
        // The foreign key would delete the link too; this reads whose it was.
        const link = yield* deletePublicLinkLocked(tx, member.workspaceId, docId, doc.doc.ownerId);
        // The doc's images start their removal before the doc goes, so their
        // rows (whose `doc_id` the foreign key then clears) stay for the
        // sweep to delete their bytes, and stop counting toward the pool.
        yield* tx
          .update(docImages)
          .set({ status: "removing", removingAt: sql`now()` })
          .where(
            and(
              eq(docImages.workspaceId, member.workspaceId),
              eq(docImages.docId, docId),
              ne(docImages.status, "removing"),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        yield* tx
          .delete(docs)
          .where(and(eq(docs.workspaceId, member.workspaceId), eq(docs.id, docId)))
          .pipe(Effect.mapError(toDatabaseError));
        return {
          id: doc.doc.id,
          ownerId: doc.doc.ownerId,
          wasShared: doc.isShared,
          affectedUserIds,
          ownerInboxChanged: link.ownerInboxChanged,
        };
      }),
    );
  }).pipe(Effect.withSpan("deleteDoc"));
