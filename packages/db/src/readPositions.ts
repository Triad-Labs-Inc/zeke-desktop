import { slackDmWriteScopes } from "@zeke/shared/slackDms";
import { slackReadMarkScopes } from "@zeke/shared/slackReadMarks";
import { unreadCountCap } from "@zeke/shared/unreadCounts";
import { and, type AnyColumn, eq, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import type { ChannelAccess } from "./channels.ts";
import { latestSequenceOf } from "./latestSequence.ts";
import {
  channelMembers,
  isUnreadCandidateRow,
  isNotDeleted,
  messages,
  workspaceMembers,
} from "./schema.ts";
import { activeMember, WorkspaceRoleNotAllowed } from "./workspaces.ts";

/**
 * Read positions: how far each person has read each channel they are in,
 * `channel_members.last_read_sequence`. A channel is unread for someone when
 * it has a written message past their position that someone else wrote.
 *
 * Unread is worked out when it is listed (`listChannelSequences` in
 * `messages.ts`), never kept up to date on a send: sending a message adds
 * no statement, no write and no round trip for anyone's read position.
 * Marking read ({@link markChannelRead}) moves a position
 * forward only, and never past the channel's latest sequence.
 *
 * Where a new row starts (see `channel_members` in `schema.ts`):
 *
 * - joining, being added to, or being put in "general": the channel's
 *   latest sequence at that moment (`latestSequenceOf`), read
 *   in the insert's own statement, so history from before is not new;
 * - creating a channel or a workspace: 0, which is the new channel's latest
 *   sequence;
 * - a conversation: 0, as everything in it is addressed to its people;
 *   when adding people copies a history, the last copied sequence.
 *
 * The count's `limit` bounds the rows that match, not the rows it walks
 * past: the person's own messages and history lines past their position
 * are read and skipped. A position that never moves would make that walk
 * the channel's whole history (the notes space, where nothing anyone else
 * writes ever counts). The desktop app keeps it short: it marks the
 * channel on screen read once its position trails what it has counted by
 * `markTrailingAfter` (`unreadLists.ts`), even with nothing unread. The
 * send path stays free of read positions.
 */

/**
 * How many messages of the channel are unread for the person whose
 * `channel_members` row the outer query reads, at most `unreadCountCap`:
 * the main-list rows (so a plain reply in a thread does not count) that
 * the Slack history copy did not write (history is never unread), read
 * through `messages_unread_idx` ({@link isUnreadCandidateRow}), that are
 * written messages (a
 * history line does not count) and not deleted (no tombstone counts, not
 * even "This message was deleted.") with a sequence past their read
 * position, written by someone else. Tombstones are walked past, like the
 * person's own messages. A message whose author's account is gone (a null
 * author) counts as someone else's. The `limit` keeps the count small
 * however far behind the person is; copied rows are not in the index at
 * all, so someone behind a copied band never walks it.
 */
export const unreadCountOf = (row: UnreadRowOf) =>
  sql<number>`(select count(*) from (
    select 1 from ${messages}
    where ${isUnreadMessageFor(row)}
    limit ${sql.raw(String(unreadCountCap))}
  ) as unread)`.mapWith(Number);

/** The `channel_members` row (or its columns) a test of unread is for. */
export interface UnreadRowOf {
  readonly workspaceId: AnyColumn | SQL;
  readonly channelId: AnyColumn | SQL;
  readonly userId: AnyColumn | SQL;
  readonly lastReadSequence: AnyColumn | SQL;
}

/**
 * The one rule of a message that is unread for the person of `row`, as a
 * condition on `messages` (see {@link unreadCountOf}): repeats
 * {@link isUnreadCandidateRow}, so `messages_unread_idx` serves every
 * query that uses it (the count, and the channels reads from Slack ask
 * about, `slackReadsFromSlack.ts`).
 */
export const isUnreadMessageFor = (row: UnreadRowOf) =>
  sql`${messages.workspaceId} = ${row.workspaceId}
      and ${messages.channelId} = ${row.channelId}
      and ${isUnreadCandidateRow}
      and ${messages.sequence} > ${row.lastReadSequence}
      and ${messages.kind} = 'text'
      and ${isNotDeleted}
      and ${messages.authorUserId} is distinct from ${row.userId}`;

/**
 * Whether the person is still an active member of the workspace (a guest's
 * end date not passed), checked again inside a statement that moves their
 * read position, so someone removed since their access was read moves
 * nothing ({@link markChannelRead}, `markChannelReadFromSlack`).
 */
export const isStillActiveMember = (who: {
  readonly workspaceId: string;
  readonly userId: string;
}) =>
  sql`exists (select 1 from ${workspaceMembers}
    where ${workspaceMembers.workspaceId} = ${who.workspaceId}::uuid
      and ${workspaceMembers.userId} = ${who.userId}
      and ${activeMember})`;

/**
 * Moves the person's read position in the channel `access` names forward to
 * `sequence`, in one statement, and answers the position stored: it never
 * moves back (an older mark from another computer changes nothing) and
 * never past the channel's latest sequence (a mark ahead of the channel is
 * cut down to it), so a later message is never taken for read.
 *
 * Only someone in the channel has a read position: someone who only sees a
 * public channel, or who left it, fails with {@link WorkspaceRoleNotAllowed},
 * the tag every refused channel action uses. The statement re-checks that
 * the person's member row is still active, so someone removed, or a guest
 * whose end date passed, since `access` was read fails the same way. It
 * locks only the person's own `channel_members` row, which no other write
 * locks before a member row (the lock order in `workspaces.ts`).
 *
 * `sequence` must be a whole number of 0 or more, which the server checks
 * first; another value is a defect here.
 *
 * The same statement answers `slackReadMark`: whether the channel may need a
 * read mark in Slack for the person: the position moved (the row as the
 * statement found it, `before`, joined by its primary key), the channel has
 * an active link of a connected workspace, and their own connected account
 * there granted the scopes of read marks (`grantsReadMarks`) and Slack has
 * not refused one. It costs the row's primary key again, one probe of
 * `slack_links_active_channel_idx`, which finds no row for a channel not
 * linked, and the account's primary key. Under a concurrent mark `before`
 * can be the older row, which can only say "moved" once more: an extra queue
 * message the consumer drops, never a lost one. The server then hands the
 * queue a mark, and its consumer checks everything again
 * (`slackReadMarks.ts`); nothing here writes for Slack.
 */
export const markChannelRead = (
  access: ChannelAccess,
  sequence: number,
): Effect.Effect<
  { readonly lastReadSequence: number; readonly slackReadMark: boolean },
  WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!Number.isSafeInteger(sequence) || sequence < 0) {
      return yield* Effect.die(new Error("A read position must be a whole number of 0 or more."));
    }
    if (!access.isInChannel) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .update(channelMembers)
      .set({
        lastReadSequence: sql`greatest(${channelMembers.lastReadSequence}, least(${sequence}::bigint, ${latestSequenceOf(access.workspaceId, access.channelId)}))`,
      })
      .from(before)
      .where(
        and(
          eq(channelMembers.workspaceId, access.workspaceId),
          eq(channelMembers.channelId, access.channelId),
          eq(channelMembers.userId, access.userId),
          eq(before.channelId, channelMembers.channelId),
          eq(before.userId, channelMembers.userId),
          isStillActiveMember(access),
        ),
      )
      .returning({
        lastReadSequence: channelMembers.lastReadSequence,
        slackReadMark:
          sql<boolean>`(${channelMembers.lastReadSequence} > ${before.lastReadSequence} and ${mayMarkInSlack(access)})`.mapWith(
            (value: unknown) => value === true,
          ),
      })
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    return { lastReadSequence: row.lastReadSequence, slackReadMark: row.slackReadMark };
  }).pipe(Effect.withSpan("markChannelRead"));

/** The person's `channel_members` row as the mark found it, before its update. */
const before = alias(channelMembers, "before");

/**
 * Whether the person of `access` may need a read mark in Slack for its
 * channel (see {@link markChannelRead}). The scopes are read as
 * `grantsReadMarks` reads them: Slack's comma-separated list holding both
 * of `slackReadMarkScopes`.
 */
const mayMarkInSlack = (access: ChannelAccess) =>
  sql<boolean>`exists (
    select 1 from slack_links as link
    join slack_workspaces as connected
      on connected.workspace_id = link.workspace_id and connected.status = 'connected'
    join slack_channels as slack_channel
      on slack_channel.workspace_id = link.workspace_id
        and slack_channel.slack_channel_id = link.slack_channel_id
    join slack_accounts as account
      on account.workspace_id = link.workspace_id
        and account.user_id = ${access.userId}
        and account.status = 'connected'
        and account.slack_team_id = connected.slack_team_id
    left join slack_dm_syncs as dm_sync
      on dm_sync.workspace_id = link.workspace_id
        and dm_sync.user_id = ${access.userId}
        and dm_sync.state = 'active'
    where link.channel_id = ${access.channelId}::uuid
      and link.workspace_id = ${access.workspaceId}::uuid
      and link.status = 'active'
      and (
        (
          slack_channel.kind = 'channel'
          and account.read_marks_refused_at is null
          and string_to_array(replace(account.scopes, ' ', ''), ',') @> array[${sql.join(
            slackReadMarkScopes.map((scope) => sql`${scope}`),
            sql`, `,
          )}]::text[]
        )
        or (
          slack_channel.kind <> 'channel'
          and connected.allow_dm_sync
          and dm_sync.user_id is not null
          and account.dm_read_marks_refused_at is null
          and string_to_array(replace(account.scopes, ' ', ''), ',') @> array[${sql.join(
            slackDmWriteScopes.map((scope) => sql`${scope}`),
            sql`, `,
          )}]::text[]
        )
      )
  )`;
