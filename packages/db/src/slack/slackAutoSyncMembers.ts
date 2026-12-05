import { and, eq, inArray, type SQLWrapper, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import { latestSequenceOf } from "../latestSequence.ts";
import {
  channelMembers,
  channels,
  slackAccounts,
  slackAutoSyncs,
  slackChannelDepartures,
  slackChannelMembers,
  slackChannels,
  slackLinks,
} from "../schema.ts";
import { connectedSlackUserOf } from "./slackAccountOf.ts";
import { lockSlackOf } from "./slackLock.ts";
import { lockMemberRows, uuidShape } from "../workspaces.ts";

/**
 * A private channel auto-sync made follows who is in its Slack channel,
 * both ways (`slackAutoSync.ts` says the rules): someone Slack says left
 * leaves the Zeke channel, and a member whose Slack person joins it in
 * Slack joins it here. Only a channel auto-sync made and still linked by
 * that link (`slack_auto_syncs` `synced`), private on both sides: a
 * channel linked by hand, or a held one linked by an owner or admin, keeps
 * who it has, as before.
 *
 * - Out: only when Slack said they left it: someone in the channel whose
 *   own connected account of the workspace's Slack has a departure of
 *   that Slack channel (`slack_channel_departures`, written by the leave
 *   event under the doubt rule: a leave in doubt counts, the safe side)
 *   newer than their join of the Zeke channel, and is not in it again.
 *   A read never takes anyone out ({@link leavingOf}). A member event
 *   judges only its own person; a read or the sweep applies any departure
 *   not applied yet, which the prune at the end of a read keeps until it
 *   is ({@link departureStillToApply}). Accepted gap, on the safe side: a
 *   leave Zeke never hears (no connected person nor ready Zeke Sync bot in
 *   the channel to deliver the event) removes nobody; an owner or admin
 *   can still take them out by hand. Someone added by hand in Zeke after
 *   a departure stays, and so does someone with no connected account.
 * - In: only on Slack's join of that one Slack person
 *   (`joinedSlackUserId`, a `member_joined_channel` the event wrote as a
 *   membership): the active member, not a guest, whose own connected
 *   account it is. A read that finds a membership never adds anyone: it
 *   cannot say when it began, and an owner or admin who took someone out
 *   here is not undone by it.
 *
 * Exception to design decision 1: it acts for nobody, on a workspace id
 * read from our rows (a channel event's, a read's, the sweep's), on our
 * own rows. Lock order: the people's member rows, the channel row, the
 * Slack lock, then the channel's people, as an Undo takes them.
 */

/** What following one channel's Slack membership changed, for the server to tell. */
export interface SlackAutoSyncMembersFollowed {
  readonly channelId: string;
  /** Who left the channel: their notes and channel lists change. */
  readonly removedUserIds: ReadonlyArray<string>;
  /** Who joined it. */
  readonly addedUserIds: ReadonlyArray<string>;
}

/** How many channels one go follows. */
const followedPerRun = 50;

interface Target {
  readonly channelId: string;
  readonly slackChannelId: string;
  readonly teamId: string;
  readonly linkId: string;
}

/**
 * The people of the channel to take out: in it, with their own connected
 * account of the channel's Slack workspace ({@link connectedSlackUserOf}),
 * whom Slack said left the Slack channel (a `slack_channel_departures`
 * row, written by the leave event under the doubt rule) after they joined
 * the Zeke channel (its `created_at`), and not in it again since (no
 * `slack_channel_members` row: a later join puts one back). A read never
 * takes anyone out: what it does not list may only not be read yet. With
 * `judgedSlackUserId` (a member event), only that Slack person is judged.
 * One statement.
 */
const leavingOf = (
  tx: Transaction,
  workspaceId: string,
  target: Target,
  judgedSlackUserId: string | undefined,
) =>
  tx
    .execute<{ user_id: string }>(
      sql`select person.user_id from (
          select ${channelMembers.userId} as user_id, ${channelMembers.createdAt} as joined_at,
            ${connectedSlackUserOf({
              workspaceId: sql`${workspaceId}::uuid`,
              teamId: sql`${target.teamId}`,
              userId: channelMembers.userId,
            })} as slack_user_id
          from ${channelMembers}
          where ${channelMembers.workspaceId} = ${workspaceId}::uuid
            and ${channelMembers.channelId} = ${target.channelId}::uuid) as person
        where person.slack_user_id is not null
          ${judgedSlackUserId === undefined ? sql`` : sql`and person.slack_user_id = ${judgedSlackUserId}`}
          and exists (select 1 from ${slackChannelDepartures}
            where ${slackChannelDepartures.workspaceId} = ${workspaceId}::uuid
              and ${slackChannelDepartures.slackChannelId} = ${target.slackChannelId}
              and ${slackChannelDepartures.slackUserId} = person.slack_user_id
              and ${slackChannelDepartures.leftAt} > person.joined_at)
          and not exists (select 1 from ${slackChannelMembers}
            where ${slackChannelMembers.workspaceId} = ${workspaceId}::uuid
              and ${slackChannelMembers.slackChannelId} = ${target.slackChannelId}
              and ${slackChannelMembers.slackUserId} = person.slack_user_id)`,
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((result) => result.rows.map((row) => row.user_id)),
    );

/**
 * The person to put in the channel on Slack's join of `slackUserId`: whose
 * own connected account it is, while it is in the Slack channel, not in
 * the channel yet. Who may join (active, not a guest) is read from their
 * locked row. One statement.
 */
const joiningOf = (tx: Transaction, workspaceId: string, target: Target, slackUserId: string) =>
  tx
    .execute<{ user_id: string }>(
      sql`select ${slackAccounts.userId} as user_id from ${slackAccounts}
        where ${slackAccounts.workspaceId} = ${workspaceId}::uuid
          and ${slackAccounts.slackUserId} = ${slackUserId}
          and ${slackAccounts.status} = 'connected'
          and ${slackAccounts.slackTeamId} = ${target.teamId}
          and exists (select 1 from ${slackChannelMembers}
            where ${slackChannelMembers.workspaceId} = ${workspaceId}::uuid
              and ${slackChannelMembers.slackChannelId} = ${target.slackChannelId}
              and ${slackChannelMembers.slackUserId} = ${slackUserId})
          and not exists (select 1 from ${channelMembers}
            where ${channelMembers.workspaceId} = ${workspaceId}::uuid
              and ${channelMembers.channelId} = ${target.channelId}::uuid
              and ${channelMembers.userId} = ${slackAccounts.userId})`,
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((result) => result.rows.map((row) => row.user_id)),
    );

/**
 * Whether a departure (`slack_channel_departures`, its columns given as
 * `departure`) is one {@link leavingOf} would still act on: its Slack
 * channel has a private channel auto-sync made and still links, someone
 * in that channel joined it before the departure, it is their own
 * connected account's, and that account is not in the Slack channel
 * again. The prune at the end of a read keeps such a departure
 * (`endSlackChannelsRead`), and the workspace's follow looks only at
 * channels with one. Through `slack_auto_syncs_slack_channel_key`,
 * `channel_members`' primary key and the accounts' unique key.
 */
export const departureStillToApply = (departure: {
  readonly workspaceId: SQLWrapper;
  readonly slackChannelId: SQLWrapper;
  readonly slackUserId: SQLWrapper;
  readonly leftAt: SQLWrapper;
}) => sql<boolean>`(exists (select 1 from ${slackAutoSyncs} as "to_apply"
    join ${slackLinks} as "to_apply_link" on "to_apply_link"."id" = "to_apply"."link_id"
      and "to_apply_link"."status" = 'active'
      and "to_apply_link"."channel_id" = "to_apply"."channel_id"
    join ${channels} as "to_apply_channel" on "to_apply_channel"."id" = "to_apply"."channel_id"
      and "to_apply_channel"."visibility" = 'private'
    join ${slackChannels} as "to_apply_slack" on "to_apply_slack"."workspace_id" = "to_apply"."workspace_id"
      and "to_apply_slack"."slack_channel_id" = "to_apply"."slack_channel_id"
    join ${channelMembers} as "to_apply_member" on "to_apply_member"."channel_id" = "to_apply"."channel_id"
      and "to_apply_member"."workspace_id" = "to_apply"."workspace_id"
      and "to_apply_member"."created_at" < ${departure.leftAt}
    where "to_apply"."workspace_id" = ${departure.workspaceId}
      and "to_apply"."slack_channel_id" = ${departure.slackChannelId}
      and "to_apply"."state" = 'synced'
      and ${connectedSlackUserOf({
        workspaceId: sql`"to_apply"."workspace_id"`,
        teamId: sql`"to_apply_slack"."slack_team_id"`,
        userId: sql`"to_apply_member"."user_id"`,
      })} = ${departure.slackUserId})
  and not exists (select 1 from ${slackChannelMembers} as "to_apply_in"
    where "to_apply_in"."workspace_id" = ${departure.workspaceId}
      and "to_apply_in"."slack_channel_id" = ${departure.slackChannelId}
      and "to_apply_in"."slack_user_id" = ${departure.slackUserId}))`;

/**
 * The private channels auto-sync made and still links: of one Slack
 * channel (a member event), or, for the whole workspace (a read, the
 * sweep), only those with a departure still to apply
 * ({@link departureStillToApply}), which applying takes out of the set, so
 * the next go takes the rest.
 */
const targetsOf = (
  db: Transaction | EffectPgDatabase,
  workspaceId: string,
  slackChannelId: string | undefined,
) =>
  db
    .select({
      channelId: channels.id,
      slackChannelId: slackAutoSyncs.slackChannelId,
      teamId: slackChannels.slackTeamId,
      linkId: slackLinks.id,
    })
    .from(slackAutoSyncs)
    .innerJoin(
      slackLinks,
      and(
        eq(slackLinks.id, slackAutoSyncs.linkId),
        eq(slackLinks.status, "active"),
        eq(slackLinks.channelId, slackAutoSyncs.channelId),
      ),
    )
    .innerJoin(
      channels,
      and(eq(channels.id, slackAutoSyncs.channelId), eq(channels.visibility, "private")),
    )
    .innerJoin(
      slackChannels,
      and(
        eq(slackChannels.workspaceId, slackAutoSyncs.workspaceId),
        eq(slackChannels.slackChannelId, slackAutoSyncs.slackChannelId),
        eq(slackChannels.isPrivate, true),
      ),
    )
    .where(
      and(
        eq(slackAutoSyncs.workspaceId, workspaceId),
        eq(slackAutoSyncs.state, "synced"),
        slackChannelId === undefined
          ? sql`exists (select 1 from ${slackChannelDepartures} as "departure"
              where "departure"."workspace_id" = ${slackAutoSyncs.workspaceId}
                and "departure"."slack_channel_id" = ${slackAutoSyncs.slackChannelId}
                and ${departureStillToApply({
                  workspaceId: sql`"departure"."workspace_id"`,
                  slackChannelId: sql`"departure"."slack_channel_id"`,
                  slackUserId: sql`"departure"."slack_user_id"`,
                  leftAt: sql`"departure"."left_at"`,
                })})`
          : eq(slackAutoSyncs.slackChannelId, slackChannelId),
      ),
    )
    .orderBy(slackAutoSyncs.slackChannelId)
    .limit(followedPerRun)
    .pipe(Effect.mapError(toDatabaseError));

/** One channel in one transaction: everything read again under its locks. */
const followOne = (
  workspaceId: string,
  target: Target,
  {
    judgedSlackUserId,
    joinedSlackUserId,
  }: {
    readonly judgedSlackUserId: string | undefined;
    readonly joinedSlackUserId: string | undefined;
  },
): Effect.Effect<SlackAutoSyncMembersFollowed | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const leavingBefore = yield* leavingOf(tx, workspaceId, target, judgedSlackUserId);
        const joiningBefore =
          joinedSlackUserId === undefined
            ? []
            : yield* joiningOf(tx, workspaceId, target, joinedSlackUserId);
        if (leavingBefore.length === 0 && joiningBefore.length === 0) {
          return undefined;
        }
        const locked = yield* lockMemberRows(tx, workspaceId, [
          ...new Set([...leavingBefore, ...joiningBefore]),
        ]);
        const [channel] = yield* tx
          .select({ id: channels.id })
          .from(channels)
          .where(
            and(
              eq(channels.id, target.channelId),
              eq(channels.workspaceId, workspaceId),
              eq(channels.visibility, "private"),
            ),
          )
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (channel === undefined) {
          return undefined;
        }
        yield* lockSlackOf(tx, workspaceId);
        const [still] = yield* targetsOf(tx, workspaceId, target.slackChannelId);
        if (still === undefined || still.linkId !== target.linkId) {
          return undefined;
        }
        const lockedIds = new Set(locked.map((row) => row.userId));
        const leaving = (yield* leavingOf(tx, workspaceId, target, judgedSlackUserId)).filter(
          (userId) => lockedIds.has(userId),
        );
        const joiningNow = new Set(
          joinedSlackUserId === undefined
            ? []
            : yield* joiningOf(tx, workspaceId, target, joinedSlackUserId),
        );
        const joining = locked
          .filter((row) => row.isActive && row.role !== "guest" && joiningNow.has(row.userId))
          .map((row) => row.userId);
        if (leaving.length > 0) {
          yield* tx
            .delete(channelMembers)
            .where(
              and(
                eq(channelMembers.workspaceId, workspaceId),
                eq(channelMembers.channelId, target.channelId),
                inArray(channelMembers.userId, leaving),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
        }
        if (joining.length > 0) {
          // Read up to the latest sequence, as any join: what came before is not new to them.
          yield* tx
            .insert(channelMembers)
            .values(
              joining.map((userId) => ({
                channelId: target.channelId,
                workspaceId,
                userId,
                lastReadSequence: latestSequenceOf(workspaceId, target.channelId),
              })),
            )
            .onConflictDoNothing()
            .pipe(Effect.mapError(toDatabaseError));
        }
        return leaving.length === 0 && joining.length === 0
          ? undefined
          : { channelId: target.channelId, removedUserIds: leaving, addedUserIds: joining };
      }),
    );
  });

/**
 * Follows Slack's membership of the private channels auto-sync made in
 * the workspace `workspaceId` (an id read from our rows), or of the one
 * Slack channel `slackChannelId`, each in its own transaction (see the top
 * of this file): `joinedSlackUserId` is a Slack person Slack just said
 * joined it. Answers what changed. One statement for the channels (for
 * the whole workspace, only those with a departure still to apply), then
 * one per channel.
 */
export const followSlackAutoSyncMembers = (input: {
  readonly workspaceId: string;
  readonly slackChannelId?: string;
  /** A member event's Slack person: only they are judged. */
  readonly judgedSlackUserId?: string;
  readonly joinedSlackUserId?: string;
}): Effect.Effect<ReadonlyArray<SlackAutoSyncMembersFollowed>, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId)) {
      return [];
    }
    const drizzle = drizzleOf(yield* Database);
    const targets = yield* targetsOf(drizzle, input.workspaceId, input.slackChannelId);
    const followed: Array<SlackAutoSyncMembersFollowed> = [];
    for (const target of targets) {
      const changed = yield* followOne(input.workspaceId, target, {
        judgedSlackUserId: input.judgedSlackUserId,
        joinedSlackUserId: input.joinedSlackUserId,
      });
      if (changed !== undefined) {
        followed.push(changed);
      }
    }
    return followed;
  }).pipe(Effect.withSpan("followSlackAutoSyncMembers"));
