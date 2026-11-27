import {
  canChangeMemberRole,
  canLeaveWorkspace,
  canManageMembers,
  canRemoveMember,
  canSetGuestAccessEnd,
} from "@zeke/shared/workspacePermissions";
import { and, asc, eq, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { users, type WorkspaceRole, workspaceMembers } from "./schema.ts";
import {
  lockActor,
  lockMemberRows,
  NotAWorkspaceMember,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/**
 * The people in a workspace: listing them, changing their role or a guest's
 * end date, removing them, and leaving.
 *
 * Every write runs in one transaction that locks the rows it reads
 * (`lockMemberRows`), re-reads the acting person's role from them, asks the
 * permission functions in `@zeke/shared/workspacePermissions`, and only then
 * writes. Every statement is scoped by `member.workspaceId`, so nothing here
 * can reach another workspace.
 */

/** A person in a workspace, as the members list shows them. */
export interface WorkspaceMemberDetails {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly image: string | null;
  readonly role: WorkspaceRole;
  /** A guest's end date, or `null`. In the past for an expired guest. */
  readonly accessEndsAt: Date | null;
  readonly joinedAt: Date;
}

/** The person to change or remove has no row in this workspace. */
export class WorkspaceMemberNotFound extends Schema.TaggedError<
  WorkspaceMemberNotFound,
  { readonly brand: unique symbol }
>()("WorkspaceMemberNotFound", {}) {}

/**
 * A guest end date that cannot be set: the person is not a guest, or the
 * date is not in the future by Postgres' clock.
 */
export class InvalidGuestAccessEnd extends Schema.TaggedError<
  InvalidGuestAccessEnd,
  { readonly brand: unique symbol }
>()("InvalidGuestAccessEnd", {}) {}

/** The owner first, then admins, members and guests. */
const roleOrder = sql`case ${workspaceMembers.role} when 'owner' then 0 when 'admin' then 1 when 'member' then 2 else 3 end`;

const memberDetailsColumns = {
  userId: workspaceMembers.userId,
  name: users.name,
  email: users.email,
  image: users.image,
  role: workspaceMembers.role,
  accessEndsAt: workspaceMembers.accessEndsAt,
  joinedAt: workspaceMembers.createdAt,
};

/** One person's details, read inside a write after it changed them. */
const readMemberDetails = (tx: Transaction, workspaceId: string, userId: string) =>
  Effect.gen(function* () {
    const [row] = yield* tx
      .select(memberDetailsColumns)
      .from(workspaceMembers)
      .innerJoin(users, eq(users.id, workspaceMembers.userId))
      .where(
        and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      // The row was locked and updated in this same transaction.
      return yield* Effect.die(new Error("A member row vanished inside its own transaction."));
    }
    return row;
  });

/**
 * The checks every change to another person starts with, inside the write:
 *
 * 1. the acting person is still an active member (else
 *    {@link NotAWorkspaceMember});
 * 2. their role manages people at all (else {@link WorkspaceRoleNotAllowed}),
 *    checked before looking for the target, so a member or guest learns
 *    nothing about who is in the workspace from these operations;
 * 3. the target has a row here (else {@link WorkspaceMemberNotFound}). An
 *    expired guest still has one, so they can be extended or removed.
 *
 * Both rows are locked in one statement, in user id order.
 */
const lockActorAndTarget = (tx: Transaction, member: WorkspaceMember, targetUserId: string) =>
  Effect.gen(function* () {
    const rows = yield* lockMemberRows(tx, member.workspaceId, [member.userId, targetUserId]);
    const actorRow = rows.find((row) => row.userId === member.userId);
    if (actorRow === undefined || !actorRow.isActive) {
      return yield* new NotAWorkspaceMember();
    }
    const actor = { userId: actorRow.userId, role: actorRow.role };
    if (!canManageMembers(actor.role)) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const targetRow = rows.find((row) => row.userId === targetUserId);
    if (targetRow === undefined) {
      return yield* new WorkspaceMemberNotFound();
    }
    return { actor, target: { userId: targetRow.userId, role: targetRow.role } };
  });

/**
 * Everyone in the member's workspace, guests whose end date has passed
 * included (their row carries the date), the owner first, then admins,
 * members and guests, each group by when they joined. Every role may list.
 */
export const listWorkspaceMembers = (
  member: WorkspaceMember,
): Effect.Effect<ReadonlyArray<WorkspaceMemberDetails>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* (
      drizzle
        .select(memberDetailsColumns)
        .from(workspaceMembers)
        .innerJoin(users, eq(users.id, workspaceMembers.userId))
        .where(eq(workspaceMembers.workspaceId, member.workspaceId))
        // The user id breaks ties between people who joined in the same instant.
        .orderBy(roleOrder, asc(workspaceMembers.createdAt), asc(workspaceMembers.userId))
        .pipe(Effect.mapError(toDatabaseError))
    );
  }).pipe(Effect.withSpan("listWorkspaceMembers"));

/**
 * Changes `targetUserId`'s role to `role`, if `canChangeMemberRole` allows
 * it. Any change of role clears the end date, which only a guest has. The
 * same role again changes nothing.
 */
export const changeMemberRole = (
  member: WorkspaceMember,
  targetUserId: string,
  role: WorkspaceRole,
): Effect.Effect<
  WorkspaceMemberDetails,
  NotAWorkspaceMember | WorkspaceRoleNotAllowed | WorkspaceMemberNotFound | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, target } = yield* lockActorAndTarget(tx, member, targetUserId);
        if (!canChangeMemberRole({ actor, target, newRole: role })) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        if (target.role !== role) {
          yield* tx
            .update(workspaceMembers)
            .set({ role, accessEndsAt: null })
            .where(
              and(
                eq(workspaceMembers.workspaceId, member.workspaceId),
                eq(workspaceMembers.userId, target.userId),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
        }
        return yield* readMemberDetails(tx, member.workspaceId, target.userId);
      }),
    );
  }).pipe(Effect.withSpan("changeMemberRole"));

/**
 * Sets the date `targetUserId`'s access ends, or clears it with `null`.
 * Only a guest has one, and the date must be in the future by Postgres'
 * clock (else {@link InvalidGuestAccessEnd}). Who may: `canSetGuestAccessEnd`.
 */
export const setGuestAccessEnd = (
  member: WorkspaceMember,
  targetUserId: string,
  endsAt: Date | null,
): Effect.Effect<
  WorkspaceMemberDetails,
  | NotAWorkspaceMember
  | WorkspaceRoleNotAllowed
  | WorkspaceMemberNotFound
  | InvalidGuestAccessEnd
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, target } = yield* lockActorAndTarget(tx, member, targetUserId);
        // Only a guest has an end date: for anyone else this is a wrong
        // request, not a wrong role.
        if (target.role !== "guest") {
          return yield* new InvalidGuestAccessEnd();
        }
        if (!canSetGuestAccessEnd({ actor, target })) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        if (endsAt !== null && !(yield* isInTheFuture(tx, endsAt))) {
          return yield* new InvalidGuestAccessEnd();
        }
        yield* tx
          .update(workspaceMembers)
          .set({ accessEndsAt: endsAt })
          .where(
            and(
              eq(workspaceMembers.workspaceId, member.workspaceId),
              eq(workspaceMembers.userId, target.userId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        return yield* readMemberDetails(tx, member.workspaceId, target.userId);
      }),
    );
  }).pipe(Effect.withSpan("setGuestAccessEnd"));

/** Removes `targetUserId` from the member's workspace, if `canRemoveMember` allows it. */
export const removeWorkspaceMember = (
  member: WorkspaceMember,
  targetUserId: string,
): Effect.Effect<
  void,
  NotAWorkspaceMember | WorkspaceRoleNotAllowed | WorkspaceMemberNotFound | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, target } = yield* lockActorAndTarget(tx, member, targetUserId);
        if (!canRemoveMember({ actor, target })) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        return yield* tx
          .delete(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.workspaceId, member.workspaceId),
              eq(workspaceMembers.userId, target.userId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);
      }),
    );
  }).pipe(Effect.withSpan("removeWorkspaceMember"));

/**
 * The member leaves their workspace. Anyone but the owner may
 * (`canLeaveWorkspace`); a workspace always keeps its owner.
 */
export const leaveWorkspace = (
  member: WorkspaceMember,
): Effect.Effect<void, NotAWorkspaceMember | WorkspaceRoleNotAllowed | DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canLeaveWorkspace(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        return yield* tx
          .delete(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.workspaceId, member.workspaceId),
              eq(workspaceMembers.userId, actor.userId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);
      }),
    );
  }).pipe(Effect.withSpan("leaveWorkspace"));

/** Whether `date` is later than Postgres' `now()`, the clock every check uses. */
export const isInTheFuture = (tx: Transaction, date: Date) =>
  Effect.gen(function* () {
    const result = yield* tx
      .execute<{ is_future: boolean }>(
        sql`select ${date.toISOString()}::timestamptz > now() as is_future`,
      )
      .pipe(Effect.mapError(toDatabaseError));
    return result.rows[0]?.is_future === true;
  });
