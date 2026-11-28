import { and, asc, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import type { ChannelAccess } from "./channels.ts";
import { channelMembers, type WorkspaceRole, workspaceMembers } from "./schema.ts";
import { activeMember, NotAWorkspaceMember, type WorkspaceMember } from "./workspaces.ts";

/**
 * Routing notes: what a workspace's room needs to know about a person to
 * decide which live notices reach their connections (see "Live delivery on
 * the server" in AGENTS.md). The server reads them here and hands them to
 * the room when the person connects, when their channels or role change,
 * and at every check.
 *
 * A note is a routing hint, never an answer about access: the room may hold
 * it for up to 15 minutes, and every read the app makes after a notice goes
 * through the checks in `workspaces.ts`, `channels.ts` and `messages.ts`
 * again. So these are plain reads, without locks.
 */

/** One person's routing note, as our rows say now. */
export interface RoutingNote {
  readonly userId: string;
  readonly role: WorkspaceRole;
  /** A guest's end date, or `null`. Always in the future: only active members have a note. */
  readonly accessEndsAt: Date | null;
  /** The channels the person is in. */
  readonly channelIds: ReadonlyArray<string>;
}

/**
 * The notes of those of `userIds` who are active members of the workspace
 * `scope` belongs to (`activeMember`), in user id order. Anyone else (not a
 * member, removed, a guest whose end date passed, or an id with a NUL
 * character) is left out. `scope` is the acting person's `WorkspaceMember`
 * or `ChannelAccess`: it proves the workspace was checked, so a bare
 * workspace id never reaches this read (AGENTS.md design decision 1).
 */
export const listRoutingNotes = (
  scope: WorkspaceMember | ChannelAccess,
  userIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<RoutingNote>, DatabaseError, Database> =>
  Effect.gen(function* () {
    // Postgres text cannot hold NUL, and a user id can come from a request
    // path (see `lockMemberRows`).
    const storableUserIds = [...new Set(userIds)].filter((userId) => !userId.includes("\u0000"));
    if (storableUserIds.length === 0) {
      return [];
    }
    const drizzle = drizzleOf(yield* Database);
    const memberRows = yield* drizzle
      .select({
        userId: workspaceMembers.userId,
        role: workspaceMembers.role,
        accessEndsAt: workspaceMembers.accessEndsAt,
      })
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, scope.workspaceId),
          inArray(workspaceMembers.userId, storableUserIds),
          activeMember,
        ),
      )
      .orderBy(asc(workspaceMembers.userId))
      .pipe(Effect.mapError(toDatabaseError));
    if (memberRows.length === 0) {
      return [];
    }
    const channelRows = yield* drizzle
      .select({ userId: channelMembers.userId, channelId: channelMembers.channelId })
      .from(channelMembers)
      .where(
        and(
          eq(channelMembers.workspaceId, scope.workspaceId),
          inArray(
            channelMembers.userId,
            memberRows.map((row) => row.userId),
          ),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return memberRows.map((row) => ({
      userId: row.userId,
      role: row.role,
      accessEndsAt: row.accessEndsAt,
      channelIds: channelRows
        .filter((channelRow) => channelRow.userId === row.userId)
        .map((channelRow) => channelRow.channelId),
    }));
  }).pipe(Effect.withSpan("listRoutingNotes"));

/**
 * The member's own note, read again now. Fails with
 * {@link NotAWorkspaceMember} when their row is gone or no longer active,
 * so a stale `WorkspaceMember` gets no note.
 */
export const findRoutingNote = (
  member: WorkspaceMember,
): Effect.Effect<RoutingNote, NotAWorkspaceMember | DatabaseError, Database> =>
  listRoutingNotes(member, [member.userId]).pipe(
    Effect.flatMap(([note]) =>
      note === undefined ? Effect.fail(new NotAWorkspaceMember()) : Effect.succeed(note),
    ),
    Effect.withSpan("findRoutingNote"),
  );
