import { docAccessRoles, type DocAccessRole } from "@zeke/shared/docRules";
import { and, asc, desc, eq, isNotNull, type SQL, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  toDatabaseError,
  type Transaction,
} from "./Database.ts";
import { type DocFolder, selectFoldersOf } from "./docFolders.ts";
import type { DocAccess } from "./docs.ts";
import {
  channelMembers,
  channels,
  docAccess,
  docs,
  users,
  type WorkspaceRole,
  workspaceMembers,
} from "./schema.ts";
import { activeMember, type WorkspaceMember } from "./workspaces.ts";

/**
 * How `docs.ts` and `docSharing.ts` read docs as one person sees them: the
 * doc check's query, the list, one doc with its access list, and a doc's
 * audience. The rules of who has a doc are at the top of `docs.ts`.
 */

/** A doc as one person sees it in their list. */
export interface DocSummary {
  readonly id: string;
  readonly title: string;
  readonly ownerId: string;
  readonly isOwner: boolean;
  readonly isShared: boolean;
  /** Their role on it: `edit` for its owner. */
  readonly role: DocAccessRole;
  /** The owner's own folder, for the owner only; `null` for everyone else. */
  readonly folderId: string | null;
  /**
   * The channels on its access list that the person may know of: every one
   * for its owner, else only those they are in.
   */
  readonly sharedChannelIds: ReadonlyArray<string>;
  readonly formatVersion: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly editedAt: Date;
}

/** One entry of an access list, as {@link DocDetails} shows it. */
export type DocAccessEntry =
  | {
      readonly kind: "user";
      readonly userId: string;
      readonly name: string;
      readonly image: string | null;
      readonly role: DocAccessRole;
    }
  | {
      readonly kind: "channel";
      readonly channelId: string;
      readonly name: string;
      readonly role: DocAccessRole;
    };

/**
 * One doc with its owner and access list. Its owner sees every entry;
 * anyone else sees the people on it and only the channels they are in.
 */
export interface DocDetails extends DocSummary {
  readonly ownerName: string;
  readonly ownerImage: string | null;
  readonly entries: ReadonlyArray<DocAccessEntry>;
}

/** What {@link listDocs} answers: the person's docs and their own folders. */
export interface DocList {
  readonly docs: ReadonlyArray<DocSummary>;
  readonly folders: ReadonlyArray<DocFolder>;
}

/** What a `DocAccess` holds; `docs.ts` builds the class from it. */
export interface DocAccessFields {
  readonly workspaceId: string;
  readonly docId: string;
  readonly userId: string;
  /** The person's role in the workspace. */
  readonly workspaceRole: WorkspaceRole;
  /** Their role on the doc: `edit` for its owner. */
  readonly docRole: DocAccessRole;
  readonly isOwner: boolean;
  /** Whether the doc had any access list entry when this was read. */
  readonly isShared: boolean;
  readonly formatVersion: number;
  /** When this was read, by Postgres' clock ({@link readAtMicrosNow}). */
  readonly readAtMicros: number;
}

/** The doc row the doc check read. */
export interface DocRow {
  readonly id: string;
  readonly ownerId: string;
}

/** What {@link readDocAccess} decided. */
export type DocAccessRead =
  | { readonly kind: "not-member" }
  | { readonly kind: "not-found" }
  | { readonly kind: "no-access"; readonly doc: DocRow; readonly isShared: boolean }
  | {
      readonly kind: "access";
      readonly doc: DocRow;
      readonly isShared: boolean;
      readonly access: DocAccessFields;
    };

type Db = EffectPgDatabase | Transaction;

/**
 * Which docs a read covers, given the column that holds a doc id: the same
 * filter goes on `docs.id` and on `doc_access.doc_id`, so the entries query
 * never carries a list of ids.
 */
type DocFilter = (docId: AnyPgColumn) => SQL;

const oneDoc =
  (docId: string): DocFilter =>
  (column) =>
    eq(column, docId);

/**
 * A role's rank in SQL: its place in `docAccessRoles`, counted from 1, so
 * the highest of someone's entries is a `max`.
 */
const roleRank = sql<number>`case ${docAccess.role} ${sql.join(
  docAccessRoles.map((role, index) => sql.raw(`when '${role}' then ${index + 1}`)),
  sql` `,
)} end`;

const roleOfRank = (rank: number | null): DocAccessRole | null =>
  rank === null ? null : (docAccessRoles[rank - 1] ?? null);

/** Someone's role on a doc: its owner's `edit`, else the highest of their entries (`grantedRank`), else `null`. */
export const roleFor = (
  ownerId: string,
  userId: string,
  grantedRank: number | null,
): DocAccessRole | null => (ownerId === userId ? "edit" : roleOfRank(grantedRank));

/**
 * Whether someone sees a channel entry of a doc: its owner sees every one,
 * anyone else only those of channels they are in.
 */
const canSeeChannelEntry = (isOwner: boolean, isInChannel: boolean) => isOwner || isInChannel;

/** Whether `userId` is in the channel of the outer query's `doc_access` row. */
const isInChannelOf = (workspaceId: string, userId: string) =>
  sql<boolean>`exists (select 1 from ${channelMembers} where ${channelMembers.workspaceId} = ${workspaceId} and ${channelMembers.channelId} = ${docAccess.channelId} and ${channelMembers.userId} = ${userId})`;

/**
 * Whose role a rank is read for: one user id, or the column of the outer
 * query that holds it (`docLiveAccess.ts` reads several people at once).
 */
type RankUser = string | AnyPgColumn;

/** The channels `userId` is in, in `workspaceId`. */
const channelsOf = (workspaceId: string, userId: RankUser) =>
  sql`select ${channelMembers.channelId} from ${channelMembers} where ${channelMembers.workspaceId} = ${workspaceId} and ${channelMembers.userId} = ${userId}`;

/**
 * The highest rank `userId`'s entries give them on the outer query's
 * `docs` row: their own entry and those of the channels they are in.
 * `null` for none. The one place the highest role is decided.
 */
export const grantedRankOf = (workspaceId: string, userId: RankUser) =>
  sql<
    number | null
  >`(select max(${roleRank}) from ${docAccess} where ${docAccess.workspaceId} = ${workspaceId} and ${docAccess.docId} = ${docs.id} and (${docAccess.userId} = ${userId} or ${docAccess.channelId} in (${channelsOf(workspaceId, userId)})))`;

/**
 * Whether the outer query's `docs` row has any entry. Matched on `doc_id`
 * alone: `doc_access_doc_fkey` ties an entry to its doc's workspace, and
 * adding `workspace_id` here makes Postgres hash every entry of the
 * workspace instead of probing `doc_access_doc_id_idx` (the plan test).
 */
const isSharedDoc = sql<boolean>`exists (select 1 from ${docAccess} where ${docAccess.docId} = ${docs.id})`;

/**
 * The start of the statement that holds it, by Postgres' clock, in epoch
 * microseconds: whatever committed before it is in the statement's read,
 * whose snapshot comes after. A doc's room compares these times so an
 * older read of someone's role never undoes a newer one (`docRoomCore.ts`).
 * As text, so no step through a float loses the microseconds (as
 * `routingNotes.ts`).
 */
export const readAtMicrosNow = sql<string>`(extract(epoch from statement_timestamp()) * 1000000)::bigint::text`;

/**
 * The doc check's one query: `userId`'s active member row in `workspaceId`,
 * with the doc `docId` names there (all nulls for none) and the rank their
 * entries give them. Exported for its plan test only.
 */
export const docAccessQuery = (db: Db, workspaceId: string, userId: string, docId: string) =>
  db
    .select({
      workspaceRole: workspaceMembers.role,
      docId: docs.id,
      ownerId: docs.ownerId,
      formatVersion: docs.formatVersion,
      isShared: isSharedDoc,
      grantedRank: grantedRankOf(workspaceId, userId),
      readAtMicros: readAtMicrosNow,
    })
    .from(workspaceMembers)
    .leftJoin(docs, and(eq(docs.workspaceId, workspaceMembers.workspaceId), eq(docs.id, docId)))
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, userId),
        activeMember,
      ),
    );

/** What {@link docAccessQuery} reads, decided. */
export const readDocAccess = (
  db: Db,
  workspaceId: string,
  userId: string,
  docId: string,
): Effect.Effect<DocAccessRead, DatabaseError> =>
  Effect.gen(function* () {
    const [row] = yield* docAccessQuery(db, workspaceId, userId, docId).pipe(
      Effect.mapError(toDatabaseError),
    );
    if (row === undefined) {
      return { kind: "not-member" };
    }
    if (row.docId === null || row.ownerId === null || row.formatVersion === null) {
      return { kind: "not-found" };
    }
    const doc = { id: row.docId, ownerId: row.ownerId };
    const docRole = roleFor(row.ownerId, userId, row.grantedRank);
    if (docRole === null) {
      return { kind: "no-access", doc, isShared: row.isShared };
    }
    return {
      kind: "access",
      doc,
      isShared: row.isShared,
      access: {
        workspaceId,
        docId: row.docId,
        userId,
        workspaceRole: row.workspaceRole,
        docRole,
        isOwner: row.ownerId === userId,
        isShared: row.isShared,
        formatVersion: row.formatVersion,
        readAtMicros: Number(row.readAtMicros),
      },
    };
  });

/**
 * The ids of the docs `userId` has in `workspaceId`: their own, those
 * shared with them, and those shared with a channel they are in. Exported
 * for its plan test only.
 */
export const reachableDocIds = (workspaceId: string, userId: string) =>
  sql`select ${docs.id} from ${docs} where ${docs.workspaceId} = ${workspaceId} and ${docs.ownerId} = ${userId}
    union
    select ${docAccess.docId} from ${docAccess} where ${docAccess.workspaceId} = ${workspaceId} and ${docAccess.userId} = ${userId}
    union
    select ${docAccess.docId} from ${channelMembers}
      join ${docAccess} on ${docAccess.workspaceId} = ${channelMembers.workspaceId} and ${docAccess.channelId} = ${channelMembers.channelId}
      where ${channelMembers.workspaceId} = ${workspaceId} and ${channelMembers.userId} = ${userId}`;

const reachableDocs =
  (workspaceId: string, userId: string): DocFilter =>
  (column) =>
    sql`${column} in (${reachableDocIds(workspaceId, userId)})`;

/** A `docs` row's columns as a summary needs them, with the rank `userId`'s entries give. */
const docColumns = (workspaceId: string, userId: string) => ({
  id: docs.id,
  title: docs.title,
  ownerId: docs.ownerId,
  folderId: docs.folderId,
  formatVersion: docs.formatVersion,
  createdAt: docs.createdAt,
  updatedAt: docs.updatedAt,
  editedAt: docs.editedAt,
  isShared: isSharedDoc,
  grantedRank: grantedRankOf(workspaceId, userId),
});

/**
 * The `docs` rows of `workspaceId` that `where` keeps, with the rank
 * `userId`'s entries give them, most recently changed first. Exported for
 * its plan test only.
 */
export const docRowsQuery = (db: Db, workspaceId: string, userId: string, where: SQL) =>
  db
    .select(docColumns(workspaceId, userId))
    .from(docs)
    .where(and(eq(docs.workspaceId, workspaceId), where))
    // The id breaks ties between docs changed in the same instant.
    .orderBy(desc(docs.updatedAt), asc(docs.id));

type DocColumnsRow = {
  readonly id: string;
  readonly title: string;
  readonly ownerId: string;
  readonly folderId: string | null;
  readonly formatVersion: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly editedAt: Date;
  readonly isShared: boolean;
  readonly grantedRank: number | null;
};

/**
 * A row as `userId` sees it, given the channel ids of its entries they may
 * see; `null` when they have no role on it.
 */
const summaryOf = (
  row: DocColumnsRow,
  userId: string,
  sharedChannelIds: ReadonlyArray<string>,
): DocSummary | null => {
  const isOwner = row.ownerId === userId;
  const role = roleFor(row.ownerId, userId, row.grantedRank);
  if (role === null) {
    return null;
  }
  return {
    id: row.id,
    title: row.title,
    ownerId: row.ownerId,
    isOwner,
    isShared: row.isShared,
    role,
    folderId: isOwner ? row.folderId : null,
    sharedChannelIds: sharedChannelIds.toSorted(),
    formatVersion: row.formatVersion,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    editedAt: row.editedAt,
  };
};

/**
 * The docs `filter` covers, as `userId` sees them. A doc they have no
 * role on is left out.
 */
const readSummaries = (db: Db, workspaceId: string, userId: string, filter: DocFilter) =>
  Effect.gen(function* () {
    const rows = yield* docRowsQuery(db, workspaceId, userId, filter(docs.id));
    if (rows.length === 0) {
      return [];
    }
    const channelEntries = yield* db
      .select({
        docId: docAccess.docId,
        channelId: docAccess.channelId,
        isInChannel: isInChannelOf(workspaceId, userId),
      })
      .from(docAccess)
      .where(
        and(
          eq(docAccess.workspaceId, workspaceId),
          filter(docAccess.docId),
          isNotNull(docAccess.channelId),
        ),
      );
    const channelsByDoc = new Map<string, Array<{ channelId: string; isInChannel: boolean }>>();
    for (const entry of channelEntries) {
      if (entry.channelId === null) {
        continue;
      }
      const ofDoc = channelsByDoc.get(entry.docId);
      const channel = { channelId: entry.channelId, isInChannel: entry.isInChannel };
      if (ofDoc === undefined) {
        channelsByDoc.set(entry.docId, [channel]);
      } else {
        ofDoc.push(channel);
      }
    }
    const summaries: Array<DocSummary> = [];
    for (const row of rows) {
      const isOwner = row.ownerId === userId;
      const summary = summaryOf(
        row,
        userId,
        (channelsByDoc.get(row.id) ?? []).flatMap((channel) =>
          canSeeChannelEntry(isOwner, channel.isInChannel) ? [channel.channelId] : [],
        ),
      );
      if (summary !== null) {
        summaries.push(summary);
      }
    }
    return summaries;
  }).pipe(Effect.mapError(toDatabaseError));

/** One doc as `userId` sees it in their list; `undefined` when they have no role on it. */
export const readSummary = (db: Db, workspaceId: string, userId: string, docId: string) =>
  Effect.map(
    readSummaries(db, workspaceId, userId, oneDoc(docId)),
    (summaries): DocSummary | undefined => summaries[0],
  );

/**
 * One doc with its owner and the entries `userId` may see (see
 * {@link DocDetails}); `undefined` when they have no role on it.
 */
export const readDetails = (db: Db, workspaceId: string, userId: string, docId: string) =>
  Effect.gen(function* () {
    const [row] = yield* db
      .select({
        ...docColumns(workspaceId, userId),
        ownerName: users.name,
        ownerImage: users.image,
      })
      .from(docs)
      .leftJoin(users, eq(users.id, docs.ownerId))
      .where(and(eq(docs.workspaceId, workspaceId), eq(docs.id, docId)))
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return undefined;
    }
    if (row.ownerName === null) {
      // `docs.owner_id` references `users.id`.
      return yield* Effect.die(new Error("A doc's owner has no users row."));
    }
    const isOwner = row.ownerId === userId;
    const rows = yield* db
      .select({
        userId: docAccess.userId,
        channelId: docAccess.channelId,
        role: docAccess.role,
        userName: users.name,
        userImage: users.image,
        channelName: channels.name,
        isInChannel: isInChannelOf(workspaceId, userId),
      })
      .from(docAccess)
      .leftJoin(users, eq(users.id, docAccess.userId))
      .leftJoin(
        channels,
        and(eq(channels.id, docAccess.channelId), eq(channels.workspaceId, docAccess.workspaceId)),
      )
      .where(and(eq(docAccess.workspaceId, workspaceId), eq(docAccess.docId, docId)))
      .pipe(Effect.mapError(toDatabaseError));
    const people: Array<DocAccessEntry> = [];
    const channelEntries: Array<DocAccessEntry & { readonly kind: "channel" }> = [];
    for (const entry of rows) {
      if (entry.userId !== null && entry.userName !== null) {
        people.push({
          kind: "user",
          userId: entry.userId,
          name: entry.userName,
          image: entry.userImage,
          role: entry.role,
        });
      } else if (
        entry.channelId !== null &&
        entry.channelName !== null &&
        canSeeChannelEntry(isOwner, entry.isInChannel)
      ) {
        channelEntries.push({
          kind: "channel",
          channelId: entry.channelId,
          name: entry.channelName,
          role: entry.role,
        });
      }
    }
    const summary = summaryOf(
      row,
      userId,
      channelEntries.map((entry) => entry.channelId),
    );
    if (summary === null) {
      return undefined;
    }
    const byName = (first: DocAccessEntry, second: DocAccessEntry) =>
      first.name === second.name ? 0 : first.name < second.name ? -1 : 1;
    const details: DocDetails = {
      ...summary,
      ownerName: row.ownerName,
      ownerImage: row.ownerImage,
      entries: [...people.toSorted(byName), ...channelEntries.toSorted(byName)],
    };
    return details;
  });

/**
 * Everyone who has the doc now, each once, sorted: its owner and the people
 * on its list while they are active members, and the active members in its
 * channels.
 */
export const readAudience = (db: Db, workspaceId: string, docId: string) =>
  Effect.gen(function* () {
    const rows = yield* db
      .execute<{ readonly user_id: string }>(
        sql`select ${docs.ownerId} as user_id from ${docs}
            join ${workspaceMembers} on ${workspaceMembers.workspaceId} = ${docs.workspaceId} and ${workspaceMembers.userId} = ${docs.ownerId}
            where ${docs.id} = ${docId} and ${docs.workspaceId} = ${workspaceId} and ${activeMember}
          union
          select ${docAccess.userId} from ${docAccess}
            join ${workspaceMembers} on ${workspaceMembers.workspaceId} = ${docAccess.workspaceId} and ${workspaceMembers.userId} = ${docAccess.userId}
            where ${docAccess.docId} = ${docId} and ${docAccess.workspaceId} = ${workspaceId} and ${activeMember}
          union
          select ${channelMembers.userId} from ${docAccess}
            join ${channelMembers} on ${channelMembers.channelId} = ${docAccess.channelId} and ${channelMembers.workspaceId} = ${docAccess.workspaceId}
            join ${workspaceMembers} on ${workspaceMembers.workspaceId} = ${channelMembers.workspaceId} and ${workspaceMembers.userId} = ${channelMembers.userId}
            where ${docAccess.docId} = ${docId} and ${docAccess.workspaceId} = ${workspaceId} and ${activeMember}`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.user_id).toSorted();
  });

/**
 * The member's docs, most recently changed first: their own, those shared
 * with them, and those shared with a channel they are in; with their own
 * folders. This is a read, so it trusts the membership `member` was read
 * with in this request.
 */
export const listDocs = (
  member: WorkspaceMember,
): Effect.Effect<DocList, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const listed = yield* readSummaries(
      drizzle,
      member.workspaceId,
      member.userId,
      reachableDocs(member.workspaceId, member.userId),
    );
    const folders = yield* selectFoldersOf(drizzle, member.workspaceId, member.userId);
    return { docs: listed, folders };
  }).pipe(Effect.withSpan("listDocs"));

/**
 * Everyone who has the doc now: who a live notice about it may reach.
 * Never shown to people; for the server's routing only.
 */
export const listDocAudienceUserIds = (
  access: DocAccess,
): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* readAudience(drizzle, access.workspaceId, access.docId);
  }).pipe(Effect.withSpan("listDocAudienceUserIds"));
