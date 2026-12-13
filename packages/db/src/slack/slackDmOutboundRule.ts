import { slackDmReadScopes } from "@zeke/shared/slackDms";
import { type SQL, sql } from "drizzle-orm";

const dmReadScopesArray = sql`array[${sql.join(
  slackDmReadScopes.map((scope) => sql`${scope}`),
  sql`, `,
)}]::text[]`;

/**
 * Whether an active synced Slack DM (`linkId` on `channelId` in `workspaceId`
 * for `slackTeamId`) mirrors Zeke messages out to Slack:
 *
 * - Always `true` when the conversation includes any Slack-only / external
 *   participant (`conversation_slack_people`), because Slack is the only
 *   place they can read replies.
 * - Always `true` when every Zeke participant who already sees the DM in Zeke
 *   (`not pending_slack_dm`, in `channel_members`, and active in
 *   `workspace_members`) also has an active `slack_dm_syncs` row, an active
 *   `slack_dm_sync_links` row on `linkId`, and a connected `slack_accounts`
 *   row on `slackTeamId` holding `slackDmReadScopes`.
 * - Otherwise `false` (an all-Zeke DM where at least one active participant in
 *   the Zeke DM does not actively sync this DM with Slack), so Slack never
 *   receives a one-sided half-conversation while inbound Slack messages still
 *   arrive in Zeke.
 */
export const dmOutboundAllowedSql = (input: {
  readonly workspaceId: SQL;
  readonly channelId: SQL;
  readonly linkId: SQL;
  readonly slackTeamId: SQL;
}): SQL<boolean> => sql<boolean>`(
  exists (
    select 1
    from conversation_slack_people as csp
    where csp.workspace_id = ${input.workspaceId}
      and csp.channel_id = ${input.channelId}
  )
  or not exists (
    select 1
    from conversation_people as cp
    join channel_members as cm
      on cm.workspace_id = cp.workspace_id
        and cm.channel_id = cp.channel_id
        and cm.user_id = cp.user_id
    join workspace_members as wm
      on wm.workspace_id = cp.workspace_id
        and wm.user_id = cp.user_id
        and (wm.access_ends_at is null or wm.access_ends_at > now())
    left join slack_dm_syncs as p_sync
      on p_sync.workspace_id = cp.workspace_id
        and p_sync.user_id = cp.user_id
        and p_sync.state = 'active'
    left join slack_dm_sync_links as p_link
      on p_link.workspace_id = cp.workspace_id
        and p_link.user_id = cp.user_id
        and p_link.link_id = ${input.linkId}
        and p_link.state = 'active'
    left join slack_accounts as p_account
      on p_account.workspace_id = cp.workspace_id
        and p_account.user_id = cp.user_id
        and p_account.status = 'connected'
        and p_account.slack_team_id = ${input.slackTeamId}
        and p_account.token_ciphertext is not null
    where cp.workspace_id = ${input.workspaceId}
      and cp.channel_id = ${input.channelId}
      and not cp.pending_slack_dm
      and (
        p_sync.user_id is null
        or p_link.user_id is null
        or p_account.user_id is null
        or not (
          string_to_array(replace(p_account.scopes, ' ', ''), ',') @> ${dmReadScopesArray}
        )
      )
  )
)`;
