import {
  canCommentWithDocRole,
  docAccessRoles,
  type DocKind,
  docKinds,
} from "@zeke/shared/docRules";
import { sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import { spaceDocsOf } from "./docReads.ts";
import type { DocAccess } from "./docs.ts";
import { InboxItemNotFound } from "./inboxReads.ts";
import {
  channelMembers,
  docAccess,
  docCommentInboxReads,
  docCommentReplies,
  docComments,
  docs,
  users,
  workspaceMembers,
} from "./schema.ts";
import { excerptLength } from "./threadRowParts.ts";
import { activeMember, uuidShape, type WorkspaceMember } from "./workspaces.ts";

/**
 * The Inbox's doc comment items (`inbox.ts`, `inboxBranches.ts`): who a
 * comment concerns, what its item shows, and marking it read.
 *
 * A comment's item is someone's only while they have `comment` or `edit`
 * on its doc now ({@link commentableDocsOf}, read live in the statement as
 * `docReads.ts` decides roles: owner, own entry, or an entry of a channel
 * they are in), never a viewer's, and only while their member row is
 * active (the Inbox's `me`). Deleting a doc deletes its comments, their
 * replies and their read rows.
 *
 * Within that, the events of comment `c` on doc `doc` that concern the
 * person ({@link docCommentEventsOf}), each by someone else:
 *
 * - `c` itself, when it mentions them or the doc is theirs;
 * - each reply, when it mentions them, or `c` is theirs, or the doc is
 *   theirs, or they replied in `c` before it.
 *
 * With the Mentions filter only the events that mention them count. The
 * item's time is its newest event; it is unread while that is after both
 * "Mark all as read" and the comment's own read row.
 */

/** The roles that see comments (`canCommentWithDocRole`), as an SQL list. */
const commentingRoles = sql.raw(
  `(${docAccessRoles
    .filter(canCommentWithDocRole)
    .map((role) => `'${role}'`)
    .join(", ")})`,
);

/**
 * `and <kind> in kinds`, or nothing when `kinds` names every kind (or is
 * left out), for a `docs` row's kind column `kind`.
 */
const ofKinds = (kind: SQL, kinds: ReadonlyArray<DocKind> | undefined) => {
  if (kinds === undefined || docKinds.every((each) => kinds.includes(each))) {
    return sql``;
  }
  if (kinds.length === 0) {
    return sql`and false`;
  }
  return sql`and ${kind} in (${sql.join(
    kinds.map((each) => sql`${each}`),
    sql`, `,
  )})`;
};

/**
 * The docs of the workspace `member` has `comment` or `edit` on now, as
 * rows of `id`, `owner_id` and `title`: their own, those whose entry for
 * them gives at least `comment`, those whose entry for a channel they
 * are in does, and those in Spaces where their role does; only those of
 * `kinds` when given (the kinds a client can open). Each part reads
 * through its own index.
 */
export const commentableDocsOf = (
  member: WorkspaceMember | DocAccess,
  kinds?: ReadonlyArray<DocKind>,
) => sql`(
  select ${docs.id} as id, ${docs.ownerId} as owner_id, ${docs.title} as title from ${docs}
  where ${docs.workspaceId} = ${member.workspaceId}::uuid and ${docs.ownerId} = ${member.userId}
    and ${docs.spaceId} is null ${ofKinds(sql`${docs.kind}`, kinds)}
  union
  select shared.id, shared.owner_id, shared.title from ${docAccess} as entry
  join ${docs} as shared on shared.id = entry.doc_id and shared.workspace_id = entry.workspace_id
  where entry.workspace_id = ${member.workspaceId}::uuid and entry.user_id = ${member.userId}
    and entry.role in ${commentingRoles} ${ofKinds(sql`shared.kind`, kinds)}
  union
  select shared.id, shared.owner_id, shared.title from ${channelMembers} as mine
  join ${docAccess} as entry
    on entry.workspace_id = mine.workspace_id and entry.channel_id = mine.channel_id
  join ${docs} as shared on shared.id = entry.doc_id and shared.workspace_id = entry.workspace_id
  where mine.workspace_id = ${member.workspaceId}::uuid and mine.user_id = ${member.userId}
    and entry.role in ${commentingRoles} ${ofKinds(sql`shared.kind`, kinds)}
  union
  ${spaceDocsOf(
    member.workspaceId,
    member.userId,
    sql`${docs.id}, ${docs.ownerId}, ${docs.title}`,
    commentingRoles,
    ofKinds(sql`${docs.kind}`, kinds),
  )}
)`;

/**
 * The events of the `doc_comments` row `comment` (on a doc owned by
 * `ownerId`) that concern `userId`, as rows of `at`, `reply_id` (`null`
 * for the comment itself), `author_id`, `body` and `mentions` (whether it
 * mentions them). With `mentionsOnly`, only those that mention them.
 */
export const docCommentEventsOf = (
  userId: string,
  comment: SQL,
  ownerId: SQL,
  mentionsOnly: boolean,
) => {
  const isOwner = sql`${ownerId} = ${userId}`;
  const mentions = (ids: SQL) => sql`${userId}::text = any(${ids})`;
  const commentMentions = mentions(sql`${comment}.mentioned_user_ids`);
  if (mentionsOnly) {
    const replyMentions = mentions(sql`reply.mentioned_user_ids`);
    return sql`(
      select ${comment}.created_at as at, null::uuid as reply_id, ${comment}.author_id as author_id,
        ${comment}.body as body, ${commentMentions} as mentions
      where ${comment}.author_id <> ${userId} and ${commentMentions}
      union all
      select reply.created_at, reply.id, reply.author_id, reply.body, ${replyMentions}
      from ${docCommentReplies} as reply
      where reply.comment_id = ${comment}.id and reply.author_id <> ${userId} and ${replyMentions}
    )`;
  }
  const replyMentions = mentions(sql`r.mentioned_user_ids`);
  return sql`(
    select ${comment}.created_at as at, null::uuid as reply_id, ${comment}.author_id as author_id,
      ${comment}.body as body, ${commentMentions} as mentions
    where ${comment}.author_id <> ${userId} and (${commentMentions} or ${isOwner})
    union all
    select r.created_at, r.id, r.author_id, r.body, ${replyMentions}
    from (
      select reply.created_at, reply.id, reply.author_id, reply.body, reply.mentioned_user_ids,
        min(reply.created_at) filter (where reply.author_id = ${userId}) over () as first_own_reply_at
      from ${docCommentReplies} as reply
      where reply.comment_id = ${comment}.id
    ) as r
    where r.author_id <> ${userId}
      and (${replyMentions} or ${comment}.author_id = ${userId} or ${isOwner}
        or r.created_at > r.first_own_reply_at)
  )`;
};

/**
 * The newest event time of `comment` that concerns `userId` (`null` with
 * none), computed in a single aggregate scan over its replies without
 * self-joining or buffering rows.
 */
export const docCommentNewestEventAt = (
  userId: string,
  comment: SQL,
  ownerId: SQL,
  mentionsOnly: boolean,
) => {
  const isOwner = sql`${ownerId} = ${userId}`;
  const commentMentions = sql`${userId}::text = any(${comment}.mentioned_user_ids)`;
  const replyMentions = sql`${userId}::text = any(reply.mentioned_user_ids)`;
  if (mentionsOnly) {
    return sql`(
      select greatest(
        case when ${comment}.author_id <> ${userId} and ${commentMentions}
          then ${comment}.created_at end,
        max(reply.created_at) filter (where reply.author_id <> ${userId} and ${replyMentions})
      ) as at
      from ${docCommentReplies} as reply
      where reply.comment_id = ${comment}.id
    )`;
  }
  // If any reply by someone else came after the person's first reply, the
  // newest reply by someone else necessarily came after it too.
  return sql`(
    select greatest(
      case when ${comment}.author_id <> ${userId} and (${commentMentions} or ${isOwner})
        then ${comment}.created_at end,
      case
        when ${comment}.author_id = ${userId} or ${isOwner}
          then max(reply.created_at) filter (where reply.author_id <> ${userId})
        when max(reply.created_at) filter (where reply.author_id <> ${userId})
          > min(reply.created_at) filter (where reply.author_id = ${userId})
          then max(reply.created_at) filter (where reply.author_id <> ${userId})
        else max(reply.created_at) filter (where reply.author_id <> ${userId} and ${replyMentions})
      end
    ) as at
    from ${docCommentReplies} as reply
    where reply.comment_id = ${comment}.id
  )`;
};

/**
 * Whether the item of `comment` is unread for `userId` at `at`: after
 * "Mark all as read" (`mark.at`) and after its own read row, if any.
 */
export const docCommentUnread = (userId: string, comment: SQL, at: SQL) => sql`(${at} > mark.at
  and not exists (
    select 1 from ${docCommentInboxReads} as doc_read
    where doc_read.comment_id = ${comment}.id and doc_read.user_id = ${userId}
      and doc_read.read_at >= ${at}
  ))`;

/**
 * What a doc comment item of the page (`page`) shows, as `doc_item`: its
 * doc, its quote and reply count, and its newest event's author, text and
 * reason. `null` columns on any other kind of item.
 */
export const docCommentItemJoin = (member: WorkspaceMember, mentionsOnly: boolean) => {
  const events = docCommentEventsOf(
    member.userId,
    sql`noted`,
    sql`noted_doc.owner_id`,
    mentionsOnly,
  );
  return sql`left join lateral (
    select noted_doc.id as doc_id, noted_doc.title as doc_title, noted.id as comment_id,
      left(noted.quote, ${excerptLength}) as doc_quote,
      (select count(*) from ${docCommentReplies} as counted
        where counted.comment_id = noted.id) as doc_reply_count,
      newest.author_id as doc_author_id, doc_author.name as doc_author_name,
      doc_author.image as doc_author_image,
      left(newest.body, ${excerptLength}) as doc_excerpt,
      char_length(newest.body) > ${excerptLength} as doc_excerpt_cut,
      -- The reason of the newest event itself, as its author and text are:
      -- an earlier mention by someone else is never shown as theirs.
      case
        when newest.mentions then 'mention'
        when newest.reply_id is not null then 'reply'
        else 'comment'
      end as doc_reason
    from ${docComments} as noted
    join ${docs} as noted_doc
      on noted_doc.id = noted.doc_id and noted_doc.workspace_id = noted.workspace_id
    cross join lateral (
      select event.* from ${events} as event
      order by event.at desc, event.reply_id desc nulls last
      limit 1
    ) as newest
    join ${users} as doc_author on doc_author.id = newest.author_id
    where page.kind = 'doc_comment' and noted.id = page.id
      and noted.workspace_id = ${member.workspaceId}::uuid
  ) as doc_item on true`;
};

/**
 * Marks the Inbox item of the comment `commentId` read for the person of
 * `access`, up to the newest of its events this statement sees, never
 * Postgres' time now: a reply still waiting on the doc's lock, or not yet
 * committed, takes a later time (`nextDocEventAt` in `docComments.ts`) and
 * stays unread. Marking twice keeps the later time.
 *
 * A viewer, a comment of another doc or workspace, an id that is not a
 * uuid, and a comment with nothing that concerns the person all fail with
 * the one {@link InboxItemNotFound}, so nobody learns of comments they
 * may not see. Writes only the person's own row, in one statement, which
 * re-checks that their member row is still active and that they have
 * `comment` or `edit` on the doc now ({@link commentableDocsOf}), so
 * access lost since `access` was read refuses too.
 */
export const markDocCommentInboxItemRead = (
  access: DocAccess,
  commentId: string,
): Effect.Effect<{ readonly commentId: string }, InboxItemNotFound | DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!canCommentWithDocRole(access.docRole) || !uuidShape.test(commentId)) {
      return yield* new InboxItemNotFound();
    }
    const events = docCommentEventsOf(access.userId, sql`target`, sql`target_doc.owner_id`, false);
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .execute<{ readonly comment_id: string }>(
        sql`insert into ${docCommentInboxReads} (workspace_id, doc_id, comment_id, user_id, read_at)
          select target.workspace_id, target.doc_id, target.id, ${access.userId}, newest.at
          from ${docComments} as target
          join ${commentableDocsOf(access)} as target_doc on target_doc.id = target.doc_id
          cross join lateral (select max(event.at) as at from ${events} as event) as newest
          where target.id = ${commentId}::uuid
            and target.doc_id = ${access.docId}::uuid
            and target.workspace_id = ${access.workspaceId}::uuid
            and newest.at is not null
            and exists (
              select 1 from ${workspaceMembers}
              where ${workspaceMembers.workspaceId} = ${access.workspaceId}::uuid
                and ${workspaceMembers.userId} = ${access.userId}
                and ${activeMember}
            )
          on conflict (comment_id, user_id) do update
            set read_at = greatest(${docCommentInboxReads.readAt}, excluded.read_at)
          returning comment_id`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* new InboxItemNotFound();
    }
    return { commentId: row.comment_id };
  }).pipe(Effect.withSpan("markDocCommentInboxItemRead"));
