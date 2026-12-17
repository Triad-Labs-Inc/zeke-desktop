import type { DocAccessRole } from "@zeke/shared/docRules";
import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import type { ChannelAccess } from "./channels.ts";
import { docRoleColumns, reachableDocIds, readAtMicrosNow, roleFor } from "./docReads.ts";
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
 * Several people's roles on one doc now, for its room, and the doc's Space
 * read by the same select as the roles, after the clock read that gives
 * their `readAtMicros`; no `spaceId` when the doc is gone.
 */
export interface DocRolesOnDoc {
  readonly docId: string;
  readonly roles: ReadonlyArray<DocRoleNow>;
  readonly spaceId?: string | null;
}

/**
 * {@link readDocRolesOnDocs} in `workspaceId`, a capability's workspace:
 * the one query every role read here makes.
 */
const readRolesOnDocs = (
  workspaceId: string,
  userIds: ReadonlyArray<string>,
  docIds: ReadonlyArray<string>,
): Effect.Effect<DocRolesRead<DocRolesOnDoc>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const uniqueUsers = [...new Set(userIds)];
    const uniqueDocs = [...new Set(docIds.filter((docId) => uuidShape.test(docId)))];
    if (uniqueDocs.length === 0) {
      return { readAtMicros: 0, roles: [] };
    }
    const drizzle = drizzleOf(yield* Database);
    const readAtMicros = yield* readClock(drizzle);
    // A left join: each doc that exists is read, with its Space, even when
    // none of `userIds` is an active member (or none is asked about).
    const rows = yield* drizzle
      .select({
        docId: docs.id,
        userId: workspaceMembers.userId,
        ...docRoleColumns(workspaceId, workspaceMembers.userId),
      })
      .from(docs)
      .leftJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.workspaceId, docs.workspaceId),
          inArray(workspaceMembers.userId, uniqueUsers),
          activeMember,
        ),
      )
      .where(and(eq(docs.workspaceId, workspaceId), inArray(docs.id, uniqueDocs)))
      .pipe(Effect.mapError(toDatabaseError));
    const roles = new Map<string, DocAccessRole | null>();
    const spaces = new Map<string, string | null>();
    for (const row of rows) {
      spaces.set(row.docId, row.spaceId);
      if (row.userId !== null) {
        roles.set(`${row.docId} ${row.userId}`, roleFor({ ...row, userId: row.userId }));
      }
    }
    return {
      readAtMicros,
      roles: uniqueDocs.map((docId) => {
        const spaceId = spaces.get(docId);
        return {
          docId,
          roles: uniqueUsers.map((userId) => ({
            userId,
            role: roles.get(`${docId} ${userId}`) ?? null,
          })),
          ...(spaceId === undefined ? {} : { spaceId }),
        };
      }),
    };
  });

/**
 * Roles on one doc ({@link DocRolesRead}) and the doc's Space from the
 * same read; no `spaceId` when the doc is gone.
 */
export type DocRolesWithSpace = DocRolesRead<DocRoleNow> & { readonly spaceId?: string | null };

/**
 * The role each of `userIds` has on the doc `access` names, read now: its
 * owner's `edit`, the highest of their entries, or `null` (no entry, not an
 * active member any more, or the doc is gone). Each id once, in the order
 * given. With the doc's Space from the same read; none when it is gone.
 */
export const readDocRolesForUsers = (
  access: DocAccess,
  userIds: ReadonlyArray<string>,
): Effect.Effect<DocRolesWithSpace, DatabaseError, Database> =>
  readRolesOnDocs(access.workspaceId, userIds, [access.docId]).pipe(
    Effect.map(({ readAtMicros, roles: [onDoc] }) => ({
      readAtMicros,
      roles: onDoc?.roles ?? [],
      ...(onDoc?.spaceId === undefined ? {} : { spaceId: onDoc.spaceId }),
    })),
    Effect.withSpan("readDocRolesForUsers"),
  );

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
  readRolesOnDocs(scope.workspaceId, [userId], docIds).pipe(
    Effect.map(({ readAtMicros, roles }) => ({
      readAtMicros,
      roles: roles.map(({ docId, roles: [only] }) => ({ docId, role: only?.role ?? null })),
    })),
    Effect.withSpan("readDocRolesOfUser"),
  );

/**
 * The role each of `userIds` has now on each of `docIds` in `member`'s
 * workspace, one entry per doc: what a Space write tells its documents'
 * rooms, where one change (a member's role, a Space deleted) changes
 * several people's roles on several documents. `null` for someone who no
 * longer has a doc, is not an active member any more, or a doc that is
 * gone. Each uuid once, in the order given; anything else is left out.
 */
export const readDocRolesOnDocs = (
  member: WorkspaceMember,
  userIds: ReadonlyArray<string>,
  docIds: ReadonlyArray<string>,
): Effect.Effect<DocRolesRead<DocRolesOnDoc>, DatabaseError, Database> =>
  readRolesOnDocs(member.workspaceId, userIds, docIds).pipe(Effect.withSpan("readDocRolesOnDocs"));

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
