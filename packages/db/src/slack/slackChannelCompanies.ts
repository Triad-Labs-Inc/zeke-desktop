import type { SlackSharedInviteStatus } from "@zeke/shared/slackSharedChannels";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import type { ChannelAccess, NoChannelAccess } from "../channels.ts";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "../Database.ts";
import { checkCanRead } from "../messageRows.ts";
import {
  isNamedSlackChannel,
  messages,
  slackChannels,
  slackLinks,
  slackPeople,
  slackSharedInvites,
} from "../schema.ts";
import { recentChannelParticipantsCtes } from "./slackChannelPeople.ts";

/** What Zeke knows of the companies that share a channel through Slack. */
export interface ChannelCompaniesDetails {
  /** The companies of the people of others who wrote or were named there, by name. */
  readonly companies: ReadonlyArray<string>;
  /** Whether one of those people is of a company Slack did not name. */
  readonly hasUnnamed: boolean;
  /** The invites sent from Zeke that nobody declined. The emails never leave the server. */
  readonly invites: ReadonlyArray<{
    readonly recipientEmail: string;
    readonly status: SlackSharedInviteStatus;
  }>;
  /**
   * When Slack last said that the channel was shared or unshared with a company, by Zeke's
   * clock. It moves when a company joins, before anyone there has written a word.
   */
  readonly sharedChangedAt: Date | null;
}

const none: ChannelCompaniesDetails = {
  companies: [],
  hasUnnamed: false,
  invites: [],
  sharedChangedAt: null,
};

/** The statement {@link listChannelCompanies} runs, exported for query-plan tests. */
export const listChannelCompaniesStatement = (access: ChannelAccess) => sql`with link as (
    select ${slackLinks.id} as id, ${slackChannels.sharedMarkedAt} as shared_changed_at
    from ${slackLinks}
    join ${slackChannels}
      on ${slackChannels.workspaceId} = ${slackLinks.workspaceId}
        and ${slackChannels.slackChannelId} = ${slackLinks.slackChannelId}
        and ${isNamedSlackChannel}
    where ${slackLinks.workspaceId} = ${access.workspaceId}::uuid
      and ${slackLinks.channelId} = ${access.channelId}::uuid
      and ${slackLinks.status} = 'active'
      ${access.visibility === "public" ? sql`and not ${slackChannels.isPrivate}` : sql``}
    limit 1
  ),
  ${recentChannelParticipantsCtes(
    access.workspaceId,
    access.channelId,
    sql`and exists (select 1 from link)`,
  )},
  outsiders as (
    select distinct nullif(btrim(${slackPeople.companyName}), '') as company
    from ${slackPeople}
    where ${slackPeople.workspaceId} = ${access.workspaceId}::uuid
      and exists (select 1 from link)
      and ${slackPeople.isExternal}
      and ${slackPeople.kind} = 'person'
      and ${slackPeople.forgottenAt} is null
      and (
        exists (
          select 1 from channel_participants
          where channel_participants.person_id = ${slackPeople.id}
        )
        or exists (
          select 1 from ${messages}
          where ${messages.slackAuthorId} = ${slackPeople.id}
            and ${messages.channelId} = ${access.channelId}::uuid
            and ${messages.workspaceId} = ${access.workspaceId}::uuid
        )
      )
  )
  select
    to_char(link.shared_changed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      as shared_changed_at,
    coalesce(
      (select json_agg(company order by company) from outsiders where company is not null),
      '[]'::json
    ) as companies,
    exists (select 1 from outsiders where company is null) as has_unnamed,
    coalesce(
      (
        select json_agg(
          json_build_object('recipientEmail', invite.recipient_email, 'status', invite.status)
          order by invite.created_at, invite.id
        )
        from ${slackSharedInvites} as invite
        where invite.link_id = link.id
          and invite.workspace_id = ${access.workspaceId}::uuid
          and invite.status <> 'declined'
      ),
      '[]'::json
    ) as invites
  from link`;

/**
 * The companies of a channel synced with a Slack channel that others share, for whoever may read
 * it: those of everyone who ever wrote in it, not only of the recent people a mention offers, and
 * the invites sent from Zeke. Slack tells Zeke that a company joined, but not which, so the names
 * may be short of one; `sharedChangedAt` is then what says that something changed. Empty for a
 * conversation, whose people carry their companies themselves, and without an active link.
 */
export const listChannelCompanies = (
  access: ChannelAccess,
): Effect.Effect<ChannelCompaniesDetails, NoChannelAccess | DatabaseError, Database> =>
  Effect.gen(function* () {
    yield* checkCanRead(access);
    if (access.kind !== "channel") return none;
    const [row] = yield* drizzleOf(yield* Database)
      .execute<{
        readonly shared_changed_at: string | null;
        readonly companies: ChannelCompaniesDetails["companies"];
        readonly has_unnamed: boolean;
        readonly invites: ChannelCompaniesDetails["invites"];
      }>(listChannelCompaniesStatement(access), "objects")
      .pipe(Effect.mapError(toDatabaseError));
    return row === undefined
      ? none
      : {
          companies: row.companies,
          hasUnnamed: row.has_unnamed,
          invites: row.invites,
          sharedChangedAt: row.shared_changed_at === null ? null : new Date(row.shared_changed_at),
        };
  }).pipe(Effect.withSpan("listChannelCompanies"));
