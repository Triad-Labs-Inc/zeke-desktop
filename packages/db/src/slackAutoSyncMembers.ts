import { and, eq, inArray, sql } from "drizzle-orm";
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
  slackChannelDepartures,
  slackChannelMembers,
  slackChannelPersonReads,
  slackChannelReads,
  slackChannels,
  slackLinks,
} from "./schema.ts";
import { connectedSlackUserOf } from "./slackAccountOf.ts";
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
 *   workspace's Slack is not in the Slack channel now, only on positive
 *   evidence ({@link leavingOf}): Slack said they left it (a leave in
 *   doubt counts: the safe side), or a finished read of their own
 *   channels no longer lists it. A membership not read yet is never taken
 *   for a leave. A member event judges only its own person; a read judges
 *   everyone in the channel. Zeke knows who is in a Slack channel only for
 *   connected accounts, so someone with none (who disconnected) stays.
 * - Someone an owner or admin added by hand in Zeke stays while Slack
 *   says nothing of them leaving: with an account connected and the
 *   finished read of their channels not listing it, they are taken out
 *   at the next read (the channel follows Slack), and without one never.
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
 * The people of the channel to take out, on positive evidence only: in it,
 * with their own connected account of the channel's Slack workspace
 * ({@link connectedSlackUserOf}), not in the Slack channel now, and either
 * Slack said they left it (`slack_channel_departures`), or a finished read
 * of their own channels no longer lists it: no read of theirs is due
 * (`slack_channel_person_reads`), no whole read is in its `members`
 * phase short of them (people are read in the order of their Slack ids),
 * and the last whole read skipped nobody (`skipped`, which says nothing of
 * whom: until a whole read goes through everyone, only a departure
 * counts). A membership not read yet (after connecting again,
 * which forgets them; a read cut short by its budget or a `Retry-After`;
 * a person's read of several pages) is never taken for a leave. With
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
          select ${channelMembers.userId} as user_id, ${connectedSlackUserOf({
            workspaceId: sql`${workspaceId}::uuid`,
            teamId: sql`${target.teamId}`,
            userId: channelMembers.userId,
          })} as slack_user_id
          from ${channelMembers}
          where ${channelMembers.workspaceId} = ${workspaceId}::uuid
            and ${channelMembers.channelId} = ${target.channelId}::uuid) as person
        where person.slack_user_id is not null
          ${judgedSlackUserId === undefined ? sql`` : sql`and person.slack_user_id = ${judgedSlackUserId}`}
          and not exists (select 1 from ${slackChannelMembers}
            where ${slackChannelMembers.workspaceId} = ${workspaceId}::uuid
              and ${slackChannelMembers.slackChannelId} = ${target.slackChannelId}
              and ${slackChannelMembers.slackUserId} = person.slack_user_id)
          and (exists (select 1 from ${slackChannelDepartures}
              where ${slackChannelDepartures.workspaceId} = ${workspaceId}::uuid
                and ${slackChannelDepartures.slackChannelId} = ${target.slackChannelId}
                and ${slackChannelDepartures.slackUserId} = person.slack_user_id)
            or (not exists (select 1 from ${slackChannelPersonReads}
                where ${slackChannelPersonReads.workspaceId} = ${workspaceId}::uuid
                  and ${slackChannelPersonReads.slackUserId} = person.slack_user_id)
              and not exists (select 1 from ${slackChannelReads}
                where ${slackChannelReads.workspaceId} = ${workspaceId}::uuid
                  and (${slackChannelReads.skipped}
                    or (${slackChannelReads.due}
                      and ${slackChannelReads.phase} = 'members'
                      and (${slackChannelReads.memberSlackUserId} is null
                        or ${slackChannelReads.memberSlackUserId} < person.slack_user_id
                        or (${slackChannelReads.memberSlackUserId} = person.slack_user_id
                          and ${slackChannelReads.cursor} is not null)))))))`,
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
    // In random order: with more channels than a go takes, each gets its turn over the runs.
    .orderBy(sql`random()`)
    .limit(followedPerRun)
    .pipe(Effect.mapError(toDatabaseError));

/** One channel in one transaction: everything read again under its locks. */
const followOne = (
  workspaceId: string,
  target: Target,
  options: { readonly judgedSlackUserId?: string; readonly joinedSlackUserId?: string },
): Effect.Effect<SlackAutoSyncMembersFollowed | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    const { judgedSlackUserId, joinedSlackUserId } = options;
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
 * joined it. Answers what changed. When nothing does, one statement (the
 * channels), then one per channel.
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
        ...(input.judgedSlackUserId === undefined
          ? {}
          : { judgedSlackUserId: input.judgedSlackUserId }),
        ...(input.joinedSlackUserId === undefined
          ? {}
          : { joinedSlackUserId: input.joinedSlackUserId }),
      });
      if (changed !== undefined) {
        followed.push(changed);
      }
    }
    return followed;
  }).pipe(Effect.withSpan("followSlackAutoSyncMembers"));
