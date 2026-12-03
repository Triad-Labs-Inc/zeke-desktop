import { type AnyColumn, and, eq, inArray, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { latestSequenceOf } from "./latestSequence.ts";
import {
  channelMembers,
  channels,
  slackAccounts,
  slackAutoSyncs,
  slackChannelMembers,
  slackChannels,
  slackLinks,
} from "./schema.ts";
import { lockSlackOf } from "./slackLock.ts";
import { lockMemberRows, uuidShape } from "./workspaces.ts";

/**
 * A private channel auto-sync made follows who is in its Slack channel,
 * both ways (`slackAutoSync.ts` says the rules): someone Slack says left
 * leaves the Zeke channel, and a member whose Slack person joins it in
 * Slack joins it here. Only a channel auto-sync made and still linked by
 * that link (`slack_auto_syncs` `synced`), private on both sides: a
 * channel linked by hand, or a held one linked by an owner or admin, keeps
 * who it has, as before.
 *
 * - Out: someone in the channel whose own connected account of the
 *   workspace's Slack is not in the Slack channel now
 *   (`slack_channel_members`, where a leave in doubt already took them
 *   out: the safe side). Zeke knows who is in a Slack channel only for
 *   connected accounts, so someone with none (added by hand in Zeke, or
 *   who disconnected, which forgets their memberships) stays.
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

/**
 * The Slack person of the person of `userId` (a column) in the channel's
 * Slack workspace: their own connected account. Zeke knows who is in a
 * Slack channel only for connected accounts (`slack_channel_members`), so
 * a match by email alone says nothing either way here.
 */
const slackPersonsOf = (workspaceId: string, teamId: string, userId: AnyColumn) => sql`(
  select ${slackAccounts.slackUserId} from ${slackAccounts}
    where ${slackAccounts.workspaceId} = ${workspaceId}::uuid
      and ${slackAccounts.userId} = ${userId}
      and ${slackAccounts.status} = 'connected'
      and ${slackAccounts.slackTeamId} = ${teamId})`;

interface Target {
  readonly channelId: string;
  readonly slackChannelId: string;
  readonly teamId: string;
  readonly linkId: string;
}

/**
 * The people of the channel to take out: in it, with a Slack person Zeke
 * knows as theirs, none of them in the Slack channel. One statement.
 */
const leavingOf = (tx: Transaction, workspaceId: string, target: Target) =>
  tx
    .execute<{ user_id: string }>(
      sql`select ${channelMembers.userId} as user_id from ${channelMembers}
        where ${channelMembers.workspaceId} = ${workspaceId}::uuid
          and ${channelMembers.channelId} = ${target.channelId}::uuid
          and exists ${slackPersonsOf(workspaceId, target.teamId, channelMembers.userId)}
          and not exists (select 1 from ${slackChannelMembers}
            where ${slackChannelMembers.workspaceId} = ${workspaceId}::uuid
              and ${slackChannelMembers.slackChannelId} = ${target.slackChannelId}
              and ${slackChannelMembers.slackUserId} in ${slackPersonsOf(
                workspaceId,
                target.teamId,
                channelMembers.userId,
              )})`,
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

/** The private channels auto-sync made and still links, of the workspace, or of one Slack channel. */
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
          ? undefined
          : eq(slackAutoSyncs.slackChannelId, slackChannelId),
      ),
    )
    .limit(followedPerRun)
    .pipe(Effect.mapError(toDatabaseError));

/** One channel in one transaction: everything read again under its locks. */
const followOne = (
  workspaceId: string,
  target: Target,
  joinedSlackUserId: string | undefined,
): Effect.Effect<SlackAutoSyncMembersFollowed | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const leavingBefore = yield* leavingOf(tx, workspaceId, target);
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
        const leaving = (yield* leavingOf(tx, workspaceId, target)).filter((userId) =>
          lockedIds.has(userId),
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
 * joined it. Answers what changed. When nothing does, one statement (the
 * channels), then one per channel.
 */
export const followSlackAutoSyncMembers = (input: {
  readonly workspaceId: string;
  readonly slackChannelId?: string;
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
      const changed = yield* followOne(input.workspaceId, target, input.joinedSlackUserId);
      if (changed !== undefined) {
        followed.push(changed);
      }
    }
    return followed;
  }).pipe(Effect.withSpan("followSlackAutoSyncMembers"));
