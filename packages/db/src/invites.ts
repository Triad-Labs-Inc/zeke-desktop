import { retentionForever } from "@zeke/shared/messageRetention";
import type { GrantableRole } from "@zeke/shared";
import {
  canCreateInvite,
  canManageInvites,
  isAlwaysInGeneral,
  isSingleUseInvite,
} from "@zeke/shared/workspacePermissions";
import { and, desc, eq, sql } from "drizzle-orm";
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
import {
  channelMembers,
  isLiveInvite,
  isSlackRosterMember,
  slackPeople,
  type WorkspaceRole,
  users,
  workspaceInvites,
  workspaceMembers,
  workspaces,
} from "./schema.ts";
import { endSlackMatchesOf, SlackPersonMissing } from "./slackPeople.ts";
import {
  addToGeneralChannel,
  InvalidGuestAccessEnd,
  isInTheFuture,
  lockActor,
  lockMemberRows,
  type NotAWorkspaceMember,
  restoreConversations,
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
 *
 * Revoking and accepting lock the invite row before any member row: see the
 * lock order next to `lockMemberRows` in `workspaces.ts`.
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
  /**
   * The Slack person it was made for, from their row in Settings › Slack ›
   * Members, or `null`. Kept only for one of this workspace's roster.
   */
  readonly slackPersonId: string | null;
}

/**
 * The code is unknown, expired, revoked or used up, or it is a guest link
 * whose end date has passed. One error for all of them, holding only its
 * tag, so nothing tells the cases apart. (`acceptInvite` answers an active
 * member of the invite's workspace before it looks at whether the link is
 * live, so they never get this error for a code that names their workspace.)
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

const inviteDetailsColumns = {
  id: workspaceInvites.id,
  role: workspaceInvites.role,
  createdAt: workspaceInvites.createdAt,
  expiresAt: workspaceInvites.expiresAt,
  guestAccessEndsAt: workspaceInvites.guestAccessEndsAt,
  createdByName: users.name,
  slackPersonId: workspaceInvites.slackPersonId,
};

/** Invites with their creator's name, on the database or inside a transaction. */
const selectInviteDetails = (db: EffectPgDatabase | Transaction) =>
  db
    .select(inviteDetailsColumns)
    .from(workspaceInvites)
    .leftJoin(users, eq(users.id, workspaceInvites.createdBy))
    .$dynamic();

/**
 * Creates an invite link to the member's workspace that gives `role`.
 * `codeHash` is the hash of a code the caller made and shows once; this
 * stores only the hash. Who may create which link: `canCreateInvite`,
 * checked against the person's row inside the write. A `guestAccessEndsAt`
 * is for guest links only and must be in the future (else
 * {@link InvalidGuestAccessEnd}). `slackPersonId` names the Slack person an
 * owner or admin made it for from the Members tab, so their row says
 * "Invited" while it is live, and the link works once
 * (`isSingleUseInvite`). It must be one of this workspace's roster
 * (`isSlackRosterMember`): anything else (an id of another shape, unknown,
 * another workspace's, off the roster) is the one {@link SlackPersonMissing}
 * and nothing is made, so a link meant for one person never becomes a
 * link for anyone. Reading that row takes no lock: nothing here writes
 * `slack_people`, and the id is a plain one (see `workspace_invites`).
 */
export const createWorkspaceInvite = (
  member: WorkspaceMember,
  input: {
    readonly role: GrantableRole;
    readonly codeHash: string;
    readonly guestAccessEndsAt: Date | null;
    readonly slackPersonId?: string | null;
  },
): Effect.Effect<
  WorkspaceInviteDetails,
  | NotAWorkspaceMember
  | WorkspaceRoleNotAllowed
  | InvalidGuestAccessEnd
  | SlackPersonMissing
  | DatabaseError,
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
        const slackPersonId = input.slackPersonId ?? null;
        if (slackPersonId !== null) {
          const [person] = uuidShape.test(slackPersonId)
            ? yield* tx
                .select({ id: slackPeople.id })
                .from(slackPeople)
                .where(
                  and(
                    eq(slackPeople.id, slackPersonId),
                    eq(slackPeople.workspaceId, member.workspaceId),
                    isSlackRosterMember,
                  ),
                )
                .pipe(Effect.mapError(toDatabaseError))
            : [];
          if (person === undefined) {
            return yield* new SlackPersonMissing();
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
            slackPersonId,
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
    return yield* selectInviteDetails(drizzle)
      .where(and(eq(workspaceInvites.workspaceId, member.workspaceId), isLiveInvite))
      .orderBy(desc(workspaceInvites.createdAt), desc(workspaceInvites.id))
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("listLiveWorkspaceInvites"));

/**
 * Revokes one live link of the member's workspace. The owner and admins may
 * revoke any of the workspace's links (`canManageInvites`), an admin link
 * the owner made included: a link is a key to the workspace, and anyone who
 * runs it may change the locks. Answers the Slack person it was made for,
 * if any, whose Members row no longer says Invited.
 */
export const revokeWorkspaceInvite = (
  member: WorkspaceMember,
  inviteId: string,
): Effect.Effect<
  { readonly slackPersonId: string | null },
  NotAWorkspaceMember | WorkspaceRoleNotAllowed | WorkspaceInviteNotFound | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    // An id of another shape is not sent to Postgres, which would fail the
    // query with an error in place of an answer.
    const isUuid = uuidShape.test(inviteId);
    const thisInvite = and(
      eq(workspaceInvites.id, inviteId),
      eq(workspaceInvites.workspaceId, member.workspaceId),
    );
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        // The invite row first, then the actor's: the lock order in
        // `workspaces.ts`. The person accepting this link at the same moment
        // may be this same admin, whose accept locks in the same order.
        if (isUuid) {
          yield* tx
            .select({ id: workspaceInvites.id })
            .from(workspaceInvites)
            .where(thisInvite)
            .for("update")
            .pipe(Effect.mapError(toDatabaseError));
        }
        const actor = yield* lockActor(tx, member);
        if (!canManageInvites(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        if (!isUuid) {
          return yield* new WorkspaceInviteNotFound();
        }
        const revoked = yield* tx
          .update(workspaceInvites)
          .set({ revokedAt: sql`now()` })
          .where(and(thisInvite, isLiveInvite))
          .returning({ slackPersonId: workspaceInvites.slackPersonId })
          .pipe(Effect.mapError(toDatabaseError));
        const [row] = revoked;
        if (row === undefined) {
          return yield* new WorkspaceInviteNotFound();
        }
        return { slackPersonId: row.slackPersonId };
      }),
    );
  }).pipe(Effect.withSpan("revokeWorkspaceInvite"));

/**
 * What a live invite is for: its workspace's name and the role it gives.
 * Needs no sign-in: the code is the capability (see the top of this file).
 * A dead code is {@link InviteNotValid} for everyone.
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
      .where(and(eq(workspaceInvites.codeHash, codeHash), isLiveInvite))
      .pipe(Effect.mapError(toDatabaseError));
    if (invite === undefined) {
      return yield* new InviteNotValid();
    }
    return invite;
  }).pipe(Effect.withSpan("findInviteByCodeHash"));

/** What `acceptInvite` answers. */
interface AcceptedInvite {
  readonly workspace: WorkspaceOfMember;
  readonly alreadyMember: boolean;
  /** The Slack person a link spent now was made for, whose Members row changes; else `null`. */
  readonly slackPersonId: string | null;
}

/** The answer for a person who is already a member: their row, unchanged. */
const alreadyAMember = (
  workspace: Omit<WorkspaceOfMember, "role">,
  role: WorkspaceRole,
): AcceptedInvite => ({
  workspace: { ...workspace, role },
  alreadyMember: true,
  slackPersonId: null,
});

/**
 * `userId` accepts the invite whose code hashes to `codeHash`, and gets the
 * workspace as they now see it. The code is the capability (see the top of
 * this file).
 *
 * It runs in one transaction that first locks the invite row, in whatever
 * state it is, so two people accepting one link wait for each other and see
 * each other's result. Then it locks the person's own member row (the lock
 * order in `workspaces.ts`) and decides:
 *
 * - A person who is already an active member of the invite's workspace
 *   keeps their row and role and gets `alreadyMember: true`, whether or not
 *   the link is still live, and nothing is spent. They are in that
 *   workspace already, so this tells them nothing new; and a person whose
 *   first answer was lost, or who accepted twice at once, simply succeeds
 *   again.
 * - Anyone else with a dead link gets {@link InviteNotValid}, the same for
 *   every way a link can be dead.
 * - A guest whose end date has passed is not a member: a live invite
 *   replaces their row, with the new role, end date and joining date, and
 *   deletes their old channel rows, so the new invite is a fresh start and
 *   the channels they were in do not silently come back.
 * - Anyone else gets a new row with the invite's role (and a guest link's
 *   end date).
 *
 * An owner, admin or member who joins is added to "general" in the same
 * transaction (`isAlwaysInGeneral`); a guest is in no channel until an
 * owner or admin adds them. Everyone who joins gets their notes, and the
 * conversations they had before they left, back
 * (`restoreConversations`), in the same transaction, also a guest whose
 * old channels were deleted above: a conversation is not a channel someone
 * added them to, and its people are fixed.
 *
 * A single-use link (`isSingleUseInvite`: an admin or guest link, or one
 * made for a Slack person) is marked used in the same transaction as the
 * row it wrote, so it lets in exactly one person.
 */
export const acceptInvite = (input: {
  readonly codeHash: string;
  readonly userId: string;
}): Effect.Effect<AcceptedInvite, InviteNotValid | DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const [locked] = yield* tx
          .select({ id: workspaceInvites.id })
          .from(workspaceInvites)
          .where(eq(workspaceInvites.codeHash, input.codeHash))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (locked === undefined) {
          return yield* new InviteNotValid();
        }
        // Read after taking the lock, in a statement of its own, so a link
        // that another transaction spent or revoked while this one waited
        // reads as dead.
        const [invite] = yield* tx
          .select({
            workspaceId: workspaceInvites.workspaceId,
            workspaceName: workspaces.name,
            linkPreviews: workspaces.linkPreviews,
            messageRetention: workspaces.messageRetention,
            role: workspaceInvites.role,
            guestAccessEndsAt: workspaceInvites.guestAccessEndsAt,
            slackPersonId: workspaceInvites.slackPersonId,
            isLive: sql<boolean>`${isLiveInvite}`,
          })
          .from(workspaceInvites)
          .innerJoin(workspaces, eq(workspaces.id, workspaceInvites.workspaceId))
          .where(eq(workspaceInvites.id, locked.id))
          .pipe(Effect.mapError(toDatabaseError));
        if (invite === undefined) {
          // The invite's foreign key deletes it with its workspace.
          return yield* new InviteNotValid();
        }
        const workspace = {
          id: invite.workspaceId,
          name: invite.workspaceName,
          linkPreviews: invite.linkPreviews,
          messageRetention: invite.messageRetention ?? retentionForever,
        };

        const [existing] = yield* lockMemberRows(tx, invite.workspaceId, [input.userId]);
        if (existing?.isActive === true) {
          return alreadyAMember(workspace, existing.role);
        }
        if (!invite.isLive) {
          return yield* new InviteNotValid();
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
            const [row] = yield* lockMemberRows(tx, invite.workspaceId, [input.userId]);
            if (row === undefined) {
              return yield* Effect.die(new Error("A conflicting member row was not found."));
            }
            return alreadyAMember(workspace, row.role);
          }
        } else {
          // A guest whose end date has passed: the invite replaces the row,
          // and their old channels go with it. Their member row is locked
          // above, so these deletes keep the lock order in `workspaces.ts`.
          yield* tx
            .delete(channelMembers)
            .where(
              and(
                eq(channelMembers.workspaceId, invite.workspaceId),
                eq(channelMembers.userId, input.userId),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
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

        if (isAlwaysInGeneral(invite.role)) {
          yield* addToGeneralChannel(tx, invite.workspaceId, input.userId);
        }
        yield* restoreConversations(tx, invite.workspaceId, input.userId);
        // They had no active row: a Slack match to them is one that ended
        // with their access (or a rematch's race with their removal), and
        // must not come back with them (`endSlackMatchesOf`). Last, so the
        // write holds no Slack row while it waits for a channel.
        yield* endSlackMatchesOf(tx, invite.workspaceId, input.userId);

        if (isSingleUseInvite(invite.role, invite.slackPersonId !== null)) {
          yield* tx
            .update(workspaceInvites)
            .set({ usedAt: sql`now()` })
            .where(eq(workspaceInvites.id, locked.id))
            .pipe(Effect.mapError(toDatabaseError));
        }

        return {
          workspace: { ...workspace, role: invite.role },
          alreadyMember: false,
          slackPersonId: invite.slackPersonId,
        };
      }),
    );
  }).pipe(Effect.withSpan("acceptInvite"));
