import {
  canEditWithDocRole,
  docAccessRoles,
  type DocAccessRole,
  type DocKind,
  docKinds,
  olderClientDocKinds,
} from "@zeke/shared/docRules";
import { canSeeChannel } from "@zeke/shared/workspacePermissions";
import { and, asc, desc, eq, inArray, type SQL, sql, type SQLWrapper } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  toDatabaseError,
  type Transaction,
  uuidArray,
} from "./Database.ts";
import { type DocFolder, selectFoldersOf } from "./docFolders.ts";
import type { DocAccess } from "./docs.ts";
import {
  type ChannelVisibility,
  channelMembers,
  channels,
  docAccess,
  docPublicLinks,
  docs,
  spaceMembers,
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

/** A channel on a doc's access list, with the role the channel's entry gives. */
export interface DocSharedChannel {
  readonly channelId: string;
  readonly name: string;
  readonly role: DocAccessRole;
}

/** A person on a doc's access list, with the role their own entry gives. */
export interface DocSharedPerson {
  readonly userId: string;
  readonly name: string;
  readonly role: DocAccessRole;
}

/** A doc as one person sees it in their list. */
export interface DocSummary {
  readonly id: string;
  readonly kind: DocKind;
  readonly spaceId: string | null;
  readonly title: string;
  readonly ownerId: string;
  readonly ownerName: string;
  readonly isOwner: boolean;
  readonly isShared: boolean;
  /** Whether its public link is on: anyone with the address can read it. */
  readonly hasPublicLink: boolean;
  /** Their role on it: `edit` for its owner (or Space role when in a Space). */
  readonly role: DocAccessRole;
  /** The owner's own folder, for the owner only outside a Space; `null` otherwise. */
  readonly folderId: string | null;
  /** Its folder in its Space; `null` at the Space's top and outside a Space. */
  readonly spaceFolderId: string | null;
  /**
   * Its key in the order of its place (`placeOrder.ts`), for those who see
   * the place: everyone in its Space, or its owner alone outside one.
   * `null` for everyone else, and while nobody placed it.
   */
  readonly position: string | null;
  /**
   * The channels on its access list that the person may know of: every one
   * for its owner, else only those they are in.
   */
  readonly sharedChannelIds: ReadonlyArray<string>;
  /** The same channels, by name, with each entry's own role. */
  readonly sharedChannels: ReadonlyArray<DocSharedChannel>;
  /**
   * The people on its access list the person may know of from their list:
   * every one for its owner, else only their own entry. (The doc's details
   * show its people to everyone who has it; the list does not, so a list
   * never tells who else a doc was shared with.)
   */
  readonly sharedPeople: ReadonlyArray<DocSharedPerson>;
  readonly formatVersion: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly editedAt: Date;
  /**
   * Who made its latest edit, as its room recorded it; `null` when none is
   * recorded (edited before rooms recorded editors, nobody edited it yet, or
   * that person's account was deleted). Never its owner by default.
   */
  readonly editedBy: DocEditor | null;
}

/** Who made a doc's latest edit. */
export interface DocEditor {
  readonly userId: string;
  readonly name: string;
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
      /**
       * The channel's active members, by user id, only when asked for
       * (`includeChannelMembers`) and the reader may see who is in it
       * (`canSeeChannel`, as the channel's members route asks): a public
       * channel to anyone but a guest, a private one only to someone in it.
       * Missing otherwise, so neither the people nor their count reaches a
       * doc owner outside a private channel.
       */
      readonly memberIds?: ReadonlyArray<string>;
    };

/** A doc's public link as its owner and editors see it. */
export interface DocPublicLinkDetails {
  /** The secret part of the address (`publicDocPath`). */
  readonly token: string;
  readonly enabledByUserId: string;
  readonly enabledByName: string;
  readonly enabledAt: Date;
}

/**
 * One doc with its owner and access list. Its owner sees every entry;
 * anyone else sees the people on it and only the channels they are in.
 * `publicLink` is its public link for those with `edit` only; `null` for
 * everyone else, so a viewer or commenter never reads its token.
 */
export interface DocDetails extends DocSummary {
  readonly ownerImage: string | null;
  readonly entries: ReadonlyArray<DocAccessEntry>;
  readonly publicLink: DocPublicLinkDetails | null;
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
  readonly docKind: DocKind;
  readonly spaceId: string | null;
  readonly userId: string;
  /** The person's role in the workspace. */
  readonly workspaceRole: WorkspaceRole;
  /** Their role on the doc: Space role in a Space, else owner's `edit` or highest entry. */
  readonly docRole: DocAccessRole;
  readonly isOwner: boolean;
  /** Whether the doc is in a Space or had any access list entry when this was read. */
  readonly isShared: boolean;
  readonly formatVersion: number;
  /** When this was read, by Postgres' clock ({@link readAtMicrosNow}). */
  readonly readAtMicros: number;
}

/** The doc row the doc check read. */
export interface DocRow {
  readonly id: string;
  readonly ownerId: string;
  readonly kind: DocKind;
  readonly spaceId: string | null;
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

/** Inputs to {@link roleFor}, the single rule for a person's role on a document. */
export interface DocRoleInput {
  readonly userId: string;
  readonly ownerId: string;
  readonly spaceId: string | null;
  readonly spaceMemberRole: DocAccessRole | null;
  readonly grantedRank: number | null;
}

/**
 * The one rule for what `userId` may do with a document:
 * - In a Space (`spaceId !== null`): their `space_members` role alone, or
 *   `null`. Neither `docs.owner_id` nor `doc_access` grants access inside a
 *   Space. Every write path enforces that a Space document has no `doc_access`
 *   rows (`moveDocToSpace` deletes them atomically; `shareDoc` refuses Space
 *   docs), which `reachableDocIds` and `readAudienceOfDocs` rely on.
 * - Outside a Space (`spaceId === null`): `edit` for its owner, else the
 *   highest role of their `doc_access` entries (`grantedRank`), else `null`.
 */
export const roleFor = (input: DocRoleInput): DocAccessRole | null => {
  if (input.spaceId !== null) {
    return input.spaceMemberRole;
  }
  return input.ownerId === input.userId ? "edit" : roleOfRank(input.grantedRank);
};

/**
 * Whether someone sees a channel entry of a doc: its owner sees every one,
 * anyone else only those of channels they are in.
 */
const canSeeChannelEntry = (isOwner: boolean, isInChannel: boolean) => isOwner || isInChannel;

/**
 * Whether someone's list shows a person's entry of a doc: its owner sees
 * every one, anyone else only their own.
 */
const canListPersonEntry = (isOwner: boolean, isSelf: boolean) => isOwner || isSelf;

/** One `doc_access` row with the names of who it names, as the reads below select it. */
interface EntryRow {
  readonly userId: string | null;
  readonly channelId: string | null;
  readonly role: DocAccessRole;
  readonly userName: string | null;
  readonly channelName: string | null;
  readonly channelVisibility: ChannelVisibility | null;
  readonly isInChannel: boolean;
}

const byShareName = (first: { name: string }, second: { name: string }) =>
  first.name === second.name ? 0 : first.name < second.name ? -1 : 1;

/** What a doc's entries put in `userId`'s list: the channels and people they may know of. */
const sharesOf = (entries: ReadonlyArray<EntryRow>, isOwner: boolean, userId: string) => {
  const sharedChannels: Array<DocSharedChannel> = [];
  const sharedPeople: Array<DocSharedPerson> = [];
  for (const entry of entries) {
    if (entry.userId !== null && entry.userName !== null) {
      if (canListPersonEntry(isOwner, entry.userId === userId)) {
        sharedPeople.push({ userId: entry.userId, name: entry.userName, role: entry.role });
      }
    } else if (
      entry.channelId !== null &&
      entry.channelName !== null &&
      canSeeChannelEntry(isOwner, entry.isInChannel)
    ) {
      sharedChannels.push({
        channelId: entry.channelId,
        name: entry.channelName,
        role: entry.role,
      });
    }
  }
  return {
    sharedChannels: sharedChannels.toSorted(byShareName),
    sharedPeople: sharedPeople.toSorted(byShareName),
  };
};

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
 * `userId`'s role in `spaceId` from `space_members`, or `null` when the doc is
 * not in a Space or they have no membership row there.
 */
export const spaceMemberRoleOf = (
  workspaceId: string,
  userId: RankUser,
  spaceId: SQL | typeof docs.spaceId = docs.spaceId,
) =>
  sql<DocAccessRole | null>`case when ${spaceId} is null then null else (select ${spaceMembers.role} from ${spaceMembers} where ${spaceMembers.spaceId} = ${spaceId} and ${spaceMembers.workspaceId} = ${workspaceId} and ${spaceMembers.userId} = ${userId}) end`;

/**
 * The highest rank `userId`'s entries give them on the outer query's
 * `docs` row outside a Space: their own entry and those of the channels they
 * are in. Always `null` when the doc is in a Space.
 */
export const grantedRankOf = (
  workspaceId: string,
  userId: RankUser,
  docId: SQL | typeof docs.id = docs.id,
) =>
  sql<
    number | null
  >`(select max(${roleRank}) from ${docAccess} where ${docAccess.workspaceId} = ${workspaceId} and ${docAccess.docId} = ${docId} and (${docAccess.userId} = ${userId} or ${docAccess.channelId} in (${channelsOf(workspaceId, userId)})))`;

/**
 * The four columns {@link roleFor} needs for `userId` on the outer `docs` row.
 * Spread this into every query that evaluates a person's role on a doc so no
 * caller can accidentally omit `spaceId` or `spaceMemberRole`.
 */
export const docRoleColumns = (workspaceId: string, userId: RankUser) => ({
  ownerId: docs.ownerId,
  spaceId: docs.spaceId,
  spaceMemberRole: spaceMemberRoleOf(workspaceId, userId),
  grantedRank: grantedRankOf(workspaceId, userId),
});

/**
 * Whether the doc `docId` names is shared: in a Space (`spaceId` not null) or
 * with any `doc_access` entry. Matched on `doc_id` alone with `limit 1`:
 * `doc_access_doc_fkey` ties an entry to its doc's workspace, and `limit 1`
 * stops Postgres from turning `exists (...)` into a Hashed SubPlan that
 * seq-scans all of `doc_access` instead of probing `doc_access_doc_id_idx`
 * (the plan tests in `docs.test.ts` and `searchDocs.test.ts`).
 */
export const isSharedOf = (docId: SQL | AnyPgColumn, spaceId: SQL | AnyPgColumn) =>
  sql<boolean>`(${spaceId} is not null or coalesce((select true from ${docAccess} where ${docAccess.docId} = ${docId} limit 1), false))`;

const isSharedDoc = isSharedOf(docs.id, docs.spaceId);

/** Whether the outer query's `docs` row has its public link on, by the link's primary key. */
const hasPublicLinkOf = sql<boolean>`exists (select 1 from ${docPublicLinks} where ${docPublicLinks.docId} = ${docs.id})`;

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
 * with each doc `docIds` names there (one row with all nulls for none) and
 * the rank their entries give them. Exported for its plan tests only.
 */
export const docAccessQuery = (
  db: Db,
  workspaceId: string,
  userId: string,
  docIds: string | ReadonlyArray<string>,
) =>
  db
    .select({
      workspaceId: workspaceMembers.workspaceId,
      userId: workspaceMembers.userId,
      workspaceRole: workspaceMembers.role,
      docId: docs.id,
      docKind: docs.kind,
      ...docRoleColumns(workspaceId, userId),
      formatVersion: docs.formatVersion,
      isShared: isSharedDoc,
      readAtMicros: readAtMicrosNow,
    })
    .from(workspaceMembers)
    .leftJoin(
      docs,
      and(
        eq(docs.workspaceId, workspaceMembers.workspaceId),
        typeof docIds === "string"
          ? eq(docs.id, docIds)
          : sql`${docs.id} = any(${uuidArray(docIds)})`,
      ),
    )
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, userId),
        activeMember,
      ),
    );

type DocAccessQueryRow = Effect.Success<ReturnType<typeof docAccessQuery>>[number];

/** What one row of {@link docAccessQuery} says: the one decision for one doc and for many. */
const docAccessReadOf = (row: DocAccessQueryRow | undefined): DocAccessRead => {
  if (row === undefined) {
    return { kind: "not-member" };
  }
  if (
    row.docId === null ||
    row.docKind === null ||
    row.ownerId === null ||
    row.formatVersion === null
  ) {
    return { kind: "not-found" };
  }
  const doc: DocRow = {
    id: row.docId,
    ownerId: row.ownerId,
    kind: row.docKind,
    spaceId: row.spaceId,
  };
  const docRole = roleFor({
    userId: row.userId,
    ownerId: row.ownerId,
    spaceId: row.spaceId,
    spaceMemberRole: row.spaceMemberRole,
    grantedRank: row.grantedRank,
  });
  if (docRole === null) {
    return { kind: "no-access", doc, isShared: row.isShared };
  }
  return {
    kind: "access",
    doc,
    isShared: row.isShared,
    access: {
      workspaceId: row.workspaceId,
      docId: row.docId,
      docKind: row.docKind,
      spaceId: row.spaceId,
      userId: row.userId,
      workspaceRole: row.workspaceRole,
      docRole,
      isOwner: row.ownerId === row.userId,
      isShared: row.isShared,
      formatVersion: row.formatVersion,
      readAtMicros: Number(row.readAtMicros),
    },
  };
};

/** What {@link docAccessQuery} reads for one doc, decided. */
export const readDocAccess = (
  db: Db,
  workspaceId: string,
  userId: string,
  docId: string,
): Effect.Effect<DocAccessRead, DatabaseError> =>
  docAccessQuery(db, workspaceId, userId, docId).pipe(
    Effect.mapError(toDatabaseError),
    Effect.map(([row]) => docAccessReadOf(row)),
  );

/** {@link readDocAccess} for many docs: one decision per doc found; `not-member` alone for no member. */
export const readDocAccesses = (
  db: Db,
  workspaceId: string,
  userId: string,
  docIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<DocAccessRead>, DatabaseError> =>
  docAccessQuery(db, workspaceId, userId, docIds).pipe(
    Effect.mapError(toDatabaseError),
    Effect.map((rows) =>
      rows.length === 0 ? [docAccessReadOf(undefined)] : rows.map(docAccessReadOf),
    ),
  );

/**
 * The docs of `workspaceId` in the Spaces `userId` belongs to (with one of
 * `roles`, an SQL list, when given), selecting `columns` of `docs`. The
 * `space_id is not null` keeps Postgres on the partial index
 * `docs_workspace_id_space_id_updated_at_idx`. Shared by
 * {@link reachableDocIds} and `commentableDocsOf` (`inboxDocComments.ts`).
 */
export const spaceDocsOf = (
  workspaceId: string,
  userId: string,
  columns: SQL = sql`${docs.id}`,
  roles?: SQL,
  /** One more condition on the `docs` row, when given. */
  condition?: SQL,
) =>
  sql`select ${columns} from ${docs}
    where ${and(
      sql`${docs.workspaceId} = ${workspaceId}::uuid and ${docs.spaceId} is not null`,
      condition,
      sql`${docs.spaceId} in (
        select ${spaceMembers.spaceId} from ${spaceMembers}
        where ${spaceMembers.workspaceId} = ${workspaceId}::uuid and ${spaceMembers.userId} = ${userId}
          ${roles === undefined ? sql`` : sql`and ${spaceMembers.role} in ${roles}`}
      )`,
    )}`;

/**
 * The ids of the docs `userId` has in `workspaceId`: their own outside Spaces,
 * those shared with them or a channel they are in outside Spaces, and every doc
 * in Spaces they belong to. Exported for its plan test only.
 */
export const reachableDocIds = (workspaceId: string, userId: string) =>
  sql`select ${docs.id} from ${docs} where ${docs.workspaceId} = ${workspaceId} and ${docs.ownerId} = ${userId} and ${docs.spaceId} is null
    union
    select ${docAccess.docId} from ${docAccess} where ${docAccess.workspaceId} = ${workspaceId} and ${docAccess.userId} = ${userId}
    union
    select ${docAccess.docId} from ${channelMembers}
      join ${docAccess} on ${docAccess.workspaceId} = ${channelMembers.workspaceId} and ${docAccess.channelId} = ${channelMembers.channelId}
      where ${channelMembers.workspaceId} = ${workspaceId} and ${channelMembers.userId} = ${userId}
    union
    ${spaceDocsOf(workspaceId, userId)}`;

const reachableDocs =
  (workspaceId: string, userId: string): DocFilter =>
  (column) =>
    sql`${column} in (${reachableDocIds(workspaceId, userId)})`;

/** A `docs` row's columns as a summary needs them, with the Space role or `doc_access` rank for `userId`. */
const docColumns = (workspaceId: string, userId: string) => ({
  id: docs.id,
  kind: docs.kind,
  ...docRoleColumns(workspaceId, userId),
  title: docs.title,
  // `docs.owner_id` references `users.id`, so there is always a name.
  ownerName: sql<string>`(select ${users.name} from ${users} where ${users.id} = ${docs.ownerId})`,
  folderId: docs.folderId,
  spaceFolderId: docs.spaceFolderId,
  position: docs.position,
  formatVersion: docs.formatVersion,
  createdAt: docs.createdAt,
  updatedAt: docs.updatedAt,
  editedAt: docs.editedAt,
  editedByUserId: docs.editedByUserId,
  editedByName: sql<
    string | null
  >`(select ${users.name} from ${users} where ${users.id} = ${docs.editedByUserId})`,
  isShared: isSharedDoc,
  hasPublicLink: hasPublicLinkOf,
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
  readonly kind: DocKind;
  readonly spaceId: string | null;
  readonly title: string;
  readonly ownerId: string;
  readonly ownerName: string;
  readonly folderId: string | null;
  readonly spaceFolderId: string | null;
  readonly position: string | null;
  readonly formatVersion: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly editedAt: Date;
  readonly editedByUserId: string | null;
  readonly editedByName: string | null;
  readonly isShared: boolean;
  readonly hasPublicLink: boolean;
  readonly spaceMemberRole: DocAccessRole | null;
  readonly grantedRank: number | null;
};

/**
 * A row as `userId` sees it, given all its entries (`sharesOf` keeps those
 * they may know of); `null` when they have no role on it.
 */
const summaryOf = (
  row: DocColumnsRow,
  userId: string,
  entries: ReadonlyArray<EntryRow>,
): DocSummary | null => {
  const isOwner = row.ownerId === userId;
  const role = roleFor({
    userId,
    ownerId: row.ownerId,
    spaceId: row.spaceId,
    spaceMemberRole: row.spaceMemberRole,
    grantedRank: row.grantedRank,
  });
  if (role === null) {
    return null;
  }
  const shares = sharesOf(entries, isOwner, userId);
  return {
    id: row.id,
    kind: row.kind,
    spaceId: row.spaceId,
    title: row.title,
    ownerId: row.ownerId,
    ownerName: row.ownerName,
    isOwner,
    isShared: row.isShared,
    hasPublicLink: row.hasPublicLink,
    role,
    folderId: isOwner ? row.folderId : null,
    spaceFolderId: row.spaceFolderId,
    position: row.spaceId !== null || isOwner ? row.position : null,
    sharedChannelIds: shares.sharedChannels.map((channel) => channel.channelId).toSorted(),
    ...shares,
    formatVersion: row.formatVersion,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    editedAt: row.editedAt,
    editedBy:
      row.editedByUserId === null || row.editedByName === null
        ? null
        : { userId: row.editedByUserId, name: row.editedByName },
  };
};

/**
 * The `doc_access` rows `where` keeps, with the names of who each names
 * and whether `userId` is in its channel.
 */
const entriesQuery = (db: Db, workspaceId: string, userId: string, where: SQL) =>
  db
    .select({
      docId: docAccess.docId,
      userId: docAccess.userId,
      channelId: docAccess.channelId,
      role: docAccess.role,
      userName: users.name,
      userImage: users.image,
      channelName: channels.name,
      channelVisibility: channels.visibility,
      isInChannel: isInChannelOf(workspaceId, userId),
    })
    .from(docAccess)
    .leftJoin(users, eq(users.id, docAccess.userId))
    .leftJoin(
      channels,
      and(eq(channels.id, docAccess.channelId), eq(channels.workspaceId, docAccess.workspaceId)),
    )
    .where(and(eq(docAccess.workspaceId, workspaceId), where));

/** The docs in one Space, as a {@link DocFilter}. */
export const docsInSpace =
  (workspaceId: string, spaceId: string): DocFilter =>
  (column) =>
    sql`${column} in (select ${docs.id} from ${docs} where ${docs.workspaceId} = ${workspaceId} and ${docs.spaceId} = ${spaceId})`;

/**
 * The condition on a `docs` row's kind `column` (the outer row's by
 * default) that keeps `kinds` (the kinds a client can open,
 * `parseDocKinds`). Never left out when `kinds` is every kind this code
 * knows: the table may hold a kind a newer Worker wrote, which this one
 * cannot encode.
 */
export const docKindCondition = (
  kinds: ReadonlyArray<DocKind>,
  column: SQLWrapper = docs.kind,
): SQL => (kinds.length === 0 ? sql`false` : inArray(column, [...kinds]));

/**
 * The docs `filter` covers, of `kinds`, most recently changed first, as
 * `userId` sees them. A doc they have no role on is left out.
 */
export const readSummaries = (
  db: Db,
  workspaceId: string,
  userId: string,
  filter: DocFilter,
  kinds: ReadonlyArray<DocKind>,
) =>
  Effect.gen(function* () {
    const rows = yield* docRowsQuery(
      db,
      workspaceId,
      userId,
      sql`${filter(docs.id)} and ${docKindCondition(kinds)}`,
    );
    if (rows.length === 0) {
      return [];
    }
    const entries = yield* entriesQuery(db, workspaceId, userId, filter(docAccess.docId));
    const entriesByDoc = new Map<string, Array<EntryRow>>();
    for (const entry of entries) {
      const ofDoc = entriesByDoc.get(entry.docId);
      if (ofDoc === undefined) {
        entriesByDoc.set(entry.docId, [entry]);
      } else {
        ofDoc.push(entry);
      }
    }
    const summaries: Array<DocSummary> = [];
    for (const row of rows) {
      const summary = summaryOf(row, userId, entriesByDoc.get(row.id) ?? []);
      if (summary !== null) {
        summaries.push(summary);
      }
    }
    return summaries;
  }).pipe(Effect.mapError(toDatabaseError));

/** One doc as `userId` sees it in their list; `undefined` when they have no role on it. */
export const readSummary = (db: Db, workspaceId: string, userId: string, docId: string) =>
  Effect.map(
    // Opening one doc by id reads it whichever known kind it is; routes check the kind.
    readSummaries(db, workspaceId, userId, oneDoc(docId), docKinds),
    (summaries): DocSummary | undefined => summaries[0],
  );

/** The doc's public link with who turned it on, or `null` when it is off. */
const readPublicLink = (db: Db, workspaceId: string, docId: string) =>
  Effect.gen(function* () {
    const [link] = yield* db
      .select({
        token: docPublicLinks.token,
        enabledByUserId: docPublicLinks.enabledByUserId,
        enabledByName: users.name,
        enabledAt: docPublicLinks.enabledAt,
      })
      .from(docPublicLinks)
      .innerJoin(users, eq(users.id, docPublicLinks.enabledByUserId))
      .where(and(eq(docPublicLinks.workspaceId, workspaceId), eq(docPublicLinks.docId, docId)))
      .pipe(Effect.mapError(toDatabaseError));
    return link ?? null;
  });

/**
 * The active members of each channel in `channelIds` whose members the
 * reader may see (`canSeeChannel` with their workspace role, as
 * `findChannelAccess` and the channel's members route ask), by channel id,
 * each sorted. A channel they may not see members of is missing. Reads
 * nothing when no channel qualifies.
 */
const readVisibleChannelMembers = (
  db: Db,
  workspaceId: string,
  workspaceRole: WorkspaceRole,
  entries: ReadonlyArray<EntryRow>,
) =>
  Effect.gen(function* () {
    const membersOf = new Map<string, Array<string>>();
    const visible = entries.flatMap((entry) =>
      entry.channelId !== null &&
      entry.channelVisibility !== null &&
      canSeeChannel({
        role: workspaceRole,
        visibility: entry.channelVisibility,
        isInChannel: entry.isInChannel,
      })
        ? [entry.channelId]
        : [],
    );
    if (visible.length === 0) {
      return membersOf;
    }
    for (const channelId of visible) {
      membersOf.set(channelId, []);
    }
    const members = yield* db
      .select({ channelId: channelMembers.channelId, userId: channelMembers.userId })
      .from(channelMembers)
      .innerJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.workspaceId, channelMembers.workspaceId),
          eq(workspaceMembers.userId, channelMembers.userId),
        ),
      )
      .where(
        and(
          eq(channelMembers.workspaceId, workspaceId),
          inArray(channelMembers.channelId, visible),
          activeMember,
        ),
      )
      .orderBy(asc(channelMembers.userId))
      .pipe(Effect.mapError(toDatabaseError));
    for (const member of members) {
      membersOf.get(member.channelId)?.push(member.userId);
    }
    return membersOf;
  });

/** Who reads a doc's details: the fields of their `DocAccess` the read needs. */
export type DocDetailsReader = Pick<
  DocAccessFields,
  "workspaceId" | "userId" | "docId" | "workspaceRole"
>;

/** What {@link readDetails} adds on request. */
export interface DocDetailsOptions {
  /**
   * Whether channel entries carry `memberIds` (the move dialog's counts).
   * Off by default, so the share menu and every write's answer never read
   * or send who is in a channel.
   */
  readonly includeChannelMembers?: boolean;
}

/**
 * One doc with its owner and the entries `userId` may see (see
 * {@link DocDetails}); `undefined` when they have no role on it.
 */
export const readDetails = (db: Db, reader: DocDetailsReader, options: DocDetailsOptions = {}) =>
  Effect.gen(function* () {
    const { workspaceId, userId, docId } = reader;
    const [row] = yield* db
      .select({
        ...docColumns(workspaceId, userId),
        ownerImage: users.image,
      })
      .from(docs)
      .leftJoin(users, eq(users.id, docs.ownerId))
      .where(and(eq(docs.workspaceId, workspaceId), eq(docs.id, docId)))
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return undefined;
    }
    const isOwner = row.ownerId === userId;
    const rows = yield* entriesQuery(db, workspaceId, userId, eq(docAccess.docId, docId)).pipe(
      Effect.mapError(toDatabaseError),
    );
    const people: Array<DocAccessEntry> = [];
    const channelEntries: Array<DocAccessEntry & { readonly kind: "channel" }> = [];
    const membersOf =
      options.includeChannelMembers === true
        ? yield* readVisibleChannelMembers(
            db,
            workspaceId,
            reader.workspaceRole,
            rows.filter(
              (entry) => entry.channelId !== null && canSeeChannelEntry(isOwner, entry.isInChannel),
            ),
          )
        : undefined;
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
        const memberIds = membersOf?.get(entry.channelId);
        channelEntries.push({
          kind: "channel",
          channelId: entry.channelId,
          name: entry.channelName,
          role: entry.role,
          ...(memberIds === undefined ? {} : { memberIds }),
        });
      }
    }
    const summary = summaryOf(row, userId, rows);
    if (summary === null) {
      return undefined;
    }
    const details: DocDetails = {
      ...summary,
      ownerImage: row.ownerImage,
      entries: [...people.toSorted(byShareName), ...channelEntries.toSorted(byShareName)],
      publicLink:
        canEditWithDocRole(summary.role) && summary.hasPublicLink
          ? yield* readPublicLink(db, workspaceId, docId)
          : null,
    };
    return details;
  });

/**
 * Everyone who has the doc now, each once, sorted: its owner and the people
 * on its list while they are active members, and the active members in its
 * channels.
 */
export const readAudience = (db: Db, workspaceId: string, docId: string) =>
  readAudienceOfDocs(db, workspaceId, [docId]);

/** Everyone who has any of `docIds` now, each once, sorted, as {@link readAudience}. */
export const readAudienceOfDocs = (db: Db, workspaceId: string, docIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (docIds.length === 0) {
      return [];
    }
    const ids = uuidArray(docIds);
    const rows = yield* db
      .execute<{ readonly user_id: string }>(
        sql`select ${docs.ownerId} as user_id from ${docs}
            join ${workspaceMembers} on ${workspaceMembers.workspaceId} = ${docs.workspaceId} and ${workspaceMembers.userId} = ${docs.ownerId}
            where ${docs.id} = any(${ids}) and ${docs.workspaceId} = ${workspaceId} and ${docs.spaceId} is null and ${activeMember}
          union
          select ${docAccess.userId} from ${docAccess}
            join ${workspaceMembers} on ${workspaceMembers.workspaceId} = ${docAccess.workspaceId} and ${workspaceMembers.userId} = ${docAccess.userId}
            where ${docAccess.docId} = any(${ids}) and ${docAccess.workspaceId} = ${workspaceId} and ${activeMember}
          union
          select ${channelMembers.userId} from ${docAccess}
            join ${channelMembers} on ${channelMembers.channelId} = ${docAccess.channelId} and ${channelMembers.workspaceId} = ${docAccess.workspaceId}
            join ${workspaceMembers} on ${workspaceMembers.workspaceId} = ${channelMembers.workspaceId} and ${workspaceMembers.userId} = ${channelMembers.userId}
            where ${docAccess.docId} = any(${ids}) and ${docAccess.workspaceId} = ${workspaceId} and ${activeMember}
          union
          select ${spaceMembers.userId} from ${docs}
            join ${spaceMembers} on ${spaceMembers.spaceId} = ${docs.spaceId} and ${spaceMembers.workspaceId} = ${docs.workspaceId}
            join ${workspaceMembers} on ${workspaceMembers.workspaceId} = ${spaceMembers.workspaceId} and ${workspaceMembers.userId} = ${spaceMembers.userId}
            where ${docs.id} = any(${ids}) and ${docs.workspaceId} = ${workspaceId} and ${activeMember}`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.user_id).toSorted();
  });

/**
 * The member's docs of `kinds` (prose docs only when left out,
 * `olderClientDocKinds`), most recently changed first: their own, those shared with them, those shared with a
 * channel they are in, and those in Spaces they belong to; with their own
 * folders. This is a read, so it trusts the membership `member` was read
 * with in this request.
 */
export const listDocs = (
  member: WorkspaceMember,
  options: { readonly kinds?: ReadonlyArray<DocKind> } = {},
): Effect.Effect<DocList, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const listed = yield* readSummaries(
      drizzle,
      member.workspaceId,
      member.userId,
      reachableDocs(member.workspaceId, member.userId),
      options.kinds ?? olderClientDocKinds,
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
