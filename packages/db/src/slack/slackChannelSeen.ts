import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  toDatabaseError,
} from "../Database.ts";
import {
  slackAccounts,
  slackChannelDepartures,
  slackChannelMembers,
  slackChannelReads,
  slackChannels,
  slackWorkspaces,
} from "../schema.ts";
import { notSaved, savedPage, type SlackChannelsPageSaved } from "./slackChannelReads.ts";
import { isSlackIdShape, type SlackChannelInput, upsertChannels } from "./slackChannels.ts";
import { lockSlackOf } from "./slackLock.ts";
import { uuidShape } from "../workspaces.ts";

// One Slack channel saved as Slack's `conversations.info` answered it,
// after a signed `channel_created` event (auto-sync, `slackAutoSync.ts`):
// the event's team and channel are only lookup keys, and only Slack's
// answer says what the channel is. Exception to design decision 1: both
// steps act for a signed Slack event, on our own rows.

/**
 * Before the server asks Slack about one channel a signed `channel_created`
 * event named (`conversations.info`): the Zeke workspace connected to the
 * event's team (the ids are only lookup keys), Postgres' clock now, which
 * {@link saveSlackChannelSeen} takes as when its "page" was read, and
 * whether the channel is known with its date already. One statement
 * through the connected team's unique index and the channel's key.
 * `undefined` for no workspace connected to that team, or one with
 * auto-sync off (nothing then asks Slack).
 */
export const startSlackChannelSeen = (input: {
  readonly teamId: string;
  readonly slackChannelId: string;
}): Effect.Effect<
  | {
      readonly workspaceId: string;
      readonly startedAt: string;
      /** Zeke holds the channel with Slack's `created` already: nothing to ask. */
      readonly known: boolean;
    }
  | undefined,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!isSlackIdShape(input.teamId) || !isSlackIdShape(input.slackChannelId)) {
      return undefined;
    }
    const [row] = yield* drizzleOf(yield* Database)
      .select({
        workspaceId: slackWorkspaces.workspaceId,
        startedAt: sql<string>`clock_timestamp()::text`,
        known: sql<boolean>`exists (select 1 from ${slackChannels}
          where ${slackChannels.workspaceId} = ${slackWorkspaces.workspaceId}
            and ${slackChannels.slackChannelId} = ${input.slackChannelId}
            and ${slackChannels.slackCreatedAt} is not null)`,
      })
      .from(slackWorkspaces)
      .where(
        and(
          eq(slackWorkspaces.slackTeamId, input.teamId),
          eq(slackWorkspaces.status, "connected"),
          // Only auto-sync asks: switched off, the next read finds the channel.
          eq(slackWorkspaces.autoSync, true),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return row;
  }).pipe(Effect.withSpan("startSlackChannelSeen"));

/**
 * Saves one channel as `conversations.info` answered it, after a signed
 * `channel_created` event (the server asked from {@link startSlackChannelSeen}
 * on), as a page of a read that started at `startedAt` would: what an event
 * said since then wins ({@link upsertChannels}). Only Slack's answer makes a
 * row public, never the event. The row is stamped with the workspace's
 * read now, so a read under way, which listed its pages before the channel
 * existed, does not mark it gone at its end. In one transaction under the
 * Slack lock, only while the workspace is still connected to the same
 * team; a linked channel the answer says is private loses its public link
 * ({@link unlinkNowPrivateLinks}). Lock order: the Slack lock, the asking
 * person's account (shared), the channel, the membership, the links. Acts
 * for nobody, on our own rows.
 */
export const saveSlackChannelSeen = (input: {
  readonly workspaceId: string;
  readonly teamId: string;
  readonly startedAt: string;
  readonly channel: SlackChannelInput;
  /**
   * The Slack user whose token asked, when Slack said they are in it:
   * written as a page of their channels would, only while their account
   * is connected (its row held), and never over a leave noted at or after
   * `startedAt`.
   */
  readonly memberSlackUserId?: string | null;
}): Effect.Effect<SlackChannelsPageSaved, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId) || !isSlackIdShape(input.teamId)) {
      return notSaved;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockSlackOf(tx, input.workspaceId);
        const member = input.memberSlackUserId ?? null;
        const accounts =
          member === null || !isSlackIdShape(member)
            ? []
            : yield* tx
                .select({ slackUserId: slackAccounts.slackUserId })
                .from(slackAccounts)
                .where(
                  and(
                    eq(slackAccounts.workspaceId, input.workspaceId),
                    eq(slackAccounts.slackUserId, member),
                    eq(slackAccounts.status, "connected"),
                  ),
                )
                .for("share")
                .pipe(Effect.mapError(toDatabaseError));
        const [connected] = yield* tx
          .select({ workspaceId: slackWorkspaces.workspaceId })
          .from(slackWorkspaces)
          .where(
            and(
              eq(slackWorkspaces.workspaceId, input.workspaceId),
              eq(slackWorkspaces.slackTeamId, input.teamId),
              eq(slackWorkspaces.status, "connected"),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (connected === undefined) {
          return notSaved;
        }
        const [read] = yield* tx
          .select({ readId: slackChannelReads.readId })
          .from(slackChannelReads)
          .where(eq(slackChannelReads.workspaceId, input.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        const upserted = yield* upsertChannels(
          tx,
          input.workspaceId,
          input.teamId,
          { readId: read?.readId ?? crypto.randomUUID(), readStartedAt: input.startedAt },
          [input.channel],
        );
        const joined = accounts[0]?.slackUserId;
        if (joined !== undefined && upserted.written.includes(input.channel.slackChannelId)) {
          // Departures before memberships (the lock order): a leave noted
          // since the question went out wins.
          yield* tx
            .execute(
              sql`insert into ${slackChannelMembers} (workspace_id, slack_channel_id, slack_user_id, seen_at)
                select ${input.workspaceId}::uuid, ${input.channel.slackChannelId}, ${joined}, now()
                where not exists (select 1 from ${slackChannelDepartures}
                  where ${slackChannelDepartures.workspaceId} = ${input.workspaceId}::uuid
                    and ${slackChannelDepartures.slackChannelId} = ${input.channel.slackChannelId}
                    and ${slackChannelDepartures.slackUserId} = ${joined}
                    and ${slackChannelDepartures.leftAt} >= ${input.startedAt}::timestamptz)
                on conflict do nothing`,
            )
            .pipe(Effect.mapError(toDatabaseError));
        }
        return yield* savedPage(tx, input.workspaceId, upserted);
      }),
    );
  }).pipe(Effect.withSpan("saveSlackChannelSeen"));
