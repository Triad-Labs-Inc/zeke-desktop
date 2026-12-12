import { docAccessRoles } from "@zeke/shared/docRules";
import { hasSearchText, type SearchTextParts } from "@zeke/shared/searchQuery";
import { sql, type SQL } from "drizzle-orm";
import { grantedRankOf, reachableDocIds } from "./docReads.ts";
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
 * - `in:` keeps the docs shared with that channel, and only for someone in
 *   it (or the doc's owner, who sees every entry), so nobody learns what
 *   a channel they are not in holds;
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

/** A role's name by its rank (`grantedRankOf`), as an SQL array counted from 1. */
const rolesByRank = sql.raw(`array[${docAccessRoles.map((role) => `'${role}'`).join(", ")}]`);

/**
 * The statement of the Docs tab for `member`, matching the free text
 * `parts`. Exported for the plan test; with no free text, channel or
 * owner, `undefined` (nothing is found).
 */
export const searchDocsStatement = (
  member: WorkspaceMember,
  query: WorkspaceSearchQuery,
  parts: SearchTextParts,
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
  const blockMatches = tsquery === undefined ? sql`false` : sql`${blockVector} @@ ${tsquery}`;
  const blockRank =
    tsquery === undefined
      ? sql`0::real`
      : sql`case when ${blockMatches} then ts_rank(${blockVector}, ${tsquery}) else 0::real end`;
  const rank =
    tsquery === undefined
      ? sql`0::real`
      : sql`(ts_rank(${titleVector}, ${tsquery}) + coalesce(best.rank, 0::real))::real`;
  const at = sql`${docs.editedAt}`;
  const id = sql`${docs.id}`;
  const conditions: Array<SQL> = [
    sql`${docs.workspaceId} = ${member.workspaceId}::uuid`,
    sql`${docs.id} in (${reachableDocIds(member.workspaceId, member.userId)})`,
  ];
  if (tsquery !== undefined && hasSearchText(parts)) {
    // No lexeme in any term finds nothing, as the other tabs' null query.
    conditions.push(sql`numnode(${tsquery}) > 0`);
    // A term with no lexeme (empty, `numnode` 0) asks for nothing.
    for (const term of searchTermQueries(parts)) {
      conditions.push(sql`(numnode(${term}) = 0 or ${titleVector} @@ ${term} or exists (
        select 1 from ${docBlocks} as matched
        where matched.workspace_id = ${docs.workspaceId} and matched.doc_id = ${docs.id}
          and ${searchVectorOf(sql`matched.text`)} @@ ${term}
      ))`);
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
  const past = pastSearchCursor(query, rank, at, id);
  if (past !== undefined) {
    conditions.push(past);
  }
  return sql`with ${activeMemberCte(member)}
  select ${docs.id}::text as doc_id, ${docs.title} as title, ${docs.ownerId} as owner_id,
    -- docs.owner_id references users.id, so owner_name is never null.
    (select ${users.name} from ${users} where ${users.id} = ${docs.ownerId}) as owner_name,
    ${isOwner} as is_owner,
    exists (select 1 from ${docAccess} as entry where entry.doc_id = ${docs.id}) as is_shared,
    case when ${isOwner} then 'edit'
      else (${rolesByRank})[${grantedRankOf(member.workspaceId, member.userId)}] end as role,
    coalesce((
      select json_agg(shared.name order by shared.name collate "C")
      from ${docAccess} as entry
      join ${channels} as shared
        on shared.id = entry.channel_id and shared.workspace_id = entry.workspace_id
      where entry.doc_id = ${docs.id} and entry.channel_id is not null
        and (${isOwner} or ${isInChannel(sql`entry.channel_id`)})
    ), '[]'::json) as shared_channel_names,
    best.text as block_text,
    ${exactTime(sql`${docs.editedAt}`)} as edited_at,
    ${exactTime(sql`${docs.updatedAt}`)} as updated_at,
    ${exactTime(at)} as cursor_key, ${id}::text as cursor_id,
    ${query.sort === "relevant" ? sql`(${rank})::text` : sql`null`} as cursor_rank
  from me
  cross join ${docs}
  left join lateral (
    select block.text, ${blockRank} as rank
    from ${docBlocks} as block
    where block.workspace_id = ${docs.workspaceId} and block.doc_id = ${docs.id}
      and block.text <> ''
    order by ${tsquery === undefined ? sql`block.position` : sql`${blockMatches} desc, rank desc, block.position`}
    limit 1
  ) as best on true
  where ${sql.join(conditions, sql` and `)}
  order by ${searchOrderOf(query, rank, at, id)}
  limit ${query.limit + 1}`;
};
