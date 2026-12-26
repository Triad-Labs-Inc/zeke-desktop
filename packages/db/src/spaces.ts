import {
  canEditWithDocRole,
  type DocAccessRole,
  normalizeSpaceDescription,
  normalizeSpaceName,
} from "@zeke/shared/docRules";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { alias } from "drizzle-orm/pg-core";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import type { DocAccess } from "./docs.ts";
import {
  docs,
  spaceMembers,
  spaces,
  users,
  type WorkspaceRole,
  workspaceMembers,
} from "./schema.ts";
import { isShareablePerson, unionOf } from "./shareTargets.ts";
import { readFoldersOfSpacesOf, readSpaceFolders, type SpaceFolder } from "./spaceFolderRows.ts";
import { dropUnfinishedPublishesLocked } from "./spacePublishDrops.ts";
import {
  activeMember,
  findWorkspaceMember,
  lockActorAmong,
  makeWorkspaceMember,
  NotAWorkspaceMember,
  uuidShape,
  type WorkspaceMember,
} from "./workspaces.ts";

/**
 * Spaces: shared collections of documents inside one workspace.
 *
 * A Space has no owner role: every member — the creator included — holds a row
 * in `space_members` with a role from `docAccessRoles` (`view`, `comment`,
 * `edit`). Anyone with `edit` renames or describes the Space and manages
 * members; a Space
 * always keeps at least one active `edit` member across Space membership
 * writes (`spaceMembers.ts`). Only `spaces.created_by` may delete the Space
 * while they remain an active member; once they are not, anyone with `edit`
 * may.
 *
 * A document in a Space takes its role from the person's Space membership and
 * from nothing else (`roleFor` in `docReads.ts`).
 *
 * Every Space operation takes a {@link SpaceAccess} built only by
 * {@link findSpaceAccess} or {@link findSpaceAccessForUser}, never a bare
 * space id. Workspace owners and admins who are not members of a Space get the
 * same {@link NoSpaceAccess} as a Space that does not exist.
 */

/** What a `SpaceAccess` holds. */
interface SpaceAccessFields {
  readonly workspaceId: string;
  readonly spaceId: string;
  readonly userId: string;
  readonly workspaceRole: WorkspaceRole;
  readonly spaceRole: DocAccessRole;
}

/**
 * Proof that a person belongs to one Space, with their role in it, as our rows
 * said when it was read. Only {@link findSpaceAccess} and
 * {@link findSpaceAccessForUser} build one.
 *
 * Like `WorkspaceMember` and `DocAccess`, the class is not exported
 * (`index.ts` exports its type only), and the `private declare` brand makes
 * the type nominal.
 */
class SpaceAccess implements SpaceAccessFields {
  declare private readonly brand: never;

  readonly workspaceId: string;
  readonly spaceId: string;
  readonly userId: string;
  readonly workspaceRole: WorkspaceRole;
  readonly spaceRole: DocAccessRole;

  constructor(fields: SpaceAccessFields) {
    this.workspaceId = fields.workspaceId;
    this.spaceId = fields.spaceId;
    this.userId = fields.userId;
    this.workspaceRole = fields.workspaceRole;
    this.spaceRole = fields.spaceRole;
    Object.freeze(this);
  }
}

export type { SpaceAccess };

/**
 * The person is not a member of this Space, or it does not exist: one error
 * for every case (non-uuid, other workspace, missing, non-member — workspace
 * owners and admins included).
 */
export class NoSpaceAccess extends Schema.TaggedError<
  NoSpaceAccess,
  { readonly brand: unique symbol }
>()("NoSpaceAccess", {}) {}

/**
 * The person is in the Space, but their role does not allow this: a viewer or
 * commenter renaming, changing members, or creating/moving a doc; someone
 * other than the creator deleting while the creator is still a member; or
 * calling `removeSpaceMember` on oneself (leaving is `leaveSpace`).
 */
export class SpaceRoleNotAllowed extends Schema.TaggedError<
  SpaceRoleNotAllowed,
  { readonly brand: unique symbol }
>()("SpaceRoleNotAllowed", {}) {}

/**
 * Removing, leaving, or lowering this member's role would leave the Space with
 * no active member who can edit.
 */
export class SpaceLastEditor extends Schema.TaggedError<
  SpaceLastEditor,
  { readonly brand: unique symbol }
>()("SpaceLastEditor", {}) {}

/** The Space name is blank, longer than `spaceNameMaxLength`, or unstorable in Postgres. */
export class SpaceNameNotValid extends Schema.TaggedError<
  SpaceNameNotValid,
  { readonly brand: unique symbol }
>()("SpaceNameNotValid", {}) {}

/** The Space description is longer than `spaceDescriptionMaxLength`, or unstorable in Postgres. */
export class SpaceDescriptionNotValid extends Schema.TaggedError<
  SpaceDescriptionNotValid,
  { readonly brand: unique symbol }
>()("SpaceDescriptionNotValid", {}) {}

/**
 * The person to add or update in a Space cannot hold a membership row: not an
 * active member of the workspace, or blocked by the guest channel-sharing rule
 * (`canShareDocWithPerson`).
 */
export class SpaceMemberTargetInvalid extends Schema.TaggedError<
  SpaceMemberTargetInvalid,
  { readonly brand: unique symbol }
>()("SpaceMemberTargetInvalid", {}) {}

/** One active member of a Space, as Space details show them. */
export interface SpaceMemberDetails {
  readonly userId: string;
  readonly name: string;
  readonly image: string | null;
  readonly role: DocAccessRole;
}

/** A Space as one member sees it in their list. */
export interface SpaceSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly createdBy: string | null;
  readonly role: DocAccessRole;
  /** Whether the caller may delete this Space now (creator while a member, else any editor). */
  readonly canDelete: boolean;
  readonly memberCount: number;
  /** Its key in the caller's own list of Spaces (`arrangeSpace`). */
  readonly position: string | null;
  /** Its folders, by name. */
  readonly folders: ReadonlyArray<SpaceFolder>;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** A Space with its active members list. */
export interface SpaceDetails extends SpaceSummary {
  readonly members: ReadonlyArray<SpaceMemberDetails>;
}

/** What {@link updateSpace} answers. */
export interface SpaceUpdated {
  readonly space: SpaceDetails;
  readonly affectedUserIds: ReadonlyArray<string>;
}

/** What {@link deleteSpace} answers: the detached doc ids and everyone affected. */
export interface DeletedSpace {
  readonly id: string;
  readonly docIds: ReadonlyArray<string>;
  readonly affectedUserIds: ReadonlyArray<string>;
  /** Everyone whose role on `docIds` changed: all of `affectedUserIds`. */
  readonly changedUserIds: ReadonlyArray<string>;
  /** The rooms of unfinished publishes into the Space, dropped with it: wipe them. */
  readonly droppedPublishDocIds: ReadonlyArray<string>;
}

/** What {@link SpaceDetails} needs of a Space beside its people and folders. */
export interface SpaceRow {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly createdBy: string | null;
  /** The reader's own, from their `space_members` row. */
  readonly position: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** The `spaces` columns every read of a {@link SpaceRow} selects. */
const spaceRowColumns = {
  id: spaces.id,
  name: spaces.name,
  description: spaces.description,
  createdBy: spaces.createdBy,
  createdAt: spaces.createdAt,
  updatedAt: spaces.updatedAt,
};

type Db = EffectPgDatabase | Transaction;

const spaceNameOrFail = (name: string) => {
  const normalized = normalizeSpaceName(name);
  return normalized === null ? Effect.fail(new SpaceNameNotValid()) : Effect.succeed(normalized);
};

const spaceDescriptionOrFail = (description: string | null) => {
  const normalized = normalizeSpaceDescription(description);
  return normalized === undefined
    ? Effect.fail(new SpaceDescriptionNotValid())
    : Effect.succeed(normalized);
};

/**
 * The one deletion rule of a Space and of a document in one: the caller may
 * delete when they are privileged (the Space's creator; for a document, its
 * owner too), and otherwise only with `edit` once no privileged person is an
 * active member of the Space any more (`privilegedStillIn`), so nothing is
 * left that nobody can delete. The caller is always an active member of the
 * Space.
 */
export const mayDeleteInSpace = (input: {
  readonly isPrivileged: boolean;
  readonly privilegedStillIn: boolean;
  readonly role: DocAccessRole;
}) => input.isPrivileged || (!input.privilegedStillIn && canEditWithDocRole(input.role));

const byMemberName = (first: SpaceMemberDetails, second: SpaceMemberDetails) => {
  if (first.name !== second.name) return first.name < second.name ? -1 : 1;
  return first.userId < second.userId ? -1 : first.userId > second.userId ? 1 : 0;
};

/**
 * Builds {@link SpaceDetails} from an already-read `spaces` row, active
 * `members` list, as {@link readSpaceMembers} orders it, and `folders`.
 */
export const buildSpaceDetails = (
  space: SpaceRow,
  userId: string,
  role: DocAccessRole,
  members: ReadonlyArray<SpaceMemberDetails>,
  folders: ReadonlyArray<SpaceFolder>,
): SpaceDetails => ({
  ...space,
  role,
  canDelete: mayDeleteInSpace({
    isPrivileged: space.createdBy === userId,
    privilegedStillIn: members.some((member) => member.userId === space.createdBy),
    role,
  }),
  memberCount: members.length,
  folders,
  members,
});

/** Active members of `spaceId` (the one canonical Space-membership read). */
export const readSpaceMembers = (db: Db, workspaceId: string, spaceId: string) =>
  db
    .select({
      userId: spaceMembers.userId,
      name: users.name,
      image: users.image,
      role: spaceMembers.role,
    })
    .from(spaceMembers)
    .innerJoin(
      workspaceMembers,
      and(
        eq(workspaceMembers.workspaceId, spaceMembers.workspaceId),
        eq(workspaceMembers.userId, spaceMembers.userId),
        activeMember,
      ),
    )
    .innerJoin(users, eq(users.id, spaceMembers.userId))
    .where(and(eq(spaceMembers.workspaceId, workspaceId), eq(spaceMembers.spaceId, spaceId)))
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => rows.toSorted(byMemberName)),
    );

/** Every doc id currently inside `spaceId`, sorted. */
export const readSpaceDocIds = (db: Db, workspaceId: string, spaceId: string) =>
  db
    .select({ id: docs.id })
    .from(docs)
    .where(and(eq(docs.workspaceId, workspaceId), eq(docs.spaceId, spaceId)))
    .orderBy(asc(docs.id))
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => rows.map((row) => row.id)),
    );

type SpaceAccessRead =
  | { readonly kind: "not-member" }
  | { readonly kind: "no-access" }
  | { readonly kind: "access"; readonly access: SpaceAccessFields; readonly space: SpaceRow };

/**
 * `userId`'s active member row in `workspaceId`, with the Space `spaceId`
 * names there and their membership of it. A Space that does not exist and a
 * Space they are not in are the same `no-access`.
 */
export const readSpaceAccess = (
  db: Db,
  workspaceId: string,
  userId: string,
  spaceId: string,
): Effect.Effect<SpaceAccessRead, DatabaseError> =>
  Effect.gen(function* () {
    const [row] = yield* db
      .select({
        workspaceId: workspaceMembers.workspaceId,
        userId: workspaceMembers.userId,
        workspaceRole: workspaceMembers.role,
        memberRole: spaceMembers.role,
        position: spaceMembers.position,
        space: spaceRowColumns,
      })
      .from(workspaceMembers)
      .leftJoin(
        spaces,
        and(eq(spaces.workspaceId, workspaceMembers.workspaceId), eq(spaces.id, spaceId)),
      )
      .leftJoin(
        spaceMembers,
        and(
          eq(spaceMembers.spaceId, spaces.id),
          eq(spaceMembers.workspaceId, spaces.workspaceId),
          eq(spaceMembers.userId, workspaceMembers.userId),
        ),
      )
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspaceId),
          eq(workspaceMembers.userId, userId),
          activeMember,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return { kind: "not-member" };
    }
    if (row.space === null || row.memberRole === null) {
      return { kind: "no-access" };
    }
    return {
      kind: "access",
      access: {
        workspaceId: row.workspaceId,
        spaceId: row.space.id,
        userId: row.userId,
        workspaceRole: row.workspaceRole,
        spaceRole: row.memberRole,
      },
      space: { ...row.space, position: row.position },
    };
  });

/**
 * What deleting a document in `spaceId` owned by `ownerId` needs, in one
 * query: who created the Space (`null` when nobody, or no such Space), and
 * whether the owner or the creator is an active member of it now
 * ({@link mayDeleteInSpace}).
 */
export const readSpaceDeleteContext = (
  db: Db,
  workspaceId: string,
  spaceId: string,
  ownerId: string,
) =>
  db
    .select({ createdBy: spaces.createdBy, activeUserId: workspaceMembers.userId })
    .from(spaces)
    .leftJoin(
      spaceMembers,
      and(
        eq(spaceMembers.workspaceId, spaces.workspaceId),
        eq(spaceMembers.spaceId, spaces.id),
        or(eq(spaceMembers.userId, ownerId), eq(spaceMembers.userId, spaces.createdBy)),
      ),
    )
    .leftJoin(
      workspaceMembers,
      and(
        eq(workspaceMembers.workspaceId, spaceMembers.workspaceId),
        eq(workspaceMembers.userId, spaceMembers.userId),
        activeMember,
      ),
    )
    .where(and(eq(spaces.workspaceId, workspaceId), eq(spaces.id, spaceId)))
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => ({
        createdBy: rows[0]?.createdBy ?? null,
        privilegedStillIn: rows.some((row) => row.activeUserId !== null),
      })),
    );

/**
 * Combined workspace membership and Space access check in a single query.
 * Keeps the exact error precedence of `findWorkspaceMember` followed by
 * `findSpaceAccess`: `NotAWorkspaceMember` before `NoSpaceAccess`.
 */
export const findSpaceAccessForUser = (input: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly spaceId: string;
}): Effect.Effect<
  { readonly member: WorkspaceMember; readonly access: SpaceAccess },
  NotAWorkspaceMember | NoSpaceAccess | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId) || input.userId.includes("\u0000")) {
      return yield* new NotAWorkspaceMember();
    }
    if (!uuidShape.test(input.spaceId)) {
      yield* findWorkspaceMember({ workspaceId: input.workspaceId, userId: input.userId });
      return yield* new NoSpaceAccess();
    }
    const drizzle = drizzleOf(yield* Database);
    const read = yield* readSpaceAccess(drizzle, input.workspaceId, input.userId, input.spaceId);
    if (read.kind === "not-member") {
      return yield* new NotAWorkspaceMember();
    }
    if (read.kind !== "access") {
      return yield* new NoSpaceAccess();
    }
    return {
      member: makeWorkspaceMember({
        workspaceId: read.access.workspaceId,
        userId: read.access.userId,
        role: read.access.workspaceRole,
      }),
      access: new SpaceAccess(read.access),
    };
  }).pipe(Effect.withSpan("findSpaceAccessForUser"));

/**
 * The Space check: verifies the member is still active in `member.workspaceId`
 * and has a row in `space_members` for `spaceId`. A `spaceId` that is not a
 * uuid is {@link NoSpaceAccess} without a query, as `findDocAccess` does.
 */
export const findSpaceAccess = (
  member: WorkspaceMember,
  spaceId: string,
): Effect.Effect<SpaceAccess, NotAWorkspaceMember | NoSpaceAccess | DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(spaceId)) {
      return yield* new NoSpaceAccess();
    }
    const { access } = yield* findSpaceAccessForUser({
      workspaceId: member.workspaceId,
      userId: member.userId,
      spaceId,
    });
    return access;
  }).pipe(Effect.withSpan("findSpaceAccess"));

/** A doc in a Space, whose `DocAccess` came from the person's membership of it. */
export type DocInSpace = DocAccess & { readonly spaceId: string };

/**
 * Locks the `spaces` rows of `spaceIds` in one statement, in id order, as a
 * departure and the editors sweep take several (`spaceSettling.ts`), and
 * answers the ids that exist. After the member rows, before any `docs` row.
 */
export const lockSpaceRows = (
  tx: Transaction,
  workspaceId: string,
  spaceIds: ReadonlyArray<string>,
  mode: "update" | "share",
) =>
  spaceIds.length === 0
    ? Effect.succeed([])
    : tx
        .select({ id: spaces.id })
        .from(spaces)
        .where(and(eq(spaces.workspaceId, workspaceId), inArray(spaces.id, [...spaceIds])))
        .orderBy(asc(spaces.id))
        .for(mode)
        .pipe(
          Effect.mapError(toDatabaseError),
          Effect.map((rows) => rows.map((row) => row.id)),
        );

/**
 * The checks every Space write starts with, inside its transaction: locks the
 * member rows of the actor and of `otherUserIds` ({@link lockActorAmong}),
 * locks the `spaces` row, and reads the actor's Space access again under
 * those locks. `mode` is the row lock on `spaces`: `"update"` for a write
 * that changes the Space or its members (writers serialize), `"share"` for
 * one that only needs it to stay put, such as adding a document to it. A
 * write that starts from a doc of the Space passes its {@link DocInSpace}.
 * `otherSpaceIds` are locked with it, unchecked: the Space a doc leaves.
 */
export const lockSpace = (
  tx: Transaction,
  access: SpaceAccess | DocInSpace,
  mode: "update" | "share",
  otherUserIds: ReadonlyArray<string> = [],
  otherSpaceIds: ReadonlyArray<string> = [],
) =>
  Effect.gen(function* () {
    const { actor, memberRows } = yield* lockActorAmong(
      tx,
      access.workspaceId,
      access.userId,
      otherUserIds,
    );
    const locked = yield* lockSpaceRows(
      tx,
      access.workspaceId,
      [access.spaceId, ...otherSpaceIds],
      mode,
    );
    if (!locked.includes(access.spaceId)) {
      return yield* new NoSpaceAccess();
    }
    const read = yield* readSpaceAccess(tx, access.workspaceId, access.userId, access.spaceId);
    if (read.kind === "not-member") {
      // The member row is locked and was active a statement ago.
      return yield* Effect.die(new Error("A locked active member row was not read as one."));
    }
    if (read.kind !== "access") {
      return yield* new NoSpaceAccess();
    }
    return { actor, memberRows, space: read.space, access: new SpaceAccess(read.access) };
  });

/** {@link lockSpace} requiring the actor to have `edit` role in the Space. */
export const lockSpaceForEdit = (
  tx: Transaction,
  access: SpaceAccess | DocInSpace,
  mode: "update" | "share",
  otherUserIds: ReadonlyArray<string> = [],
  otherSpaceIds: ReadonlyArray<string> = [],
) =>
  Effect.gen(function* () {
    const locked = yield* lockSpace(tx, access, mode, otherUserIds, otherSpaceIds);
    if (!canEditWithDocRole(locked.access.spaceRole)) {
      return yield* new SpaceRoleNotAllowed();
    }
    return locked;
  });

/** What {@link createSpace} answers: the Space, and everyone now in it. */
export interface SpaceCreated {
  readonly space: SpaceDetails;
  /** The creator and every first member, sorted: their Space lists changed. */
  readonly affectedUserIds: ReadonlyArray<string>;
}

/**
 * Creates a Space in `member`'s workspace with `member` as its `edit` member
 * and, in the same transaction, `members.userIds` (each once, the creator
 * left out) with `members.role`. Each first member must be someone the
 * creator may share with (`isShareablePerson`, the guest rule included),
 * checked under the locks of their member rows: one who is not fails the
 * whole write with {@link SpaceMemberTargetInvalid}, so nothing is made.
 */
export const createSpace = (
  member: WorkspaceMember,
  input: {
    readonly name: string;
    readonly description?: string | null;
    readonly members?: {
      readonly userIds: ReadonlyArray<string>;
      readonly role: DocAccessRole;
    };
  },
): Effect.Effect<
  SpaceCreated,
  | SpaceNameNotValid
  | SpaceDescriptionNotValid
  | SpaceMemberTargetInvalid
  | NotAWorkspaceMember
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const name = yield* spaceNameOrFail(input.name);
    const description = yield* spaceDescriptionOrFail(input.description ?? null);
    const firstIds = [...new Set(input.members?.userIds ?? [])].filter(
      (userId) => userId !== member.userId,
    );
    if (firstIds.some((userId) => userId.includes("\u0000"))) {
      return yield* new SpaceMemberTargetInvalid();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, memberRows } = yield* lockActorAmong(
          tx,
          member.workspaceId,
          member.userId,
          firstIds,
        );
        for (const userId of firstIds) {
          if (!(yield* isShareablePerson(tx, member.workspaceId, actor, memberRows, userId))) {
            return yield* new SpaceMemberTargetInvalid();
          }
        }
        const [created] = yield* tx
          .insert(spaces)
          .values({ workspaceId: member.workspaceId, createdBy: member.userId, name, description })
          .returning(spaceRowColumns)
          .pipe(Effect.mapError(toDatabaseError));
        if (created === undefined) {
          return yield* Effect.die(new Error("Creating a space returned no row."));
        }
        const firstRole = input.members?.role ?? "edit";
        yield* tx
          .insert(spaceMembers)
          .values(
            [
              { userId: member.userId, role: "edit" as const },
              ...firstIds.map((userId) => ({ userId, role: firstRole })),
            ].map((row) => ({ ...row, spaceId: created.id, workspaceId: member.workspaceId })),
          )
          .pipe(Effect.mapError(toDatabaseError));
        const members = yield* readSpaceMembers(tx, member.workspaceId, created.id);
        return {
          space: buildSpaceDetails(
            { ...created, position: null },
            member.userId,
            "edit",
            members,
            [],
          ),
          affectedUserIds: members.map((each) => each.userId).toSorted(),
        };
      }),
    );
  }).pipe(Effect.withSpan("createSpace"));

/**
 * The Spaces `member` belongs to in their workspace, by name then id.
 * Non-members — workspace owners and admins included — never see Spaces they
 * are not in.
 */
export const listSpaces = (
  member: WorkspaceMember,
): Effect.Effect<ReadonlyArray<SpaceSummary>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const sm = alias(spaceMembers, "sm");
    const activeMembersOfSpace = sql`from ${spaceMembers} as ${sm}
      join ${workspaceMembers}
        on ${workspaceMembers.workspaceId} = ${sm.workspaceId}
        and ${workspaceMembers.userId} = ${sm.userId}
      where ${sm.spaceId} = ${spaces.id}
        and ${sm.workspaceId} = ${spaces.workspaceId}
        and ${activeMember}`;
    const rows = yield* drizzle
      .select({
        ...spaceRowColumns,
        role: spaceMembers.role,
        position: spaceMembers.position,
        creatorIsMember: sql<boolean>`(${spaces.createdBy} is not null and exists (
          select 1 ${activeMembersOfSpace} and ${sm.userId} = ${spaces.createdBy}
        ))`,
        memberCount: sql<number>`(select count(*)::int ${activeMembersOfSpace})`,
      })
      .from(spaceMembers)
      .innerJoin(
        spaces,
        and(eq(spaces.id, spaceMembers.spaceId), eq(spaces.workspaceId, spaceMembers.workspaceId)),
      )
      .where(
        and(
          eq(spaceMembers.workspaceId, member.workspaceId),
          eq(spaceMembers.userId, member.userId),
        ),
      )
      .orderBy(asc(spaces.name), asc(spaces.id))
      .pipe(Effect.mapError(toDatabaseError));
    const folders = yield* readFoldersOfSpacesOf(drizzle, member.workspaceId, member.userId);
    return rows.map(({ creatorIsMember, ...row }): SpaceSummary => ({
      ...row,
      folders: folders.get(row.id) ?? [],
      canDelete: mayDeleteInSpace({
        isPrivileged: row.createdBy === member.userId,
        privilegedStillIn: creatorIsMember,
        role: row.role,
      }),
    }));
  }).pipe(Effect.withSpan("listSpaces"));

/** One Space with its active members list; fails with {@link NoSpaceAccess} if gone or removed. */
export const getSpace = (
  access: SpaceAccess,
): Effect.Effect<SpaceDetails, NoSpaceAccess | DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const details = yield* inTransaction(
      drizzle,
      (tx) =>
        Effect.gen(function* () {
          const read = yield* readSpaceAccess(
            tx,
            access.workspaceId,
            access.userId,
            access.spaceId,
          );
          if (read.kind !== "access") {
            return undefined;
          }
          const members = yield* readSpaceMembers(tx, access.workspaceId, access.spaceId);
          const folders = yield* readSpaceFolders(tx, access.workspaceId, access.spaceId);
          return buildSpaceDetails(
            read.space,
            access.userId,
            read.access.spaceRole,
            members,
            folders,
          );
        }),
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    if (details === undefined) {
      return yield* new NoSpaceAccess();
    }
    return details;
  }).pipe(Effect.withSpan("getSpace"));

/**
 * Changes the Space's name and/or description (`null` or blank clears it).
 * Anyone in the Space with `edit` may. A field left out stays as it is.
 */
export const updateSpace = (
  access: SpaceAccess,
  input: { readonly name?: string; readonly description?: string | null },
): Effect.Effect<
  SpaceUpdated,
  | SpaceNameNotValid
  | SpaceDescriptionNotValid
  | SpaceRoleNotAllowed
  | NoSpaceAccess
  | NotAWorkspaceMember
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const name = input.name === undefined ? undefined : yield* spaceNameOrFail(input.name);
    const description =
      input.description === undefined
        ? undefined
        : yield* spaceDescriptionOrFail(input.description);
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const locked = yield* lockSpaceForEdit(tx, access, "update");
        const [updated] = yield* tx
          .update(spaces)
          .set({
            ...(name === undefined ? {} : { name }),
            ...(description === undefined ? {} : { description }),
            updatedAt: sql`now()`,
          })
          .where(and(eq(spaces.workspaceId, access.workspaceId), eq(spaces.id, access.spaceId)))
          .returning(spaceRowColumns)
          .pipe(Effect.mapError(toDatabaseError));
        if (updated === undefined) {
          return yield* Effect.die(
            new Error("A locked space row vanished inside its transaction."),
          );
        }
        const members = yield* readSpaceMembers(tx, access.workspaceId, access.spaceId);
        return {
          space: buildSpaceDetails(
            { ...updated, position: locked.space.position },
            access.userId,
            locked.access.spaceRole,
            members,
            yield* readSpaceFolders(tx, access.workspaceId, access.spaceId),
          ),
          affectedUserIds: members.map((member) => member.userId).toSorted(),
        };
      }),
    );
  }).pipe(Effect.withSpan("updateSpace"));

/**
 * Deletes `spaceId` under its `spaces` row lock: its documents move out
 * (`space_id = null`) first, each Private to its owner again, out of the
 * Space's folders, which go with it. Answers the
 * detached doc ids and everyone affected: the Space's active members plus the
 * active owners of its documents (who may no longer have been in it).
 * `members` are the Space's active members, already read under the lock
 * ({@link readSpaceMembers}). Shared by {@link deleteSpace} and a departure
 * that leaves the Space with no rows (`spaceSettling.ts`).
 */
export const deleteSpaceLocked = (
  tx: Transaction,
  workspaceId: string,
  spaceId: string,
  members: ReadonlyArray<Pick<SpaceMemberDetails, "userId">>,
): Effect.Effect<Omit<DeletedSpace, "id">, DatabaseError> =>
  Effect.gen(function* () {
    const movedOut = yield* tx
      .update(docs)
      .set({ spaceId: null, spaceFolderId: null, position: null })
      .where(and(eq(docs.workspaceId, workspaceId), eq(docs.spaceId, spaceId)))
      .returning({ id: docs.id, ownerId: docs.ownerId })
      .pipe(Effect.mapError(toDatabaseError));
    const detachedOwnerIds = [...new Set(movedOut.map((doc) => doc.ownerId))];
    const activeDetachedOwners =
      detachedOwnerIds.length === 0
        ? []
        : (yield* tx
            .select({ userId: workspaceMembers.userId })
            .from(workspaceMembers)
            .where(
              and(
                eq(workspaceMembers.workspaceId, workspaceId),
                inArray(workspaceMembers.userId, detachedOwnerIds),
                activeMember,
              ),
            )
            .pipe(Effect.mapError(toDatabaseError))).map((row) => row.userId);
    // The Space's delete would cascade these away without telling anyone.
    const droppedPublishDocIds = yield* dropUnfinishedPublishesLocked(tx, { workspaceId, spaceId });
    yield* tx
      .delete(spaces)
      .where(and(eq(spaces.workspaceId, workspaceId), eq(spaces.id, spaceId)))
      .pipe(Effect.mapError(toDatabaseError));
    const affectedUserIds = unionOf(
      members.map((member) => member.userId),
      activeDetachedOwners,
    );
    return {
      docIds: movedOut.map((doc) => doc.id).toSorted(),
      affectedUserIds,
      changedUserIds: affectedUserIds,
      droppedPublishDocIds,
    };
  });

/**
 * Deletes the Space. Only its creator may delete it while they remain an
 * active member; once they are not, anyone in the Space with `edit` may.
 * Documents in the Space are moved out (`space_id = null`) in the same write
 * before the Space row is deleted, so each becomes Private to its owner again.
 * `affectedUserIds` includes all Space members plus active workspace owners of
 * any detached documents (who may no longer have been in the Space).
 */
export const deleteSpace = (
  access: SpaceAccess,
): Effect.Effect<
  DeletedSpace,
  SpaceRoleNotAllowed | NoSpaceAccess | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const locked = yield* lockSpace(tx, access, "update");
        const members = yield* readSpaceMembers(tx, access.workspaceId, access.spaceId);
        if (
          !mayDeleteInSpace({
            isPrivileged: locked.space.createdBy === access.userId,
            privilegedStillIn: members.some((member) => member.userId === locked.space.createdBy),
            role: locked.access.spaceRole,
          })
        ) {
          return yield* new SpaceRoleNotAllowed();
        }
        const deleted = yield* deleteSpaceLocked(tx, access.workspaceId, access.spaceId, members);
        return { id: access.spaceId, ...deleted };
      }),
    );
  }).pipe(Effect.withSpan("deleteSpace"));
