import { slackDmReadScopes } from "@zeke/shared/slackDms";
import { slackReadsPerRun } from "@zeke/shared/slackReadMarks";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "../Database.ts";
import type { ChannelAccess } from "../channels.ts";
import { latestSequenceOf } from "../latestSequence.ts";
import { isStillActiveMember, isUnreadMessageFor } from "../readPositions.ts";
import {
  channelMembers,
  isNotDeleted,
  isUnreadCandidateRow,
  messages,
  workspaceMembers,
} from "../schema.ts";
import type { EncryptedSlackToken } from "./slackConnections.ts";
import { isSlackTs } from "./slackMessages.ts";
import { slackReadMarkWindow } from "./slackReadMarks.ts";
import { activeMember, type WorkspaceMember } from "../workspaces.ts";

/**
 * Reads from Slack, Slack to Zeke: Slack never tells an app that someone
 * read a channel (`channel_marked` and `group_marked` are RTM events
 * only), so the desktop app asks the server now and then
 * (`POST …/slack/account/reads`), and the server reads the person's own
 * cursor in each channel (`conversations.info`'s `last_read`, with their
 * own token) and moves their Zeke read position forward to match
 * (`slackReadMarks.ts` in `apps/server` runs it). The read marks of the
 * other direction are `slackReadMarks.ts` here.
 *
 * - Which channels ({@link listSlackReadCandidates}): only the person's
 *   own, with their `WorkspaceMember`: channels they are in, synced with
 *   Slack now (the rule of `readSlackReadMarkFacts`: an active link of a
 *   connected workspace, its Slack channel not closed, not a private Slack
 *   channel linked to a public Zeke channel), where their own connected
 *   account of that Slack workspace holds a token and is in the Slack
 *   channel as Zeke last read it (`slack_channel_members`: a busy channel
 *   they are not in on Slack never takes a slot), and where something is
 *   unread for them now (`isUnreadMessageFor`, the rule of the unread
 *   count) past their `slack_reads_floor_sequence` (below). At most
 *   `slackReadsPerRun`, the channel with the newest unread message first.
 * - Where to ({@link markChannelReadFromSlack}): the position moves only
 *   forward, never past the channel's latest sequence, to the newest
 *   top-level message the map holds for that link whose Slack `ts` is at
 *   or before `last_read`, and only past messages the person could have
 *   read in Slack. It walks the rows that can be unread past the
 *   position (`messages_unread_idx`, so a band of copied history, never
 *   unread, is not walked), at most `slackReadMarkWindow` of them, so a
 *   long way behind moves part of the way each time; rows past the window
 *   come after the target and cannot stop it. Stoppers, after which
 *   nothing moves:
 *   - a mapped message whose `ts` is after `last_read`: one Slack has at
 *     an earlier `ts` but Zeke numbered later (it arrived late) stays
 *     unread, with the messages after it;
 *   - someone else's Zeke message on its way to Slack, or that failed to
 *     reach it (no map row, no Slack author, a post job of the active
 *     link not `done` or `skipped`, through `slack_outbound_message_idx`):
 *     the person cannot have read it there. Their own is passed over,
 *     whatever its job: they wrote it, and it is never unread for them.
 *   Passed over: messages with no Slack copy and no post job (a history
 *   line, a message from before the link), a files share Slack answered
 *   with no message (its job `done`, no map row), and rows mapped to an
 *   earlier link's Slack channel. A `last_read` between two messages, or
 *   on a message Zeke never copied, stops at the newest mapped one at or
 *   before it. A reply also sent to the channel stops like any message
 *   but is never the target, as for read marks: Slack's cursor follows
 *   the channel's top-level messages.
 * - Never over a "Mark unread" in Zeke (`markChannelUnread`): it is not
 *   marked in Slack, whose cursor may still be past it, so the mark raises
 *   the person's `slack_reads_floor_sequence` to the channel's latest
 *   sequence, and the position moves only to a target past that floor:
 *   once they read, in Slack, a message newer than the mark. The walk
 *   starts past the floor, however far back the mark went: every message
 *   up to it was on their screen in Zeke when they marked it, so only
 *   the messages past it have to be ones they could have read in Slack.
 * - No loop with read marks: this path queues no read mark, and a later
 *   read mark reads Slack's cursor first and never moves it back.
 *
 * Nothing here logs, or puts in an error, a name, a `ts` or an id.
 */

/** One channel to ask Slack about for the person. */
export interface SlackReadCandidate {
  readonly channelId: string;
  readonly slackChannelId: string;
  readonly token: EncryptedSlackToken;
}

/**
 * The statement of {@link listSlackReadCandidates}: the person's own rows
 * of each table through indexes, and the unread test through
 * `messages_unread_idx` (a plan test holds that one).
 */
export const slackReadCandidatesStatement = (member: {
  readonly workspaceId: string;
  readonly userId: string;
}) =>
  sql`select ${channelMembers.channelId} as channel_id, link.slack_channel_id,
      account.token_ciphertext, account.token_iv, account.token_key_version
    from ${channelMembers}
    join ${workspaceMembers}
      on ${workspaceMembers.workspaceId} = ${channelMembers.workspaceId}
        and ${workspaceMembers.userId} = ${channelMembers.userId}
        and ${activeMember}
    join slack_workspaces as connected
      on connected.workspace_id = ${channelMembers.workspaceId}
        and connected.status = 'connected'
    join slack_accounts as account
      on account.workspace_id = ${channelMembers.workspaceId}
        and account.user_id = ${channelMembers.userId}
        and account.status = 'connected'
        and account.slack_team_id = connected.slack_team_id
        and account.token_ciphertext is not null
    join slack_links as link
      on link.channel_id = ${channelMembers.channelId}
        and link.workspace_id = ${channelMembers.workspaceId}
        and link.status = 'active'
    join slack_channels as slack_channel
      on slack_channel.workspace_id = link.workspace_id
        and slack_channel.slack_channel_id = link.slack_channel_id
        and not slack_channel.gone and not slack_channel.is_deleted
        and not slack_channel.is_archived
    left join slack_channel_members as slack_member
      on slack_member.workspace_id = link.workspace_id
        and slack_member.slack_channel_id = link.slack_channel_id
        and slack_member.slack_user_id = account.slack_user_id
    left join slack_dm_syncs as dm_sync
      on dm_sync.workspace_id = link.workspace_id
        and dm_sync.user_id = ${member.userId}
        and dm_sync.state = 'active'
    left join slack_dm_sync_links as dm_sync_link
      on dm_sync_link.workspace_id = link.workspace_id
        and dm_sync_link.user_id = ${member.userId}
        and dm_sync_link.link_id = link.id
        and dm_sync_link.state = 'active'
    join channels as channel
      on channel.id = link.channel_id and channel.workspace_id = link.workspace_id
    join lateral (
      select ${messages.createdAt} as created_at from ${messages}
      where ${isUnreadMessageFor(channelMembers)}
        and ${messages.sequence} > ${channelMembers.slackReadsFloorSequence}
      order by ${messages.sequence} desc
      limit 1
    ) as newest_unread on true
    where ${channelMembers.workspaceId} = ${member.workspaceId}::uuid
      and ${channelMembers.userId} = ${member.userId}
      and not (slack_channel.is_private and channel.visibility = 'public')
      and (
        (slack_channel.kind = 'channel' and slack_member.slack_user_id is not null)
        or (
          slack_channel.kind <> 'channel'
          and connected.allow_dm_sync
          and dm_sync.user_id is not null
          and dm_sync_link.link_id is not null
          and string_to_array(replace(account.scopes, ' ', ''), ',') @> array[${sql.join(
            slackDmReadScopes.map((scope) => sql`${scope}`),
            sql`, `,
          )}]::text[]
        )
      )
    order by newest_unread.created_at desc, ${channelMembers.channelId}
    limit ${sql.raw(String(slackReadsPerRun))}`;

/**
 * The channels of `member` to ask Slack about (the top of this file says
 * which), at most {@link slackReadsPerRun}, in one statement
 * ({@link slackReadCandidatesStatement}).
 */
export const listSlackReadCandidates = (
  member: WorkspaceMember,
): Effect.Effect<ReadonlyArray<SlackReadCandidate>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .execute<{
        readonly channel_id: string;
        readonly slack_channel_id: string;
        readonly token_ciphertext: Uint8Array;
        readonly token_iv: Uint8Array;
        readonly token_key_version: number;
      }>(slackReadCandidatesStatement(member), "objects")
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => ({
      channelId: row.channel_id,
      slackChannelId: row.slack_channel_id,
      token: {
        ciphertext: row.token_ciphertext,
        iv: row.token_iv,
        keyVersion: row.token_key_version,
      },
    }));
  }).pipe(Effect.withSpan("listSlackReadCandidates"));

/**
 * The statement of {@link markChannelReadFromSlack} (the top of this file
 * says where to): the rows past the position through
 * `messages_unread_idx`, their map rows through the map's index on the
 * message, and their post jobs through `slack_outbound_message_idx` (a
 * plan test holds it). `lastReadTs` must read as a Slack `ts`
 * (`isSlackTs`); the map's `ts`es are Slack's own.
 */
export const markReadFromSlackStatement = (
  access: Pick<ChannelAccess, "workspaceId" | "channelId" | "userId">,
  input: { readonly slackChannelId: string; readonly lastReadTs: string },
) =>
  sql`with person as (
      select ${channelMembers.lastReadSequence} as position,
        ${channelMembers.slackReadsFloorSequence} as floor
      from ${channelMembers}
      where ${channelMembers.workspaceId} = ${access.workspaceId}::uuid
        and ${channelMembers.channelId} = ${access.channelId}::uuid
        and ${channelMembers.userId} = ${access.userId}
    ),
    past as (
      select ${messages.id} as id, ${messages.sequence} as sequence,
        ${messages.parentMessageId} is null as top_level,
        ${messages.slackAuthorId} is null and ${messages.kind} = 'text'
          and ${messages.authorUserId} is distinct from ${access.userId} as from_zeke
      from ${messages}
      where ${messages.channelId} = ${access.channelId}::uuid
        and ${isUnreadCandidateRow}
        -- Past the floor too: no target is at or below it, so a window
        -- of such rows (a Mark unread far back) would never move. A
        -- scalar subquery, so the bound is the index scan's own.
        and ${messages.sequence} > (select greatest(person.position, person.floor) from person)
        and ${isNotDeleted}
      order by ${messages.sequence} asc
      limit ${sql.raw(String(slackReadMarkWindow))}
    ),
    facts as (
      select past.sequence, past.top_level, map_row.slack_ts::numeric as ts,
        map_row.message_id is null and past.from_zeke and open_post.found is not null
          as on_its_way
      from past
      left join slack_messages as map_row
        on map_row.message_id = past.id
          and map_row.channel_id = ${access.channelId}::uuid
          and map_row.slack_channel_id = ${input.slackChannelId}
      -- A lateral with a limit, not an exists, so Postgres never hashes
      -- every job of the table for it.
      left join lateral (
        select true as found from slack_outbound as job
        join slack_links as link
          on link.id = job.link_id and link.status = 'active'
            and link.slack_channel_id = ${input.slackChannelId}
        where job.message_id = past.id and job.kind = 'post'
          and job.state not in ('done', 'skipped')
        limit 1
      ) as open_post on true
    ),
    first_unread as (
      select min(sequence) as sequence from facts
      where on_its_way or ts > ${input.lastReadTs}::numeric
    ),
    target as (
      select max(facts.sequence) as sequence from facts, first_unread
      where facts.top_level and facts.ts <= ${input.lastReadTs}::numeric
        and (first_unread.sequence is null or facts.sequence < first_unread.sequence)
    ),
    moved as (
      update ${channelMembers}
      set last_read_sequence = greatest(${channelMembers.lastReadSequence},
        least(target.sequence, ${latestSequenceOf(access.workspaceId, access.channelId)}))
      from target
      where ${channelMembers.workspaceId} = ${access.workspaceId}::uuid
        and ${channelMembers.channelId} = ${access.channelId}::uuid
        and ${channelMembers.userId} = ${access.userId}
        and target.sequence is not null
        and target.sequence > ${channelMembers.lastReadSequence}
        and target.sequence > ${channelMembers.slackReadsFloorSequence}
        and ${isStillActiveMember(access)}
      returning ${channelMembers.lastReadSequence} as last_read_sequence
    )
    select moved.last_read_sequence, true as moved from moved
    union all
    select person.position as last_read_sequence, false as moved from person
    where not exists (select 1 from moved) and ${isStillActiveMember(access)}`;

/**
 * Moves the person's read position in the channel `access` names forward
 * to match Slack's `last_read` (`lastReadTs`) in the linked Slack channel
 * `slackChannelId`, in one statement ({@link markReadFromSlackStatement}),
 * and answers the position stored and whether it moved; `undefined` when
 * the person is not in the channel, no longer an active member, or
 * `lastReadTs` does not read. It locks only the person's own
 * `channel_members` row, as `markChannelRead` does, and like it never
 * moves the position back or past the channel's latest sequence, nor to a
 * message at or before the person's `slack_reads_floor_sequence`.
 */
export const markChannelReadFromSlack = (
  access: ChannelAccess,
  input: { readonly slackChannelId: string; readonly lastReadTs: string },
): Effect.Effect<
  { readonly lastReadSequence: number; readonly moved: boolean } | undefined,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!access.isInChannel || !isSlackTs(input.lastReadTs)) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .execute<{ readonly last_read_sequence: string; readonly moved: boolean }>(
        markReadFromSlackStatement(access, input),
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return undefined;
    }
    return { lastReadSequence: Number(row.last_read_sequence), moved: row.moved };
  }).pipe(Effect.withSpan("markChannelReadFromSlack"));
