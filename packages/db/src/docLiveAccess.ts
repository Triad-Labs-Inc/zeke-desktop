import type { DocAccessRole } from "@zeke/shared/docRules";
import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import type { ChannelAccess } from "./channels.ts";
import { grantedRankOf, reachableDocIds, readAtMicrosNow, roleFor } from "./docReads.ts";
import type { DocAccess } from "./docs.ts";
import { docAccess, docs, workspaceMembers } from "./schema.ts";
import { activeMember, uuidShape, type WorkspaceMember } from "./workspaces.ts";

/**
 * The reads the server makes after a write that may end someone's access
 * to a doc, so the doc's room drops or narrows their open connections at
 * once instead of at their next check (`apps/server/src/docs/`). They are
 * routing reads: never shown to anyone. Each is scoped by a capability's
 * workspace; the user and doc ids they take come from our own rows or the
 * route's checked path.
 */

/** Someone's role on a doc now: `null` when they no longer have it. */
export interface DocRoleNow {
  readonly userId: string;
  readonly role: DocAccessRole | null;
}

/** One doc's role for one person now: `null` when they no longer have it. */
export interface DocRoleOnDoc {
  readonly docId: string;
  readonly role: DocAccessRole | null;
}

/**
 * Roles read at `readAtMicros`, by Postgres' clock (`readAtMicrosNow`):
 * every write committed before it is in them. `0` when nothing was read.
 */
export interface DocRolesRead<Role> {
  readonly readAtMicros: number;
  readonly roles: ReadonlyArray<Role>;
}

/**
 * Postgres' clock, read in a statement of its own before the roles: the
 * roles' statement takes its snapshot later, so whatever committed before
 * this time is in it, even when that statement answers no rows.
 */
const readClock = (drizzle: ReturnType<typeof drizzleOf>) =>
  drizzle
    .execute<{ read_at_micros: string }>(sql`select ${readAtMicrosNow} as read_at_micros`)
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((clock) => Number(clock.rows[0]?.read_at_micros)),
    );

/**
 * The role each of `userIds` has on the doc `access` names, read now: its
 * owner's `edit`, the highest of their entries, or `null` (no entry, not an
 * active member any more, or the doc is gone). Each id once, in the order
 * given.
 */
export const readDocRolesForUsers = (
  access: DocAccess,
  userIds: ReadonlyArray<string>,
): Effect.Effect<DocRolesRead<DocRoleNow>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const unique = [...new Set(userIds)];
    if (unique.length === 0) {
      return { readAtMicros: 0, roles: [] };
    }
    const drizzle = drizzleOf(yield* Database);
    const readAtMicros = yield* readClock(drizzle);
    const rows = yield* drizzle
      .select({
        userId: workspaceMembers.userId,
        ownerId: docs.ownerId,
        grantedRank: grantedRankOf(access.workspaceId, workspaceMembers.userId),
      })
      .from(workspaceMembers)
      .innerJoin(
        docs,
        and(eq(docs.workspaceId, workspaceMembers.workspaceId), eq(docs.id, access.docId)),
      )
      .where(
        and(
          eq(workspaceMembers.workspaceId, access.workspaceId),
          inArray(workspaceMembers.userId, unique),
          activeMember,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const roles = new Map(
      rows.map((row) => [row.userId, roleFor(row.ownerId, row.userId, row.grantedRank)]),
    );
    return {
      readAtMicros,
      roles: unique.map((userId) => ({ userId, role: roles.get(userId) ?? null })),
    };
  }).pipe(Effect.withSpan("readDocRolesForUsers"));

/**
 * The role `userId` has now on each of `docIds` in the workspace `scope`
 * names: `null` for a doc they no longer have, one that is gone, or every
 * doc once they are not an active member. Each uuid once, in the order
 * given; anything else is left out.
 */
export const readDocRolesOfUser = (
  scope: WorkspaceMember | ChannelAccess,
  userId: string,
  docIds: ReadonlyArray<string>,
): Effect.Effect<DocRolesRead<DocRoleOnDoc>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const unique = [...new Set(docIds.filter((docId) => uuidShape.test(docId)))];
    if (unique.length === 0) {
      return { readAtMicros: 0, roles: [] };
    }
    const drizzle = drizzleOf(yield* Database);
    const readAtMicros = yield* readClock(drizzle);
    const rows = yield* drizzle
      .select({
        docId: docs.id,
        ownerId: docs.ownerId,
        grantedRank: grantedRankOf(scope.workspaceId, userId),
      })
      .from(docs)
      .innerJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.workspaceId, docs.workspaceId),
          eq(workspaceMembers.userId, userId),
          activeMember,
        ),
      )
      .where(and(eq(docs.workspaceId, scope.workspaceId), inArray(docs.id, unique)))
      .pipe(Effect.mapError(toDatabaseError));
    const roles = new Map(
      rows.map((row) => [row.docId, roleFor(row.ownerId, userId, row.grantedRank)]),
    );
    return {
      readAtMicros,
      roles: unique.map((docId) => ({ docId, role: roles.get(docId) ?? null })),
    };
  }).pipe(Effect.withSpan("readDocRolesOfUser"));

/**
 * The docs `userId` has in `member`'s workspace (their own, those shared
 * with them, and those shared with a channel they are in), most recently
 * edited first, at most `limit`. Read before a write takes them out of the
 * workspace or changes their membership, since afterwards their entries
 * and channels are gone.
 */
export const listDocIdsForWorkspaceMember = (
  member: WorkspaceMember,
  userId: string,
  limit: number,
): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ id: docs.id })
      .from(docs)
      .where(
        and(
          eq(docs.workspaceId, member.workspaceId),
          sql`${docs.id} in (${reachableDocIds(member.workspaceId, userId)})`,
        ),
      )
      .orderBy(desc(docs.editedAt), asc(docs.id))
      .limit(limit)
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.id);
  }).pipe(Effect.withSpan("listDocIdsForWorkspaceMember"));

/** The docs shared with the channel `access` names, each once. */
export const listDocIdsSharedWithChannel = (
  access: ChannelAccess,
): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .selectDistinct({ docId: docAccess.docId })
      .from(docAccess)
      .where(
        and(
          eq(docAccess.workspaceId, access.workspaceId),
          eq(docAccess.channelId, access.channelId),
          isNotNull(docAccess.channelId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.docId);
  }).pipe(Effect.withSpan("listDocIdsSharedWithChannel"));
