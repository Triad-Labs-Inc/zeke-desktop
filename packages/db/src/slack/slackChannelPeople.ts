import { canSeeSlackPeople } from "@zeke/shared/workspacePermissions";
import { inArray, sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type { ChannelAccess, ChannelScope } from "../channels.ts";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import {
  isNamedSlackChannel,
  isSlackRosterMember,
  messages,
  slackChannels,
  slackLinks,
  slackPeople,
  slackWorkspaces,
  workspaceMembers,
} from "../schema.ts";
import { matchedMemberOn } from "./slackPeopleRows.ts";

/**
 * How many recent non-deleted messages of a Slack-linked channel are scanned
 * to find Slack-only participants (authors and previously mentioned Slack
 * people). Shared between {@link listChannelSlackPeople} and mention
 * resolution in `mentions.ts` so the picker and server validator agree.
 */
export const channelSlackMessageWindow = 2000;

/** Cap on Slack-only channel participants returned by {@link listChannelSlackPeople}. */
const channelSlackPeopleLimit = 200;

/** Cap on unmatched internal Slack workspace teammates returned by {@link listChannelSlackPeople}. */
const workspaceSlackPeopleLimit = 500;

/**
 * An unmatched Slack person offered for `@` mentions in a Slack-linked named
 * channel (`listChannelSlackPeople`).
 */
export interface ChannelSlackPersonDetails {
  /** Their `slack_people.id` in Zeke (never a raw Slack user id). */
  readonly id: string;
  readonly name: string;
  /** External Slack Connect person (`slack_people.is_external`). */
  readonly external: boolean;
  /** Company name for external Slack Connect people, `null` for internal. */
  readonly company: string | null;
  /** `true` if they posted or were mentioned in this channel's recent history. */
  readonly inChannel: boolean;
  readonly hasPicture: boolean;
}

/**
 * The shared CTE scanning the newest {@link channelSlackMessageWindow}
 * non-deleted messages of a channel once to collect Slack-only participant ids
 * (direct Slack authors plus Slack people mentioned in `mentions.slackPeople`).
 */
const recentChannelParticipantsCtes = (
  workspaceId: string,
  channelId: string,
  gate?: SQL,
) => sql`recent_messages as materialized (
    select ${messages.slackAuthorId} as slack_author_id, ${messages.mentions} as mentions
    from ${messages}
    where ${messages.workspaceId} = ${workspaceId}::uuid
      and ${messages.channelId} = ${channelId}::uuid
      and ${messages.deletedAt} is null
      ${gate ?? sql``}
    order by ${messages.sequence} desc
    limit ${channelSlackMessageWindow}
  ),
  channel_participants as (
    select person_id, bool_or(authored) as authored
    from (
      select slack_author_id as person_id, true as authored
      from recent_messages
      where slack_author_id is not null
      union all
      select mentioned.person_id::uuid as person_id, false as authored
      from recent_messages
      cross join lateral jsonb_array_elements_text(
        case
          when jsonb_typeof(recent_messages.mentions -> 'slackPeople') = 'array'
          then recent_messages.mentions -> 'slackPeople'
          else '[]'::jsonb
        end
      ) as mentioned(person_id)
    ) as seen
    group by person_id
  )`;

/**
 * The single-statement CTE query {@link listChannelSlackPeople} runs,
 * exported for query-plan tests.
 */
export const listChannelSlackPeopleStatement = (access: ChannelAccess) => {
  const canSeeWorkspaceRoster = canSeeSlackPeople(access.role);
  const visibilityGate =
    access.visibility === "public" ? sql`and not ${slackChannels.isPrivate}` : sql``;
  const pictureExpr = canSeeWorkspaceRoster
    ? sql`${slackPeople.imageUrl} is not null`
    : // Guests may only load pictures for Slack authors/reactors (see
      // `slackPictureStatement` in `slackMessages.ts`), so omit `hasPicture`
      // on mentioned-only rows to avoid 404 negative-cache hits.
      sql`(${slackPeople.imageUrl} is not null and channel_participants.authored)`;

  const baseCtes = sql`with active_link as (
      select ${slackWorkspaces.slackTeamId} as slack_team_id
      from ${slackLinks}
      join ${slackWorkspaces}
        on ${slackWorkspaces.workspaceId} = ${slackLinks.workspaceId}
          and ${slackWorkspaces.status} = 'connected'
      join ${slackChannels}
        on ${slackChannels.workspaceId} = ${slackLinks.workspaceId}
          and ${slackChannels.slackChannelId} = ${slackLinks.slackChannelId}
          and ${isNamedSlackChannel}
          and not ${slackChannels.gone}
          and not ${slackChannels.isDeleted}
          and not ${slackChannels.isArchived}
      where ${slackLinks.workspaceId} = ${access.workspaceId}::uuid
        and ${slackLinks.channelId} = ${access.channelId}::uuid
        and ${slackLinks.status} = 'active'
        ${visibilityGate}
      limit 1
    ),
    ${recentChannelParticipantsCtes(
      access.workspaceId,
      access.channelId,
      sql`and exists (select 1 from active_link)`,
    )},
    channel_people as (
      select
        ${slackPeople.id} as id,
        ${slackPeople.name} as name,
        ${slackPeople.sortKey} as sort_key,
        ${slackPeople.isExternal} as external,
        case when ${slackPeople.isExternal} then ${slackPeople.companyName} else null end as company,
        true as in_channel,
        ${pictureExpr} as has_picture
      from channel_participants
      join ${slackPeople}
        on ${slackPeople.id} = channel_participants.person_id
          and ${slackPeople.workspaceId} = ${access.workspaceId}::uuid
      left join ${workspaceMembers}
        on ${matchedMemberOn}
      where ${slackPeople.kind} = 'person'
        and not ${slackPeople.deleted}
        and ${slackPeople.forgottenAt} is null
        and ${slackPeople.slackUserId} is not null
        and ${workspaceMembers.userId} is null
      order by ${slackPeople.sortKey} asc, ${slackPeople.id} asc
      limit ${channelSlackPeopleLimit}
    )`;

  if (!canSeeWorkspaceRoster) {
    return sql`${baseCtes}
      select id, name, external, company, in_channel, has_picture
      from channel_people
      order by sort_key asc, id asc`;
  }

  return sql`${baseCtes},
    workspace_people as (
      select
        ${slackPeople.id} as id,
        ${slackPeople.name} as name,
        ${slackPeople.sortKey} as sort_key,
        false as external,
        null::text as company,
        false as in_channel,
        (${slackPeople.imageUrl} is not null) as has_picture
      from ${slackPeople}
      left join ${workspaceMembers}
        on ${matchedMemberOn}
      where ${slackPeople.workspaceId} = ${access.workspaceId}::uuid
        and exists (select 1 from active_link)
        and ${isSlackRosterMember}
        and ${slackPeople.forgottenAt} is null
        and ${slackPeople.slackUserId} is not null
        and (${slackPeople.slackTeamId} is null or ${slackPeople.slackTeamId} = (select slack_team_id from active_link))
        and ${workspaceMembers.userId} is null
      order by ${slackPeople.sortKey} asc, ${slackPeople.id} asc
      limit ${workspaceSlackPeopleLimit}
    )
    select id, name, external, company, in_channel, has_picture
    from (
      select id, name, sort_key, external, company, in_channel, has_picture from channel_people
      union all
      select id, name, sort_key, external, company, in_channel, has_picture
      from workspace_people
      where not exists (select 1 from channel_people where channel_people.id = workspace_people.id)
    ) as combined
    order by in_channel desc, sort_key asc, id asc`;
};

/**
 * Unmatched active Slack people that may be `@`-mentioned in a Slack-linked
 * named channel, for the member's `access`:
 *
 * - Empty for conversations (Slack-bridged DMs carry their `slackPeople` on
 *   the conversation itself) and for channels without an active Slack link.
 * - For a linked named channel:
 *   1. Unmatched active Slack people (internal or external Slack Connect) who
 *      posted or were mentioned in the newest {@link channelSlackMessageWindow}
 *      non-deleted messages (`inChannel: true`).
 *   2. For non-guests (`canSeeSlackPeople`), unmatched active internal roster
 *      teammates of the connected Slack workspace (`inChannel: false`), using
 *      `slack_people_roster_idx`. Guests never see workspace-wide Slack people
 *      outside the channel.
 */
export const listChannelSlackPeople = (
  access: ChannelAccess,
): Effect.Effect<ReadonlyArray<ChannelSlackPersonDetails>, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (access.kind !== "channel") {
      return [];
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .execute<{
        readonly id: string;
        readonly name: string;
        readonly external: boolean;
        readonly company: string | null;
        readonly in_channel: boolean;
        readonly has_picture: boolean;
      }>(listChannelSlackPeopleStatement(access), "objects")
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      external: row.external,
      company: row.company,
      inChannel: row.in_channel,
      hasPicture: row.has_picture,
    }));
  }).pipe(Effect.withSpan("listChannelSlackPeople"));

/**
 * The statement {@link findMentionableChannelSlackPeople} runs inside a send
 * or edit transaction, exported for query-plan tests. Intentionally allows a
 * `slack_people.id` that was matched to a Zeke member moments before sending
 * so an in-flight composer pick still pings `<@U...>` in Slack rather than
 * degrading into raw `<@uuid>` text.
 */
export const mentionableChannelSlackPeopleStatement = (
  scope: ChannelScope,
  ids: ReadonlyArray<string>,
  mode: { readonly kind: "workspace"; readonly slackTeamId: string } | { readonly kind: "channel" },
) => {
  const allowedByScope =
    mode.kind === "workspace"
      ? sql`((${isSlackRosterMember} and (${slackPeople.slackTeamId} is null or ${slackPeople.slackTeamId} = ${mode.slackTeamId}))
          or exists (select 1 from channel_participants where channel_participants.person_id = ${slackPeople.id}))`
      : sql`exists (select 1 from channel_participants where channel_participants.person_id = ${slackPeople.id})`;

  return sql`with ${recentChannelParticipantsCtes(scope.workspaceId, scope.channelId)}
    select ${slackPeople.id} as id
    from ${slackPeople}
    where ${slackPeople.workspaceId} = ${scope.workspaceId}::uuid
      and ${inArray(slackPeople.id, ids)}
      and ${slackPeople.forgottenAt} is null
      and ${slackPeople.kind} = 'person'
      and not ${slackPeople.deleted}
      and ${slackPeople.slackUserId} is not null
      and ${allowedByScope}`;
};

/**
 * Resolves which candidate `slack_people.id`s in `ids` a Zeke writer may newly
 * mention in a Slack-linked named channel (`mentions.ts`):
 *
 * - Non-guests (`workspace`): active internal roster teammates of the connected
 *   Slack team OR active Slack people who posted/were mentioned in the channel's
 *   recent window (never external contacts from other private channels or DMs).
 * - Guests (`channel`): only active Slack people in this channel's recent window.
 */
export const findMentionableChannelSlackPeople = (
  tx: Transaction,
  scope: ChannelScope,
  ids: ReadonlyArray<string>,
  mode: { readonly kind: "workspace"; readonly slackTeamId: string } | { readonly kind: "channel" },
): Effect.Effect<ReadonlyArray<string>, DatabaseError> =>
  ids.length === 0
    ? Effect.succeed([])
    : tx
        .execute<{ readonly id: string }>(
          mentionableChannelSlackPeopleStatement(scope, ids, mode),
          "objects",
        )
        .pipe(
          Effect.mapError(toDatabaseError),
          Effect.map((rows) => rows.map((row) => row.id)),
        );
