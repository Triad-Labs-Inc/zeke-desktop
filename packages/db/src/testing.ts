// For tests only: `@zeke/db/testing`. Never import this from `apps/server/src`
// or `apps/desktop`; a lint rule refuses it in the server's source, and the
// desktop app is covered because it cannot depend on `@zeke/db` at all.
//
// These functions write what no shipped operation writes yet: they delete
// workspaces and add members with any role. Tests use them to set up cases
// and to remove what they created. They still go through the package, so
// the tables stay private.

import { eq, inArray, or } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import { type WorkspaceRole, workspaceMembers, workspaces } from "./schema.ts";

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
 * Adds `userId` to a workspace with `role`. For tests only: no shipped
 * operation adds members yet.
 */
export const addWorkspaceMemberForTests = (input: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly role: WorkspaceRole;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle.insert(workspaceMembers).values(input).pipe(Effect.mapError(toDatabaseError));
  });
