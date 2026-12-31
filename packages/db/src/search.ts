import { type DocKind, olderClientDocKinds } from "@zeke/shared/docRules";
import { mediaFamilies, type MediaFamily } from "@zeke/shared/messageFileRules";
import {
  type SearchFileType,
  searchMaxLimit,
  type SearchSort,
  type SearchTab,
  type SearchTextParts,
  searchTextParts,
} from "@zeke/shared/searchQuery";
import { isUtcInstantText } from "@zeke/shared/utcInstants";
import { sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import { slackMentionPeopleOf } from "./messageRowParts.ts";
import { channelCutoffOf } from "./messageRetention.ts";
import {
  channelMembers,
  channels,
  isRetentionCandidateRow,
  isSearchableFileRow,
  messageFiles,
  messages,
  pinnedMessages,
  searchVectorOf,
  users,
  workspaceMembers,
  workspaces,
} from "./schema.ts";
import { searchDocsStatement } from "./searchDocs.ts";
import {
  pastSearchCursor,
  searchOrderOf,
  searchQueryExpression,
  searchRankOf,
} from "./searchParts.ts";
import {
  type ChannelHitRow,
  type DocHitRow,
  type CursorRow,
  type FileHitRow,
  type MessageHitRow,
  type PersonHitRow,
  type SearchCursorDetails,
  type SearchHitDetails,
  type SearchResultsDetails,
  toChannelHit,
  toDocHit,
  toFileHit,
  toMessageHit,
  toPersonHit,
} from "./searchRows.ts";
import {
  activeMemberCte,
  exactTime,
  messageAuthorColumns,
  messageAuthorJoin,
  placeColumns,
  placeJoins,
  readablePlace,
} from "./threadRowParts.ts";
import { activeMember, uuidShape, type WorkspaceMember } from "./workspaces.ts";

/**
 * Workspace search (`Search.ts` in `@zeke/shared` says what each tab
 * finds). One statement per page, and who may see what is decided inside
 * it, never by filtering rows afterwards:
 *
 * - `me` is the person's member row only while it is active (an expired
 *   guest's is empty), so every tab is empty without one;
 * - messages and files come only from a channel the person may read now
 *   (`placeJoins` and `readablePlace`, as the Inbox reads them: a guest
 *   only from the channels and conversations they are in), only written
 *   messages a delete has not taken, and only those the channel keeps
 *   now by Postgres' clock (`channelCutoffOf`), so a message past "Keep
 *   messages" that the sweep has not reached yet is never found; a file
 *   only once ready and sent with such a message;
 * - docs only those the person has now (`searchDocs.ts`), never another
 *   person's Private doc, whatever their workspace role;
 * - channels are named channels the person may read (`readablePlace`);
 * - people are the active members, and for a guest only themselves and
 *   the people who share a channel or conversation with them.
 *
 * A `channelId` the person may not read, or that is not of this
 * workspace, finds nothing, as one that does not exist.
 *
 * Free text matches through `searchVectorOf`, the expression of the GIN
 * indexes `messages_workspace_search_idx` and `message_files_search_idx`: every
 * word by its start (`'word':*`, read by Postgres' own parser), and each
 * quoted phrase in order (`phraseto_tsquery`). Messages and files with no
 * free text, no channel, no author and (messages) not `pinned` find
 * nothing: they would walk the whole workspace. With a channel (`in:`) a
 * filter alone browses it: `is:pinned`, `has:file`, `has:link` or `from:`
 * with no words lists the channel's matches, newest first. `pinned` alone
 * reads the workspace's pins first (`pinned_messages`), a short list.
 */

export type {
  SearchChannelHitDetails,
  SearchCursorDetails,
  SearchDocHitDetails,
  SearchFileHitDetails,
  SearchHitDetails,
  SearchMessageHitDetails,
  SearchPersonHitDetails,
  SearchResultsDetails,
} from "./searchRows.ts";

/** What {@link searchWorkspace} is asked. */
export interface WorkspaceSearchQuery {
  readonly tab: SearchTab;
  /** Free text (`ParsedSearchQuery.text`); the operators come as the fields below. */
  readonly text: string;
  /** `in:`: only this channel's messages and files. */
  readonly channelId?: string | undefined;
  /** `from:`: only this member's messages and files. */
  readonly authorUserId?: string | undefined;
  readonly hasFile: boolean;
  readonly hasLink: boolean;
  /** `is:pinned`: only pinned messages (the Messages tab; files ignore it). */
  readonly pinned?: boolean | undefined;
  readonly fileType: SearchFileType;
  readonly sort: SearchSort;
  readonly limit: number;
  readonly cursor?: SearchCursorDetails | undefined;
  /**
   * The doc kinds the Docs tab finds (`parseDocKinds`); prose docs only when
   * left out (`olderClientDocKinds`).
   */
  readonly docKinds?: ReadonlyArray<DocKind> | undefined;
}

/** A cursor's rank as `real::text` writes one, bounded to Postgres float4. */
const searchCursorRank = /^[0-9]+(?:\.[0-9]+)?(?:e[-+]?[0-9]+)?$/;
const float4MinNormal = 1.1754944e-38;
const float4Max = 3.4028234e38;

/** The longest cursor key or id (a name or user id) the statement takes. */
const searchCursorKeyMaxLength = 512;

/** Whether `rank` fits Postgres `real` without overflowing or underflowing. */
const isPostgresRealRank = (rank: string) => {
  if (!searchCursorRank.test(rank)) {
    return false;
  }
  const value = Number(rank);
  return (
    Number.isFinite(value) && (value === 0 || (value >= float4MinNormal && value <= float4Max))
  );
};

/** Whether `text` is storable in Postgres text parameters (no NUL). */
const isStorableCursorText = (text: string) => !text.includes("\u0000");

/**
 * Whether `cursor` matches the shape of `tab` and `sort`: shared by the
 * route (returning 400 on mismatch) and {@link searchWorkspace}.
 */
export const isSearchCursorOf = (
  tab: SearchTab,
  sort: SearchSort,
  cursor: SearchCursorDetails,
): boolean => {
  if (tab === "messages" || tab === "docs" || tab === "files") {
    return (
      isUtcInstantText(cursor.key) &&
      !cursor.key.startsWith("0000-") &&
      uuidShape.test(cursor.id) &&
      (sort === "relevant"
        ? cursor.rank !== null && isPostgresRealRank(cursor.rank)
        : cursor.rank === null)
    );
  }
  if (
    cursor.rank !== null ||
    cursor.key.length > searchCursorKeyMaxLength ||
    !isStorableCursorText(cursor.key)
  ) {
    return false;
  }
  if (tab === "people") {
    return (
      cursor.id !== "" &&
      cursor.id.length <= searchCursorKeyMaxLength &&
      isStorableCursorText(cursor.id)
    );
  }
  return uuidShape.test(cursor.id);
};

/** Whether a message's text holds a link: a preview was kept for one, or a URL is written. */
const hasLinkOf = sql`(${messages.linkPreviews} is not null or ${messages.text} ~* 'https?://')`;

/** The media kinds of `family`, as an SQL list. */
const mediaKindsOf = (family: MediaFamily) =>
  sql.raw(
    `(${Object.entries(mediaFamilies)
      .filter(([, of]) => of === family)
      .map(([kind]) => `'${kind}'`)
      .join(", ")})`,
  );

const knownMediaKinds = sql.raw(
  `(${Object.keys(mediaFamilies)
    .map((kind) => `'${kind}'`)
    .join(", ")})`,
);

/** A `message_files` row (`file`) of `type`; `undefined` for `all`. */
const fileTypeCondition = (file: SQL, type: SearchFileType): SQL | undefined => {
  if (type === "all") {
    return undefined;
  }
  if (type === "image") {
    return sql`${file}.kind is not null`;
  }
  if (type === "other") {
    return sql`(${file}.kind is null
      and (${file}.media_kind is null or ${file}.media_kind not in ${knownMediaKinds}))`;
  }
  return sql`${file}.media_kind in ${mediaKindsOf(type)}`;
};

/**
 * The CTEs every message and file statement shares: `me` (active member)
 * and `kept` (the workspace's own "Keep messages").
 */
const preludeOf = (member: WorkspaceMember) => sql`with ${activeMemberCte(member)},
  kept as materialized (
    select ${workspaces.messageRetention} as choice from ${workspaces}
    where ${workspaces.id} = ${member.workspaceId}::uuid
  )`;

const messageConditions = (member: WorkspaceMember, query: WorkspaceSearchQuery) => {
  const conditions: Array<SQL> = [
    sql`${messages.workspaceId} = ${member.workspaceId}::uuid`,
    isRetentionCandidateRow,
    readablePlace,
    sql`${messages.createdAt} >= coalesce(${channelCutoffOf(sql`place.message_retention`, sql`kept.choice`)}, '-infinity'::timestamptz)`,
  ];
  if (query.channelId !== undefined) {
    conditions.push(sql`${messages.channelId} = ${query.channelId}::uuid`);
  }
  if (query.authorUserId !== undefined) {
    conditions.push(sql`${messages.authorUserId} = ${query.authorUserId}`);
  }
  return conditions;
};

/**
 * Shared builder for the Messages and Files tabs: both enforce active
 * membership, readable channels, active retention, non-empty search
 * bounds, `tsquery` matching, `hasLink`, cursor pagination, and sort order.
 * Author joins, conversation people, and Slack mention lookups run only
 * after `LIMIT` on the returned page rows.
 */
const messageSearchStatement = (
  member: WorkspaceMember,
  query: WorkspaceSearchQuery,
  parts: SearchTextParts,
  spec: {
    readonly vector: SQL;
    readonly id: SQL;
    readonly source: SQL;
    readonly conditions: ReadonlyArray<SQL>;
    readonly innerColumns: SQL;
    readonly outerColumns: SQL;
    /** Whether the statement is bounded without words, channel or author (`is:pinned`). */
    readonly boundedAlone?: boolean;
  },
): SQL | undefined => {
  const tsquery = searchQueryExpression(parts);
  if (
    tsquery === undefined &&
    query.channelId === undefined &&
    query.authorUserId === undefined &&
    spec.boundedAlone !== true
  ) {
    return undefined;
  }
  const computesRank = query.sort === "relevant" && tsquery !== undefined;
  const rank = computesRank ? sql`scored.rank` : sql`0::real`;
  const at = sql`${messages.createdAt}`;
  const conditions: Array<SQL> = [...spec.conditions, ...messageConditions(member, query)];
  if (tsquery !== undefined) {
    conditions.push(sql`${spec.vector} @@ ${tsquery}`);
  }
  if (query.hasLink) {
    conditions.push(hasLinkOf);
  }
  const past = pastSearchCursor(query, rank, at, spec.id);
  if (past !== undefined) {
    conditions.push(past);
  }
  const outerOrder =
    query.sort === "relevant"
      ? sql`hits.sort_rank desc, hits.created_at desc, hits.sort_id desc`
      : sql`hits.created_at desc, hits.sort_id desc`;
  return sql`${preludeOf(member)},
  hits as (
    select place.id as place_id, ${messages.id} as message_id,
      ${messages.parentMessageId} as parent_message_id,
      ${messages.sequence} as sequence, ${messages.authorUserId} as author_user_id,
      ${messages.slackAuthorId} as slack_author_id, ${messages.createdAt} as created_at,
      ${spec.innerColumns},
      ${spec.id} as sort_id, ${rank} as sort_rank
    from me
    cross join kept
    ${spec.source}
    ${placeJoins(member)}
    ${computesRank ? sql`cross join lateral (select ${searchRankOf(spec.vector, tsquery)} as rank) as scored` : sql``}
    where ${sql.join(conditions, sql` and `)}
    order by ${searchOrderOf(query, rank, at, spec.id)}
    limit ${query.limit + 1}
  )
  select ${placeColumns}, hits.message_id, hits.parent_message_id,
    ${messageAuthorColumns(sql`hits`)}, ${spec.outerColumns},
    ${exactTime(sql`hits.created_at`)} as cursor_key, hits.sort_id::text as cursor_id,
    ${query.sort === "relevant" ? sql`(hits.sort_rank)::text` : sql`null`} as cursor_rank
  from hits
  join ${channels} as place
    on place.id = hits.place_id and place.workspace_id = ${member.workspaceId}::uuid
  ${messageAuthorJoin(sql`hits`)}
  order by ${outerOrder}`;
};

/** Whether the `messages` row is pinned: by the primary key of `pinned_messages`. */
const isPinnedOf = sql`exists (
  select 1 from ${pinnedMessages} as pin
  where pin.channel_id = ${messages.channelId} and pin.message_id = ${messages.id}
)`;

/**
 * The statement of the Messages tab, exported for the plan test; with no
 * free text, channel, author or `pinned`, `undefined` (nothing is found).
 * `within` narrows what the person may read further, over `place` and `own`
 * (`agentReach.ts`).
 */
export const searchMessagesStatement = (
  member: WorkspaceMember,
  query: WorkspaceSearchQuery,
  parts: SearchTextParts = searchTextParts(query.text),
  within?: SQL,
): SQL | undefined => {
  const extra: Array<SQL> = within === undefined ? [] : [within];
  const pinnedOnly = query.pinned === true;
  const startsFromWorkspacePins =
    pinnedOnly && query.channelId === undefined && query.authorUserId === undefined;
  if (pinnedOnly && !startsFromWorkspacePins) {
    extra.push(isPinnedOf);
  }
  if (query.hasFile) {
    extra.push(sql`${messages.fileCount} > 0`);
  }
  const typed = fileTypeCondition(sql`typed`, query.fileType);
  if (typed !== undefined) {
    extra.push(sql`exists (
      select 1 from ${messageFiles} as typed
      where typed.message_id = ${messages.id} and typed.channel_id = ${messages.channelId}
        and typed.status = 'ready' and ${typed}
    )`);
  }
  return messageSearchStatement(member, query, parts, {
    vector: searchVectorOf(messages.text),
    id: sql`${messages.id}`,
    // `is:pinned` with neither words, channel nor author starts from the
    // workspace's pins, a short list, rather than walking every message.
    source: startsFromWorkspacePins
      ? sql`cross join ${pinnedMessages} as workspace_pin
          join ${messages}
            on ${messages.id} = workspace_pin.message_id
            and ${messages.channelId} = workspace_pin.channel_id
            and workspace_pin.workspace_id = ${member.workspaceId}::uuid`
      : sql`cross join ${messages}`,
    conditions: extra,
    innerColumns: sql`${messages.text} as text, ${messages.mentions} as mentions,
      ${messages.replyCount} as reply_count, ${messages.fileCount} as file_count,
      ${hasLinkOf} as has_link, ${pinnedOnly ? sql`true` : isPinnedOf} as is_pinned`,
    outerColumns: sql`hits.text,
      ${slackMentionPeopleOf(sql`hits.mentions`, member.workspaceId)} as slack_mention_people,
      hits.reply_count, hits.file_count, hits.has_link, hits.is_pinned`,
    boundedAlone: pinnedOnly,
  });
};

/**
 * The statement of the Files tab, exported for the plan test; with no
 * free text, channel or author, `undefined` (nothing is found).
 */
export const searchFilesStatement = (
  member: WorkspaceMember,
  query: WorkspaceSearchQuery,
  parts: SearchTextParts = searchTextParts(query.text),
): SQL | undefined => {
  const extra: Array<SQL> = [
    sql`${messageFiles.workspaceId} = ${member.workspaceId}::uuid`,
    isSearchableFileRow,
  ];
  const typed = fileTypeCondition(sql`${messageFiles}`, query.fileType);
  if (typed !== undefined) {
    extra.push(typed);
  }
  return messageSearchStatement(member, query, parts, {
    vector: searchVectorOf(messageFiles.name),
    id: sql`${messageFiles.id}`,
    source: sql`cross join ${messageFiles}
      join ${messages}
        on ${messages.id} = ${messageFiles.messageId}
        and ${messages.channelId} = ${messageFiles.channelId}`,
    conditions: extra,
    innerColumns: sql`${messageFiles.id} as file_id, ${messageFiles.name} as name,
      ${messageFiles.kind} as file_kind, ${messageFiles.mediaKind} as media_kind,
      ${messageFiles.size} as size, ${messageFiles.previewSize} is not null as has_preview`,
    outerColumns: sql`hits.file_id, hits.name, hits.file_kind, hits.media_kind,
      hits.size, hits.has_preview`,
  });
};

/** Each word of the free text (phrases' words included) somewhere in `name`, in any case. */
const nameHasWords = (name: SQL, parts: SearchTextParts) =>
  [...parts.words, ...parts.phrases.flatMap((phrase) => phrase.split(" "))].map(
    (word) => sql`strpos(lower(${name}), lower(${word}::text)) > 0`,
  );

/** The statement of the Channels tab: by name, then id. */
const searchChannelsStatement = (member: WorkspaceMember, query: WorkspaceSearchQuery) => {
  const conditions: Array<SQL> = [
    sql`place.workspace_id = ${member.workspaceId}::uuid`,
    sql`place.kind = 'channel'`,
    readablePlace,
    ...nameHasWords(sql`place.name`, searchTextParts(query.text)),
  ];
  if (query.cursor !== undefined) {
    conditions.push(
      sql`(place.name collate "C", place.id) > (${query.cursor.key}::text collate "C", ${query.cursor.id}::uuid)`,
    );
  }
  return sql`with ${activeMemberCte(member)}
  select place.id as channel_id, place.name, place.visibility, place.is_general,
    own.user_id is not null as is_member,
    (select count(*) from ${channelMembers} as counted
      join ${workspaceMembers}
        on ${workspaceMembers.workspaceId} = counted.workspace_id
        and ${workspaceMembers.userId} = counted.user_id
      where counted.channel_id = place.id and ${activeMember}) as member_count,
    ${exactTime(sql`place.created_at`)} as created_at,
    place.name as cursor_key, place.id::text as cursor_id, null as cursor_rank
  from me
  cross join ${channels} as place
  left join ${channelMembers} as own
    on own.channel_id = place.id and own.user_id = ${member.userId}
      and own.workspace_id = ${member.workspaceId}::uuid
  where ${sql.join(conditions, sql` and `)}
  order by place.name collate "C", place.id
  limit ${query.limit + 1}`;
};

/**
 * Whether the person of the `workspace_members` row is active in the
 * member's workspace and one the member is shown: a guest is shown
 * themselves and whoever shares a channel or conversation with them, of
 * those `placesWithin` keeps, over `place` and `own`. Over `me`.
 */
export const isPersonShownTo = (member: WorkspaceMember, placesWithin: SQL = sql`true`): SQL =>
  sql`${workspaceMembers.workspaceId} = ${member.workspaceId}::uuid and ${activeMember}
    and (me.role <> 'guest' or ${workspaceMembers.userId} = ${member.userId} or exists (
      select 1 from ${channelMembers} as own
      join ${channels} as place on place.id = own.channel_id
      join ${channelMembers} as theirs on theirs.channel_id = own.channel_id
      where own.workspace_id = ${member.workspaceId}::uuid and own.user_id = ${member.userId}
        and theirs.user_id = ${workspaceMembers.userId} and ${placesWithin}
    ))`;

/**
 * The statement of the People tab: by name in any case, then name, then
 * id, each byte by byte ({@link isPersonShownTo}).
 */
const searchPeopleStatement = (
  member: WorkspaceMember,
  query: WorkspaceSearchQuery,
  placesWithin?: SQL,
) => {
  const sortKey = sql`(lower(${users.name}) collate "C", ${users.name} collate "C", ${workspaceMembers.userId} collate "C")`;
  const conditions: Array<SQL> = [
    isPersonShownTo(member, placesWithin),
    ...nameHasWords(sql`${users.name}`, searchTextParts(query.text)),
  ];
  if (query.cursor !== undefined) {
    const { key, id } = query.cursor;
    conditions.push(
      sql`${sortKey} > (lower(${key}::text) collate "C", ${key}::text collate "C", ${id}::text collate "C")`,
    );
  }
  return sql`with ${activeMemberCte(member)}
  select ${workspaceMembers.userId} as user_id, ${users.name} as name, ${users.image} as image,
    ${workspaceMembers.role} as role, ${workspaceMembers.userId} = ${member.userId} as is_self,
    ${users.name} as cursor_key, ${workspaceMembers.userId} as cursor_id, null as cursor_rank
  from me
  cross join ${workspaceMembers}
  join ${users} on ${users.id} = ${workspaceMembers.userId}
  where ${sql.join(conditions, sql` and `)}
  order by ${sortKey}
  limit ${query.limit + 1}`;
};

/** Whether `query` is one {@link searchWorkspace} takes; anything else is a defect. */
const isWholeQuery = (query: WorkspaceSearchQuery) => {
  if (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit > searchMaxLimit) {
    return false;
  }
  if (query.channelId !== undefined && !uuidShape.test(query.channelId)) {
    return false;
  }
  return query.cursor === undefined || isSearchCursorOf(query.tab, query.sort, query.cursor);
};

/** The page of `rows` (one past the limit, to tell whether more follow). */
const pageOf = <Row extends CursorRow>(
  query: WorkspaceSearchQuery,
  rows: ReadonlyArray<Row>,
  toHit: (row: Row) => SearchHitDetails,
): SearchResultsDetails => {
  const hasMore = rows.length > query.limit;
  const kept = hasMore ? rows.slice(0, query.limit) : rows;
  const last = kept.at(-1);
  return {
    tab: query.tab,
    hits: kept.map(toHit),
    nextCursor:
      hasMore && last !== undefined
        ? { key: last.cursor_key, id: last.cursor_id, rank: last.cursor_rank }
        : null,
  };
};

/**
 * A page of at most `limit` hits of one tab of workspace search, for
 * `member`, after `cursor` (the `nextCursor` of the page before) or from
 * the first: messages and files newest first or best match first,
 * docs by their text's last change or best match first, channels and
 * people by name. One statement; see the top of this file
 * for who sees what.
 *
 * `limit` must be 1 to `searchMaxLimit`, `channelId` a uuid, and `cursor`
 * of the tab's and sort's form, which the server checks first; another
 * value is a defect here.
 */
export const searchWorkspace = (
  member: WorkspaceMember,
  query: WorkspaceSearchQuery,
): Effect.Effect<SearchResultsDetails, DatabaseError, Database> => searchWithin(member, query);

/**
 * {@link searchWorkspace} with the places it takes messages from, and those
 * that show a guest their people, narrowed by `within` inside the
 * statement, before the page is cut (`agentReach.ts`).
 * `index.ts` does not export it.
 */
export const searchWithin = (
  member: WorkspaceMember,
  query: WorkspaceSearchQuery,
  within?: SQL,
): Effect.Effect<SearchResultsDetails, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!isWholeQuery(query)) {
      return yield* Effect.die(
        new Error(`A search takes a limit of 1 to ${searchMaxLimit} and a cursor of its tab.`),
      );
    }
    const drizzle = drizzleOf(yield* Database);
    const rowsOf = <Row extends CursorRow>(statement: SQL | undefined) =>
      statement === undefined
        ? Effect.succeed<ReadonlyArray<Row>>([])
        : drizzle.execute<Row>(statement, "objects").pipe(
            Effect.map((result): ReadonlyArray<Row> => [...result]),
            Effect.mapError(toDatabaseError),
          );
    if (query.tab === "messages") {
      const parts = searchTextParts(query.text);
      const rows = yield* rowsOf<MessageHitRow>(
        searchMessagesStatement(member, query, parts, within),
      );
      return pageOf(query, rows, (row) => toMessageHit(row, parts));
    }
    if (query.tab === "docs") {
      const parts = searchTextParts(query.text);
      const rows = yield* rowsOf<DocHitRow>(
        searchDocsStatement(member, query, parts, query.docKinds ?? olderClientDocKinds),
      );
      return pageOf(query, rows, (row) => toDocHit(row, member.userId, parts));
    }
    if (query.tab === "files") {
      return pageOf(
        query,
        yield* rowsOf<FileHitRow>(searchFilesStatement(member, query)),
        toFileHit,
      );
    }
    if (query.tab === "channels") {
      const rows = yield* rowsOf<ChannelHitRow>(searchChannelsStatement(member, query));
      return pageOf(query, rows, toChannelHit);
    }
    const rows = yield* rowsOf<PersonHitRow>(searchPeopleStatement(member, query, within));
    return pageOf(query, rows, toPersonHit);
  }).pipe(Effect.withSpan("searchWorkspace"));
