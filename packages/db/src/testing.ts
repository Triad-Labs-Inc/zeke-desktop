// For tests only: `@zeke/db/testing`. Never import this from `apps/server/src`
// or `apps/desktop`; a lint rule refuses it in the server's source, and the
// desktop app is covered because it cannot depend on `@zeke/db` at all.
//
// These functions write what no shipped operation writes: they delete
// workspaces, add members with any role (and a guest end date in the past),
// expire invite links, and delete a workspace's general channel. Tests use
// them to set up cases and to remove what they created. They still go
// through the package, so the tables stay private.

import { isAlwaysInGeneral } from "@zeke/shared/workspacePermissions";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  toDatabaseError,
} from "./Database.ts";
import {
  channels,
  type WorkspaceRole,
  workspaceInvites,
  workspaceMembers,
  workspaces,
} from "./schema.ts";
import { addToGeneralChannel } from "./workspaces.ts";

/**
 * Deletes every workspace `userId` created or is a member of, with all of
 * their members. For tests only.
 */
export const deleteWorkspacesOfUserForTests = (
  userId: string,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const memberOf = drizzle
      .select({ workspaceId: workspaceMembers.workspaceId })
      .from(workspaceMembers)
      .where(eq(workspaceMembers.userId, userId));
    yield* drizzle
      .delete(workspaces)
      .where(or(eq(workspaces.createdBy, userId), inArray(workspaces.id, memberOf)))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Adds `userId` to a workspace with `role`, and for a guest an optional
 * `accessEndsAt`, which may be in the past. Like an invite, it puts an
 * owner, admin or member in the workspace's "general" channel too, so a test
 * starts from what shipped code guarantees. For tests only: shipped code
 * adds members only through an invite.
 */
export const addWorkspaceMemberForTests = (input: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly role: WorkspaceRole;
  readonly accessEndsAt?: Date;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* tx.insert(workspaceMembers).values(input).pipe(Effect.mapError(toDatabaseError));
        if (isAlwaysInGeneral(input.role)) {
          yield* addToGeneralChannel(tx, input.workspaceId, input.userId);
        }
      }),
    );
  });

/**
 * Deletes a workspace's "general" channel and who is in it, as a workspace
 * made before channels existed had none. For tests of the backfill
 * migration only: shipped code never deletes a channel.
 */
export const deleteGeneralChannelForTests = (
  workspaceId: string,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .delete(channels)
      .where(and(eq(channels.workspaceId, workspaceId), eq(channels.isGeneral, true)))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Moves the expiry of every invite link of a workspace into the past. For
 * tests only: links expire on their own `inviteLifetimeDays` after they
 * are created.
 */
export const expireWorkspaceInvitesForTests = (
  workspaceId: string,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(workspaceInvites)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(workspaceInvites.workspaceId, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
  });
