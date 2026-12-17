import { canShareDocWithPerson } from "@zeke/shared/workspacePermissions";
import { and, eq } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Effect } from "effect";
import { type Transaction, toDatabaseError } from "./Database.ts";
import { channelMembers, channels, type WorkspaceRole } from "./schema.ts";

/**
 * Who a doc or Space write may give access to, and who it touches. Internal
 * to the package: doc sharing, Space members, and Space writes use these.
 */

/** Both lists' ids, each once, sorted. */
export const unionOf = (first: ReadonlyArray<string>, second: ReadonlyArray<string>) =>
  [...new Set([...first, ...second])].toSorted();

/** Whether `firstId` and `secondId` are both in at least one named channel of `workspaceId`. */
const shareAChannel = (tx: Transaction, workspaceId: string, firstId: string, secondId: string) =>
  Effect.gen(function* () {
    const theirs = alias(channelMembers, "theirs");
    const [shared] = yield* tx
      .select({ channelId: channelMembers.channelId })
      .from(channelMembers)
      .innerJoin(
        theirs,
        and(
          eq(theirs.workspaceId, channelMembers.workspaceId),
          eq(theirs.channelId, channelMembers.channelId),
          eq(theirs.userId, secondId),
        ),
      )
      .innerJoin(
        channels,
        and(
          eq(channels.workspaceId, channelMembers.workspaceId),
          eq(channels.id, channelMembers.channelId),
        ),
      )
      .where(
        and(
          eq(channelMembers.workspaceId, workspaceId),
          eq(channelMembers.userId, firstId),
          eq(channels.kind, "channel"),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(toDatabaseError));
    return shared !== undefined;
  });

/**
 * Inside a write that holds both member rows (`lockMemberRows`):
 * whether the person `userId` names may be given a doc or Space: another
 * active member the actor may reach (`canShareDocWithPerson`).
 */
export const isShareablePerson = (
  tx: Transaction,
  workspaceId: string,
  actor: { readonly userId: string; readonly role: WorkspaceRole },
  memberRows: ReadonlyArray<{
    readonly userId: string;
    readonly role: WorkspaceRole;
    readonly isActive: boolean;
  }>,
  userId: string,
) =>
  Effect.gen(function* () {
    const person = memberRows.find((row) => row.userId === userId);
    if (person === undefined || !person.isActive || person.userId === actor.userId) {
      return false;
    }
    const roles = { actorRole: actor.role, targetRole: person.role };
    // Query channels only when sharing one decides the answer: a write may
    // check many people while it holds their member rows.
    if (canShareDocWithPerson({ ...roles, shareAChannel: false })) {
      return true;
    }
    if (!canShareDocWithPerson({ ...roles, shareAChannel: true })) {
      return false;
    }
    return yield* shareAChannel(tx, workspaceId, actor.userId, person.userId);
  });
