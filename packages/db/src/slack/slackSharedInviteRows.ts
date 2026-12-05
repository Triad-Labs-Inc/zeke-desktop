import {
  type SlackSharedInviteStatus,
  slackSharedInviteStatuses,
} from "@zeke/shared/slackSharedChannels";
import { type AnyColumn, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type DatabaseError, type Transaction, toDatabaseError } from "../Database.ts";
import { slackLinks, slackSharedInvites } from "../schema.ts";

/**
 * Latest Slack Connect external invite sent from Zeke for a linked channel,
 * as read beside `channelListQuery` (`channels.ts`) and `selectChannelRows`
 * (`slackChannels.ts`). Kept in its own leaf module so neither imports
 * `slackSharedChannels.ts` cyclically.
 */
export interface SlackSharedInviteDetails {
  readonly recipientEmail: string;
  readonly status: SlackSharedInviteStatus;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
}

const isInviteStatus = (value: unknown): value is SlackSharedInviteStatus =>
  typeof value === "string" && (slackSharedInviteStatuses as ReadonlyArray<string>).includes(value);

/**
 * Correlated scalar subquery reading the latest `slack_shared_invites` row
 * for `linkId` scoped to `workspaceId` through `slack_shared_invites_link_idx`
 * (`link_id, created_at, id`).
 */
export const latestSharedInviteOf = (linkId: AnyColumn, workspaceId: AnyColumn) =>
  sql<unknown>`(select json_build_object(
      'recipientEmail', invite.recipient_email,
      'status', invite.status,
      'createdAt', to_char(invite.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'resolvedAt', case when invite.resolved_at is null then null else to_char(invite.resolved_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') end
    )
    from ${slackSharedInvites} as invite
    where invite.link_id = ${linkId}
      and invite.workspace_id = ${workspaceId}
    order by invite.created_at desc, invite.id desc
    limit 1)`;

/** Decodes the JSON value answered by {@link latestSharedInviteOf}, or `null`. */
export const sharedInviteOf = (value: unknown): SlackSharedInviteDetails | null => {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const recipientEmail: unknown = Reflect.get(value, "recipientEmail");
  const status: unknown = Reflect.get(value, "status");
  const createdAt: unknown = Reflect.get(value, "createdAt");
  const resolvedAt: unknown = Reflect.get(value, "resolvedAt");
  if (
    typeof recipientEmail !== "string" ||
    !isInviteStatus(status) ||
    typeof createdAt !== "string" ||
    (resolvedAt !== null && typeof resolvedAt !== "string")
  ) {
    return null;
  }
  return { recipientEmail, status, createdAt, resolvedAt };
};

/**
 * Inside an existing transaction holding `lockSlackOf`: marks any `pending`
 * (or `declined`, when `channel_shared` confirms the channel is now shared)
 * external invite on the channel's active link as `accepted`. Answers whether
 * any invite row changed.
 */
export const acceptSharedInvitesForChannelInTx = (
  tx: Transaction,
  workspaceId: string,
  slackChannelId: string,
): Effect.Effect<boolean, DatabaseError> =>
  tx
    .execute<{ readonly id: string }>(
      sql`update ${slackSharedInvites} as invite
        set status = 'accepted',
            resolved_at = coalesce(invite.resolved_at, now()),
            updated_at = now()
        from ${slackLinks} as link
        where invite.link_id = link.id
          and invite.workspace_id = ${workspaceId}
          and link.workspace_id = ${workspaceId}
          and link.slack_channel_id = ${slackChannelId}
          and link.status = 'active'
          and invite.status in ('pending', 'declined')
        returning invite.id`,
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((result) => result.rows.length > 0),
    );
