import {
  canChangeMemberRole,
  canLeaveWorkspace,
  canManageMembers,
  canRemoveMember,
  canSeeMembers,
  canSetGuestAccessEnd,
  canTransferWorkspaceOwnership,
  isAlwaysInGeneral,
} from "@zeke/shared/workspacePermissions";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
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
import { spaceMembers, users, type WorkspaceRole, workspaceMembers } from "./schema.ts";
import { takeSlackTokensOf } from "./slack/slackConnections.ts";
import {
  lockSpacesOfDeparting,
  type SpaceAfterDeparture,
  settleSpacesAfterDeparture,
} from "./spaceSettling.ts";
import { endSlackMatchesOf } from "./slack/slackPeopleMatches.ts";
import { dropUnfinishedPublishesLocked } from "./spacePublishDrops.ts";
import {
  addToGeneralChannel,
  InvalidGuestAccessEnd,
  isInTheFuture,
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

/** What a departure ({@link removeWorkspaceMember}, {@link leaveWorkspace}) did. */
export interface WorkspaceDeparture {
  /** The revocation queue's rows of the Slack tokens that left with them. */
  readonly slackTokens: ReadonlyArray<string>;
  /** The Spaces the departure deleted or gave a new editor. */
  readonly spaces: ReadonlyArray<SpaceAfterDeparture>;
  /**
   * Everyone still in a Space the person was in, each once, sorted: their
   * Space lists changed (a member fewer) even when the Space was not
   * settled.
   */
  readonly spaceMemberUserIds: ReadonlyArray<string>;
  /**
   * The rooms of unfinished publishes the departure dropped (the person's
   * own, and any in a Space it deleted): wipe them.
   */
  readonly droppedPublishDocIds: ReadonlyArray<string>;
}

/**
 * Deletes `userId`'s member row, after their member row is locked: their
 * `space_members` rows go with it, under the locks of their Spaces
 * (`lockSpacesOfDeparting`), and each Space is settled
 * (`settleSpacesAfterDeparture`).
 */
export const departLocked = (tx: Transaction, workspaceId: string, userId: string) =>
  Effect.gen(function* () {
    const slackTokens = yield* takeSlackTokensOf(tx, workspaceId, userId);
    const spaceIds = yield* lockSpacesOfDeparting(tx, workspaceId, userId);
    // The member row's delete would cascade these away without telling anyone.
    const ownDropped = yield* dropUnfinishedPublishesLocked(tx, { workspaceId, userId });
    yield* tx
      .delete(workspaceMembers)
      .where(
        and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const spaces = yield* settleSpacesAfterDeparture(tx, workspaceId, spaceIds);
    const remaining =
      spaceIds.length === 0
        ? []
        : yield* tx
            .selectDistinct({ userId: spaceMembers.userId })
            .from(spaceMembers)
            .where(
              and(
                eq(spaceMembers.workspaceId, workspaceId),
                inArray(spaceMembers.spaceId, [...spaceIds]),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
    return {
      slackTokens,
      spaces,
      spaceMemberUserIds: remaining.map((row) => row.userId).toSorted(),
      droppedPublishDocIds: [
        ...ownDropped,
        ...spaces.flatMap((space) => (space.kind === "deleted" ? space.droppedPublishDocIds : [])),
      ],
    };
  });

/** The person to change or remove has no row in this workspace. */
export class WorkspaceMemberNotFound extends Schema.TaggedError<
  WorkspaceMemberNotFound,
  { readonly brand: unique symbol }
>()("WorkspaceMemberNotFound", {}) {}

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

/** Member rows with their person's details, on the database or inside a transaction. */
const selectMemberDetails = (db: EffectPgDatabase | Transaction) =>
  db
    .select(memberDetailsColumns)
    .from(workspaceMembers)
    .innerJoin(users, eq(users.id, workspaceMembers.userId))
    .$dynamic();

/** One person's details, read inside a write after it changed them. */
const readMemberDetails = (tx: Transaction, workspaceId: string, userId: string) =>
  Effect.gen(function* () {
    const [row] = yield* selectMemberDetails(tx)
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
    return {
      actor,
      target: { userId: targetRow.userId, role: targetRow.role, isActive: targetRow.isActive },
    };
  });

/**
 * Everyone in the member's workspace, guests whose end date has passed
 * included (their row carries the date), the owner first, then admins,
 * members and guests, each group by when they joined. Who may list:
 * `canSeeMembers` (today every role). This is a read, so it trusts the role
 * `member` was read with in this request.
 */
export const listWorkspaceMembers = (
  member: WorkspaceMember,
): Effect.Effect<
  ReadonlyArray<WorkspaceMemberDetails>,
  WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!canSeeMembers(member.role)) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* (
      selectMemberDetails(drizzle)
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
 *
 * A guest who becomes a member or admin is added to "general" in the same
 * transaction (`isAlwaysInGeneral`). A member or admin who becomes a guest
 * keeps every channel they are in, general included.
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
          if (isAlwaysInGeneral(role)) {
            yield* addToGeneralChannel(tx, member.workspaceId, target.userId);
          }
          // A guest whose end date passed is active again: the Slack matches
          // that ended with their access stay ended (`endSlackMatchesOf`).
          if (!target.isActive) {
            yield* endSlackMatchesOf(tx, member.workspaceId, target.userId);
          }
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
        // The date is in the future (or gone), so a guest whose date passed
        // is active again: the Slack matches that ended with their access
        // stay ended (`endSlackMatchesOf`).
        if (!target.isActive) {
          yield* endSlackMatchesOf(tx, member.workspaceId, target.userId);
        }
        return yield* readMemberDetails(tx, member.workspaceId, target.userId);
      }),
    );
  }).pipe(Effect.withSpan("setGuestAccessEnd"));

/**
 * Removes `targetUserId` from the member's workspace, if `canRemoveMember`
 * allows it. The foreign key from `channel_members` deletes their channel
 * rows with their member row. Their Slack tokens leave with them for the
 * revocation queue (`takeSlackTokensOf`), whose row ids it answers, for
 * the server to revoke at Slack. Their Spaces are settled in the same
 * write: one left with no rows is deleted, one left with active members but
 * no active editor gives `edit` to its longest-standing active member.
 */
export const removeWorkspaceMember = (
  member: WorkspaceMember,
  targetUserId: string,
): Effect.Effect<
  WorkspaceDeparture,
  NotAWorkspaceMember | WorkspaceRoleNotAllowed | WorkspaceMemberNotFound | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, target } = yield* lockActorAndTarget(tx, member, targetUserId);
        if (!canRemoveMember({ actor, target })) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        return yield* departLocked(tx, member.workspaceId, target.userId);
      }),
    );
  }).pipe(Effect.withSpan("removeWorkspaceMember"));

/**
 * The member leaves their workspace. Anyone but the owner may
 * (`canLeaveWorkspace`); a workspace always keeps its owner. Their channel
 * rows go with their member row, and their Slack tokens are queued for
 * revocation and their Spaces settled, as in {@link removeWorkspaceMember}.
 */
export const leaveWorkspace = (
  member: WorkspaceMember,
): Effect.Effect<
  WorkspaceDeparture,
  NotAWorkspaceMember | WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canLeaveWorkspace(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        return yield* departLocked(tx, member.workspaceId, actor.userId);
      }),
    );
  }).pipe(Effect.withSpan("leaveWorkspace"));

/** Both updated member rows returned by {@link transferWorkspaceOwnership}. */
export interface TransferredOwnership {
  readonly previousOwner: WorkspaceMemberDetails;
  readonly newOwner: WorkspaceMemberDetails;
}

/**
 * Transfers workspace ownership from the current owner (`member`) to another
 * active non-guest member (`targetUserId`) in a single atomic transaction.
 *
 * The previous owner is demoted to `admin` BEFORE the target is promoted to
 * `owner` so the partial unique index `workspace_members_one_owner_idx`
 * (`WHERE role = 'owner'`) is never violated.
 */
export const transferWorkspaceOwnership = (
  member: WorkspaceMember,
  targetUserId: string,
): Effect.Effect<
  TransferredOwnership,
  NotAWorkspaceMember | WorkspaceRoleNotAllowed | WorkspaceMemberNotFound | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, target } = yield* lockActorAndTarget(tx, member, targetUserId);
        if (!canTransferWorkspaceOwnership({ actor, target })) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        // Demote current owner first to satisfy workspace_members_one_owner_idx.
        yield* tx
          .update(workspaceMembers)
          .set({ role: "admin", accessEndsAt: null })
          .where(
            and(
              eq(workspaceMembers.workspaceId, member.workspaceId),
              eq(workspaceMembers.userId, actor.userId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));

        yield* tx
          .update(workspaceMembers)
          .set({ role: "owner", accessEndsAt: null })
          .where(
            and(
              eq(workspaceMembers.workspaceId, member.workspaceId),
              eq(workspaceMembers.userId, target.userId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));

        const previousOwner = yield* readMemberDetails(tx, member.workspaceId, actor.userId);
        const newOwner = yield* readMemberDetails(tx, member.workspaceId, target.userId);
        return { previousOwner, newOwner };
      }),
    );
  }).pipe(Effect.withSpan("transferWorkspaceOwnership"));
