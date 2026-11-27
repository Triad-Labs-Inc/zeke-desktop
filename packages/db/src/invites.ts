import {
  canCreateInvite,
  canManageInvites,
  type GrantableRole,
  isSingleUseInvite,
} from "@zeke/shared/workspacePermissions";
import { and, desc, eq, gt, isNull, or, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { isInTheFuture, InvalidGuestAccessEnd } from "./members.ts";
import { users, workspaceInvites, workspaceMembers, workspaces } from "./schema.ts";
import {
  activeMember,
  lockActor,
  type NotAWorkspaceMember,
  uuidShape,
  type WorkspaceMember,
  type WorkspaceOfMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/**
 * Invite links: creating, listing and revoking them, which take the
 * `WorkspaceMember` of the person doing it like every other operation, and
 * previewing and accepting one, which start from the code instead.
 *
 * Those two are the deliberate exception to "every operation takes a
 * `WorkspaceMember`": the person accepting is not a member yet, and the
 * person previewing may not be signed in. The code itself is the
 * capability. It is 32 random bytes, only its hash is stored, and these
 * operations reach only the one workspace its invite names.
 */

/** An invite link as the owner and admins see it. Its code is never stored. */
export interface WorkspaceInviteDetails {
  readonly id: string;
  readonly role: GrantableRole;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly guestAccessEndsAt: Date | null;
  /** The name of who created it, or `null` once that user is deleted. */
  readonly createdByName: string | null;
}

/**
 * The code is unknown, expired, revoked or used up, or it is a guest link
 * whose end date has passed. One error for all of them, holding only its
 * tag, so nothing tells the cases apart.
 */
export class InviteNotValid extends Schema.TaggedError<
  InviteNotValid,
  { readonly brand: unique symbol }
>()("InviteNotValid", {}) {}

/**
 * The link to revoke is not a live link of this workspace: it does not
 * exist, belongs to another workspace, or is already revoked, expired or used
 * up. One error for all of them.
 */
export class WorkspaceInviteNotFound extends Schema.TaggedError<
  WorkspaceInviteNotFound,
  { readonly brand: unique symbol }
>()("WorkspaceInviteNotFound", {}) {}

/**
 * The one condition for "this invite can still be used", by Postgres' clock:
 * not revoked, not expired, not used up (only single-use links are ever
 * marked used), and for a guest link, an end date still ahead.
 */
const liveInvite = and(
  isNull(workspaceInvites.revokedAt),
  gt(workspaceInvites.expiresAt, sql`now()`),
  isNull(workspaceInvites.usedAt),
  or(
    isNull(workspaceInvites.guestAccessEndsAt),
    gt(workspaceInvites.guestAccessEndsAt, sql`now()`),
  ),
);

const inviteDetailsColumns = {
  id: workspaceInvites.id,
  role: workspaceInvites.role,
  createdAt: workspaceInvites.createdAt,
  expiresAt: workspaceInvites.expiresAt,
  guestAccessEndsAt: workspaceInvites.guestAccessEndsAt,
  createdByName: users.name,
};

/**
 * Creates an invite link to the member's workspace that gives `role`.
 * `codeHash` is the hash of a code the caller made and shows once; this
 * stores only the hash. Who may create which link: `canCreateInvite`,
 * checked against the person's row inside the write. A `guestAccessEndsAt`
 * is for guest links only and must be in the future (else
 * {@link InvalidGuestAccessEnd}).
 */
export const createWorkspaceInvite = (
  member: WorkspaceMember,
  input: {
    readonly role: GrantableRole;
    readonly codeHash: string;
    readonly guestAccessEndsAt: Date | null;
  },
): Effect.Effect<
  WorkspaceInviteDetails,
  NotAWorkspaceMember | WorkspaceRoleNotAllowed | InvalidGuestAccessEnd | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canCreateInvite(actor.role, input.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        if (input.guestAccessEndsAt !== null) {
          if (input.role !== "guest" || !(yield* isInTheFuture(tx, input.guestAccessEndsAt))) {
            return yield* new InvalidGuestAccessEnd();
          }
        }
        const [created] = yield* tx
          .insert(workspaceInvites)
          .values({
            workspaceId: member.workspaceId,
            role: input.role,
            codeHash: input.codeHash,
            createdBy: actor.userId,
            guestAccessEndsAt: input.guestAccessEndsAt,
          })
          .returning({ id: workspaceInvites.id })
          .pipe(Effect.mapError(toDatabaseError));
        if (created === undefined) {
          // `insert ... returning` gives back the row it wrote.
          return yield* Effect.die(new Error("Creating an invite returned no row."));
        }
        const [details] = yield* selectInviteDetails(tx)
          .where(eq(workspaceInvites.id, created.id))
          .pipe(Effect.mapError(toDatabaseError));
        if (details === undefined) {
          return yield* Effect.die(new Error("A new invite vanished inside its own transaction."));
        }
        return details;
      }),
    );
  }).pipe(Effect.withSpan("createWorkspaceInvite"));

const selectInviteDetails = (tx: Transaction) =>
  tx
    .select(inviteDetailsColumns)
    .from(workspaceInvites)
    .leftJoin(users, eq(users.id, workspaceInvites.createdBy))
    .$dynamic();

/**
 * The live invite links of the member's workspace, newest first. For the
 * owner and admins only (`canManageInvites`); this is a read, so it trusts
 * the role `member` was read with in this request.
 */
export const listLiveWorkspaceInvites = (
  member: WorkspaceMember,
): Effect.Effect<
  ReadonlyArray<WorkspaceInviteDetails>,
  WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!canManageInvites(member.role)) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select(inviteDetailsColumns)
      .from(workspaceInvites)
      .leftJoin(users, eq(users.id, workspaceInvites.createdBy))
      .where(and(eq(workspaceInvites.workspaceId, member.workspaceId), liveInvite))
      .orderBy(desc(workspaceInvites.createdAt), desc(workspaceInvites.id))
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("listLiveWorkspaceInvites"));

/**
 * Revokes one live link of the member's workspace. The owner and admins may
 * revoke any of the workspace's links (`canManageInvites`), an admin link
 * the owner made included: a link is a key to the workspace, and anyone who
 * runs it may change the locks.
 */
export const revokeWorkspaceInvite = (
  member: WorkspaceMember,
  inviteId: string,
): Effect.Effect<
  void,
  NotAWorkspaceMember | WorkspaceRoleNotAllowed | WorkspaceInviteNotFound | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canManageInvites(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        // An id of another shape is not sent to Postgres, which would fail
        // the query with an error in place of an answer.
        if (!uuidShape.test(inviteId)) {
          return yield* new WorkspaceInviteNotFound();
        }
        const revoked = yield* tx
          .update(workspaceInvites)
          .set({ revokedAt: sql`now()` })
          .where(
            and(
              eq(workspaceInvites.id, inviteId),
              eq(workspaceInvites.workspaceId, member.workspaceId),
              liveInvite,
            ),
          )
          .returning({ id: workspaceInvites.id })
          .pipe(Effect.mapError(toDatabaseError));
        return yield* revoked.length === 0
          ? Effect.fail(new WorkspaceInviteNotFound())
          : Effect.void;
      }),
    );
  }).pipe(Effect.withSpan("revokeWorkspaceInvite"));

/**
 * What a live invite is for: its workspace's name and the role it gives.
 * Needs no sign-in: the code is the capability (see the top of this file).
 */
export const findInviteByCodeHash = (
  codeHash: string,
): Effect.Effect<
  { readonly workspaceName: string; readonly role: GrantableRole },
  InviteNotValid | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [invite] = yield* drizzle
      .select({ workspaceName: workspaces.name, role: workspaceInvites.role })
      .from(workspaceInvites)
      .innerJoin(workspaces, eq(workspaces.id, workspaceInvites.workspaceId))
      .where(and(eq(workspaceInvites.codeHash, codeHash), liveInvite))
      .pipe(Effect.mapError(toDatabaseError));
    if (invite === undefined) {
      return yield* new InviteNotValid();
    }
    return invite;
  }).pipe(Effect.withSpan("findInviteByCodeHash"));

/**
 * The answer for a person whose row another transaction wrote while this
 * one ran: they are a member, and this link is not spent.
 */
const alreadyJoined = (
  tx: Transaction,
  workspace: { readonly id: string; readonly name: string },
  userId: string,
) =>
  Effect.gen(function* () {
    const [row] = yield* tx
      .select({ role: workspaceMembers.role })
      .from(workspaceMembers)
      .where(
        and(eq(workspaceMembers.workspaceId, workspace.id), eq(workspaceMembers.userId, userId)),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* Effect.die(new Error("A conflicting member row was not found."));
    }
    return {
      workspace: { id: workspace.id, name: workspace.name, role: row.role },
      alreadyMember: true,
    };
  });

/**
 * `userId` accepts the invite whose code hashes to `codeHash`, and gets the
 * workspace as they now see it. The code is the capability (see the top of
 * this file).
 *
 * It runs in one transaction that first locks the invite row, so two people
 * accepting one link wait for each other and see each other's result:
 *
 * - A person who is already an active member keeps their row and role, gets
 *   `alreadyMember: true`, and does not spend a single-use link.
 * - A guest whose end date has passed is not a member: the invite replaces
 *   their row, with the new role, end date and joining date.
 * - Anyone else gets a new row with the invite's role (and a guest link's
 *   end date).
 *
 * A single-use link (`isSingleUseInvite`) is marked used in the same
 * transaction as the row it wrote, so it lets in exactly one person.
 *
 * Whether the invite is live is checked first, for everyone: a dead code
 * gets {@link InviteNotValid} even from someone who is a member already, so
 * the answer for a dead code never depends on who asks. So the same person
 * accepting a single-use link twice at once joins once, and their second
 * request finds the link spent.
 */
export const acceptInvite = (input: {
  readonly codeHash: string;
  readonly userId: string;
}): Effect.Effect<
  { readonly workspace: WorkspaceOfMember; readonly alreadyMember: boolean },
  InviteNotValid | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const [invite] = yield* tx
          .select({
            id: workspaceInvites.id,
            workspaceId: workspaceInvites.workspaceId,
            role: workspaceInvites.role,
            guestAccessEndsAt: workspaceInvites.guestAccessEndsAt,
          })
          .from(workspaceInvites)
          .where(and(eq(workspaceInvites.codeHash, input.codeHash), liveInvite))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (invite === undefined) {
          return yield* new InviteNotValid();
        }
        const [workspace] = yield* tx
          .select({ id: workspaces.id, name: workspaces.name })
          .from(workspaces)
          .where(eq(workspaces.id, invite.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        if (workspace === undefined) {
          // The invite's foreign key deletes it with its workspace.
          return yield* new InviteNotValid();
        }

        const [existing] = yield* tx
          .select({ role: workspaceMembers.role, isActive: sql<boolean>`${activeMember}` })
          .from(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.workspaceId, invite.workspaceId),
              eq(workspaceMembers.userId, input.userId),
            ),
          )
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));

        if (existing?.isActive === true) {
          return {
            workspace: { id: workspace.id, name: workspace.name, role: existing.role },
            alreadyMember: true,
          };
        }

        const newRow = {
          role: invite.role,
          accessEndsAt: invite.guestAccessEndsAt,
        };
        if (existing === undefined) {
          const inserted = yield* (
            tx
              .insert(workspaceMembers)
              .values({ workspaceId: invite.workspaceId, userId: input.userId, ...newRow })
              // The lock above is on this invite only. The same person
              // accepting a second link to the same workspace at the same
              // moment can insert their row first; this insert then waits for
              // it and writes nothing.
              .onConflictDoNothing()
              .returning({ role: workspaceMembers.role })
              .pipe(Effect.mapError(toDatabaseError))
          );
          if (inserted.length === 0) {
            return yield* alreadyJoined(tx, workspace, input.userId);
          }
        } else {
          // A guest whose end date has passed: the invite replaces the row.
          yield* tx
            .update(workspaceMembers)
            .set({ ...newRow, createdAt: sql`now()` })
            .where(
              and(
                eq(workspaceMembers.workspaceId, invite.workspaceId),
                eq(workspaceMembers.userId, input.userId),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
        }

        if (isSingleUseInvite(invite.role)) {
          yield* tx
            .update(workspaceInvites)
            .set({ usedAt: sql`now()` })
            .where(eq(workspaceInvites.id, invite.id))
            .pipe(Effect.mapError(toDatabaseError));
        }

        return {
          workspace: { id: workspace.id, name: workspace.name, role: invite.role },
          alreadyMember: false,
        };
      }),
    );
  }).pipe(Effect.withSpan("acceptInvite"));
