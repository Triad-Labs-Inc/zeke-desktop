import type { DocKind } from "@zeke/shared/docRules";
import { hasSearchText, type SearchTextParts } from "@zeke/shared/searchQuery";
import { sql, type SQL } from "drizzle-orm";
import {
  docKindCondition,
  grantedRankOf,
  isSharedOf,
  reachableDocIds,
  spaceMemberRoleOf,
} from "./docReads.ts";
import {
  channelMembers,
  channels,
  docAccess,
  docBlocks,
  docs,
  searchVectorOf,
  users,
} from "./schema.ts";
import type { WorkspaceSearchQuery } from "./search.ts";
import {
  pastSearchCursor,
  searchAnyTermQuery,
  searchOrderOf,
  searchTermQueries,
} from "./searchParts.ts";
import { activeMemberCte, exactTime } from "./threadRowParts.ts";
import type { WorkspaceMember } from "./workspaces.ts";

/**
 * The Docs tab of workspace search (`search.ts`): one statement, and who
 * may see which doc is decided inside it, by the rules of `docReads.ts`:
 *
 * - `me` is the person's member row only while it is active, so an
 *   expired guest finds nothing;
 * - a doc is found only when the person has it now (`reachableDocIds`):
 *   they own it, its access list names them, or it names a channel they
 *   are in. A workspace owner or admin is no exception: someone else's
 *   Private doc is never found;
 * - `kinds` keeps only the kinds the client can open (`parseDocKinds`);
 * - `in:` keeps the docs shared with that channel, and only for someone in
 *   it (or the doc's owner, who sees every entry), so nobody learns what
 *   a channel they are not in holds;
 * - the person's role is decided by `roleFor` (`docReads.ts`) from the
 *   raw inputs the statement reads, as everywhere else;
 * - `sharedChannelNames` names only the channels the person may know of
 *   on the access list (`canSeeChannelEntry`: every one for the owner,
 *   else those they are in).
 *
 * Free text matches the doc as a whole: each word must be in its title or
 * in any block of the readable copy (`doc_blocks`, through
 * `doc_blocks_search_idx`), not all in one, so words split over the title
 * and the body, or over two paragraphs, still find it. A quoted phrase
 * must stay whole within the title or one block. The excerpt and the
 * `relevant` rank use a query of any one term (`searchAnyTermQuery`). No
 * free text, channel or owner finds nothing, as the other tabs.
 */

/**
 * The statement of the Docs tab for `member`, matching the free text
 * `parts`. Exported for the plan test; with no free text, channel or
 * owner, `undefined` (nothing is found).
 */
export const searchDocsStatement = (
  member: WorkspaceMember,
  query: WorkspaceSearchQuery,
  parts: SearchTextParts,
  kinds: ReadonlyArray<DocKind>,
): SQL | undefined => {
  const tsquery = searchAnyTermQuery(parts);
  if (tsquery === undefined && query.channelId === undefined && query.authorUserId === undefined) {
    return undefined;
  }
  const isOwner = sql`${docs.ownerId} = ${member.userId}`;
  const isInChannel = (channelId: SQL) => sql`exists (
    select 1 from ${channelMembers} as mine
    where mine.workspace_id = ${member.workspaceId}::uuid and mine.channel_id = ${channelId}
      and mine.user_id = ${member.userId}
  )`;
  const titleVector = searchVectorOf(docs.title);
  const blockVector = searchVectorOf(sql`block.text`);
  const rank =
    tsquery === undefined
      ? sql`0::real`
      : sql`(ts_rank(${titleVector}, ${tsquery}) + coalesce(best_match.rank, 0::real))::real`;
  const at = sql`${docs.editedAt}`;
  const id = sql`${docs.id}`;
  const conditions: Array<SQL> = [sql`${docs.workspaceId} = ${member.workspaceId}::uuid`];
  if (tsquery !== undefined && hasSearchText(parts)) {
    // No lexeme in any term finds nothing, as the other tabs' null query.
    conditions.push(sql`numnode(${tsquery}) > 0`);
    // A term with no lexeme (empty, `numnode` 0) matches every reachable doc.
    // Keeping the `IN (...)` un-wrapped by `OR` lets Postgres decorrelate it
    // into a semi-join over `docs_title_search_idx` + `doc_blocks_search_idx`
    // and probe `docs` by primary key instead of scanning the table.
    for (const term of searchTermQueries(parts)) {
      conditions.push(sql`${docs.id} in (
        select matched_doc.id from ${docs} as matched_doc
        where numnode(${term}) > 0
          and matched_doc.workspace_id = ${member.workspaceId}::uuid
          and ${searchVectorOf(sql`matched_doc.title`)} @@ ${term}
        union
        select matched_block.doc_id from ${docBlocks} as matched_block
        where numnode(${term}) > 0
          and matched_block.workspace_id = ${member.workspaceId}::uuid
          and ${searchVectorOf(sql`matched_block.text`)} @@ ${term}
        union all
        select reachable.id from reachable where numnode(${term}) = 0
      )`);
    }
  }
  if (query.channelId !== undefined) {
    const channelId = sql`${query.channelId}::uuid`;
    conditions.push(sql`exists (
      select 1 from ${docAccess} as in_channel
      where in_channel.doc_id = ${docs.id} and in_channel.channel_id = ${channelId}
    )`);
    conditions.push(sql`(${isOwner} or ${isInChannel(channelId)})`);
  }
  if (query.authorUserId !== undefined) {
    conditions.push(sql`${docs.ownerId} = ${query.authorUserId}`);
  }
  const ofKinds = docKindCondition(kinds);
  if (ofKinds !== undefined) {
    conditions.push(ofKinds);
  }
  const needsRankBeforeLimit = query.sort === "relevant" && tsquery !== undefined;
  const bestMatchLateral = (docWorkspaceId: SQL, docId: SQL) =>
    tsquery === undefined
      ? sql``
      : sql`left join lateral (
          select candidate.text, ts_rank(candidate.vec, ${tsquery}) as rank
          from (
            select block.text, block.position, ${blockVector} as vec
            from ${docBlocks} as block
            where block.workspace_id = ${docWorkspaceId} and block.doc_id = ${docId}
              and block.text <> ''
          ) as candidate
          where candidate.vec @@ ${tsquery}
          order by rank desc, candidate.position
          limit 1
        ) as best_match on true`;
  const effectiveRank = needsRankBeforeLimit ? sql`scored.rank` : sql`0::real`;
  const past = pastSearchCursor(query, effectiveRank, at, id);
  if (past !== undefined) {
    conditions.push(past);
  }
  const matchedOrder = searchOrderOf(query, effectiveRank, at, id);
  const outerOrder =
    query.sort === "relevant"
      ? sql`matched.sort_rank desc, matched.edited_at desc, matched.id desc`
      : sql`matched.edited_at desc, matched.id desc`;
  const firstBlockText = sql`(
    select block.text from ${docBlocks} as block
    where block.workspace_id = matched.workspace_id and block.doc_id = matched.id
      and block.text <> ''
    order by block.position
    limit 1
  )`;
  const blockText = needsRankBeforeLimit
    ? sql`coalesce(matched.best_text, ${firstBlockText})`
    : tsquery !== undefined
      ? sql`coalesce(best_match.text, ${firstBlockText})`
      : firstBlockText;
  const matchedIsOwner = sql`matched.owner_id = ${member.userId}`;
  return sql`with ${activeMemberCte(member)},
  reachable as (
    ${reachableDocIds(member.workspaceId, member.userId)}
  ),
  matched as (
    select ${docs.id} as id, ${docs.workspaceId} as workspace_id, ${docs.title} as title,
      ${docs.kind} as doc_kind, ${docs.spaceId} as space_id,
      ${docs.ownerId} as owner_id, ${docs.editedAt} as edited_at, ${docs.updatedAt} as updated_at,
      ${needsRankBeforeLimit ? sql`best_match.text` : sql`null::text`} as best_text,
      ${effectiveRank} as sort_rank
    from me
    cross join reachable
    join ${docs} on ${docs.id} = reachable.id
    ${needsRankBeforeLimit ? bestMatchLateral(sql`${docs.workspaceId}`, sql`${docs.id}`) : sql``}
    ${needsRankBeforeLimit ? sql`cross join lateral (select ${rank} as rank) as scored` : sql``}
    where ${sql.join(conditions, sql` and `)}
    order by ${matchedOrder}
    limit ${query.limit + 1}
  )
  select matched.id::text as doc_id, matched.doc_kind, matched.space_id::text as space_id,
    matched.title, matched.owner_id,
    -- docs.owner_id references users.id, so owner_name is never null.
    (select ${users.name} from ${users} where ${users.id} = matched.owner_id) as owner_name,
    ${matchedIsOwner} as is_owner,
    ${isSharedOf(sql`matched.id`, sql`matched.space_id`)} as is_shared,
    ${spaceMemberRoleOf(member.workspaceId, member.userId, sql`matched.space_id`)} as space_member_role,
    ${grantedRankOf(member.workspaceId, member.userId, sql`matched.id`)} as granted_rank,
    coalesce((
      select json_agg(shared.name order by shared.name collate "C")
      from ${docAccess} as entry
      join ${channels} as shared
        on shared.id = entry.channel_id and shared.workspace_id = entry.workspace_id
      where entry.doc_id = matched.id and entry.channel_id is not null
        and (${matchedIsOwner} or ${isInChannel(sql`entry.channel_id`)})
    ), '[]'::json) as shared_channel_names,
    ${blockText} as block_text,
    ${exactTime(sql`matched.edited_at`)} as edited_at,
    ${exactTime(sql`matched.updated_at`)} as updated_at,
    ${exactTime(sql`matched.edited_at`)} as cursor_key, matched.id::text as cursor_id,
    ${query.sort === "relevant" ? sql`(matched.sort_rank)::text` : sql`null`} as cursor_rank
  from matched
  ${!needsRankBeforeLimit && tsquery !== undefined ? bestMatchLateral(sql`matched.workspace_id`, sql`matched.id`) : sql``}
  order by ${outerOrder}`;
};
