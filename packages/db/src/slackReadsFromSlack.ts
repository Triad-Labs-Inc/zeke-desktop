import { slackReadsPerRun } from "@zeke/shared/slackReadMarks";
import { and, eq, exists, type SQL, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import type { ChannelAccess } from "./channels.ts";
import { latestSequenceOf } from "./latestSequence.ts";
import {
  channelMembers,
  isMainListRow,
  isNotDeleted,
  isUnreadCandidateRow,
  messages,
  workspaceMembers,
} from "./schema.ts";
import type { EncryptedSlackToken } from "./slackConnections.ts";
import { isSlackTs } from "./slackMessages.ts";
import { slackReadMarkWindow } from "./slackReadMarks.ts";
import { activeMember, type WorkspaceMember } from "./workspaces.ts";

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
 *   account of that Slack workspace holds a token, and where something is
 *   unread for them now (the rule of `unreadCountOf`, through
 *   `messages_unread_idx`). At most `slackReadsPerRun`, the channel with
 *   the newest unread message first.
 * - Where to ({@link markChannelReadFromSlack}): the position moves only
 *   forward, never past the channel's latest sequence, and only to a
 *   message the map holds for that link: the newest one whose Slack `ts`
 *   is at or before `last_read`, and before every mapped one past it. A
 *   message Slack has at an earlier `ts` that Zeke numbered later (it
 *   arrived late) stays unread, as do the messages after it; a `last_read`
 *   between two messages, or on a message Zeke never copied, stops at the
 *   newest mapped one at or before it; messages with no Slack copy (a
 *   history line, a post that did not reach Slack) between are passed
 *   over. At most `slackReadMarkWindow` rows past the position are looked
 *   at, so a long way behind moves part of the way each time.
 * - No loop with read marks: this path queues no read mark, and a later
 *   read mark reads Slack's cursor first and never moves it back.
 *
 * Nothing here logs, or puts in an error, a name, a `ts` or an id.
 */

/** One channel to ask Slack about for the person. */
export interface SlackReadCandidate {
  readonly channelId: string;
  readonly slackChannelId: string;
  /** The person's own Slack user of the connected Slack workspace. */
  readonly slackUserId: string;
  readonly token: EncryptedSlackToken;
}

/**
 * The channels of `member` to ask Slack about (the top of this file says
 * which), at most {@link slackReadsPerRun}, in one statement: the person's
 * channels through `channel_members_workspace_id_user_id_idx`, each link
 * through `slack_links_active_channel_idx`, the account by its primary key,
 * and the unread test through `messages_unread_idx`.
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
        readonly slack_user_id: string;
        readonly token_ciphertext: Uint8Array;
        readonly token_iv: Uint8Array;
        readonly token_key_version: number;
      }>(
        sql`select ${channelMembers.channelId} as channel_id, link.slack_channel_id,
            account.slack_user_id, account.token_ciphertext, account.token_iv,
            account.token_key_version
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
          join channels as channel
            on channel.id = link.channel_id and channel.workspace_id = link.workspace_id
          join lateral (
            select ${messages.createdAt} as created_at from ${messages}
            where ${messages.workspaceId} = ${channelMembers.workspaceId}
              and ${messages.channelId} = ${channelMembers.channelId}
              and ${isUnreadCandidateRow}
              and ${messages.sequence} > ${channelMembers.lastReadSequence}
              and ${messages.kind} = 'text'
              and ${isNotDeleted}
              and ${messages.authorUserId} is distinct from ${channelMembers.userId}
            order by ${messages.sequence} desc
            limit 1
          ) as newest_unread on true
          where ${channelMembers.workspaceId} = ${member.workspaceId}::uuid
            and ${channelMembers.userId} = ${member.userId}
            and not (slack_channel.is_private and channel.visibility = 'public')
          order by newest_unread.created_at desc, ${channelMembers.channelId}
          limit ${sql.raw(String(slackReadsPerRun))}`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => ({
      channelId: row.channel_id,
      slackChannelId: row.slack_channel_id,
      slackUserId: row.slack_user_id,
      token: {
        ciphertext: row.token_ciphertext,
        iv: row.token_iv,
        keyVersion: row.token_key_version,
      },
    }));
  }).pipe(Effect.withSpan("listSlackReadCandidates"));

/** A Slack `ts` in SQL, as a number, or null for one that does not read. */
const slackTsNumber = (column: SQL) =>
  sql`case when ${column} ~ '^[0-9]{1,12}[.][0-9]{1,9}$' then (${column})::numeric end`;

/**
 * Moves the person's read position in the channel `access` names forward
 * to match Slack's `last_read` (`lastReadTs`) in the linked Slack channel
 * `slackChannelId`, in one statement (the top of this file says where to),
 * and answers the position stored and whether it moved; `undefined` when
 * the person is not in the channel, no longer an active member, or
 * `lastReadTs` does not read. It locks only the person's own
 * `channel_members` row, as `markChannelRead` does, and like it never
 * moves the position back or past the channel's latest sequence.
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
    const window = sql.raw(String(slackReadMarkWindow));
    const isStillMember = exists(
      drizzle
        .select({ userId: workspaceMembers.userId })
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, access.workspaceId),
            eq(workspaceMembers.userId, access.userId),
            activeMember,
          ),
        ),
    );
    const [row] = yield* drizzle
      .execute<{ readonly last_read_sequence: string; readonly moved: boolean }>(
        sql`with person as (
            select ${channelMembers.lastReadSequence} as position from ${channelMembers}
            where ${channelMembers.workspaceId} = ${access.workspaceId}::uuid
              and ${channelMembers.channelId} = ${access.channelId}::uuid
              and ${channelMembers.userId} = ${access.userId}
          ),
          past as (
            select ${messages.id} as id, ${messages.sequence} as sequence
            from ${messages}, person
            where ${messages.channelId} = ${access.channelId}::uuid
              and ${isMainListRow}
              and ${messages.sequence} > person.position
              and ${isNotDeleted}
            order by ${messages.sequence} asc
            limit ${window}
          ),
          mapped as (
            select past.sequence, ${slackTsNumber(sql`map_row.slack_ts`)} as ts
            from past
            join slack_messages as map_row on map_row.message_id = past.id
            where map_row.channel_id = ${access.channelId}::uuid
              and map_row.slack_channel_id = ${input.slackChannelId}
          ),
          first_unread as (
            select min(sequence) as sequence from mapped
            where ts is null or ts > ${input.lastReadTs}::numeric
          ),
          target as (
            select max(mapped.sequence) as sequence from mapped, first_unread
            where mapped.ts <= ${input.lastReadTs}::numeric
              and (first_unread.sequence is null or mapped.sequence < first_unread.sequence)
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
              and ${isStillMember}
            returning ${channelMembers.lastReadSequence} as last_read_sequence
          )
          select moved.last_read_sequence, true as moved from moved
          union all
          select person.position as last_read_sequence, false as moved from person
          where not exists (select 1 from moved) and ${isStillMember}`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return undefined;
    }
    return { lastReadSequence: Number(row.last_read_sequence), moved: row.moved };
  }).pipe(Effect.withSpan("markChannelReadFromSlack"));
