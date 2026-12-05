import { grantsBotInvites } from "@zeke/shared/slackBot";
import { and, asc, eq, inArray, notInArray, or, type SQL, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import {
  isNamedSlackChannel,
  type slackBotJoinFailures,
  slackAccounts,
  slackChannelMembers,
  slackChannels,
  slackLinks,
  slackWorkspaces,
} from "../schema.ts";
import { botFailureNow, botInNow, isSlackIdShape } from "./slackChannels.ts";
import { lockSlackOf } from "./slackLock.ts";
import { uuidShape, type WorkspaceMember } from "../workspaces.ts";

/**
 * The Zeke Sync bot's membership of the linked Slack channels
 * (`slack_channels.bot_*`, `slack_links.bot_join_*`). Only a workspace
 * whose bot is `ready` (approved, `slackConnections.ts`) has any of this:
 * every read here asks for it, so with no ready bot nothing is listed or
 * tried, and the server checks `SLACK_BOT` before any of it.
 *
 * - The server puts the bot in a linked channel after the link commits
 *   (and after the same pair is linked again), after Zeke Sync is
 *   approved (every active link, in the background), from the hourly
 *   sweep, and from an owner's or admin's "Add Zeke Sync". A public
 *   channel: `conversations.join` with the bot's token. A private one:
 *   `conversations.invite` of the bot's Slack user with the token of the
 *   person who acts, only when their own connected account is in the
 *   channel and has a scope that invites ({@link canInviteSlackBot});
 *   never a bystander's token. With nobody to invite it the try is noted
 *   `no-inviter` and the Channels tab asks for it by hand.
 * - Each try is noted on the link for its activation
 *   ({@link markSlackBotJoined}, {@link markSlackBotJoinFailed}, and
 *   {@link markSlackBotTried} for a try with no answer: when, and neither
 *   a failure nor a removal). The sweep ({@link listSlackBotTargetsDue})
 *   takes the least recently tried first, and joins a public one again
 *   when it was tried with no answer, `rate-limited`, `no-inviter` (it
 *   was private then) or `refused` a day ago; a private one it never
 *   invites, and notes one never tried, tried with no answer or
 *   `rate-limited` as `no-inviter`, for a person.
 * - What Zeke holds of where the bot is, and of each try, counts only
 *   for the bot's current approval: a membership written, or a try made,
 *   before `bot_approved_at` is as if never written (`botInNow`,
 *   `botTriedNow` in `slackChannels.ts`). A bot revoked, uninstalled or
 *   disconnected, then approved again, is asked for again everywhere,
 *   and a read finding it gone where Zeke saw it under an earlier
 *   approval is no removal. `bot_removed_at` is not tied to an approval:
 *   a person taking the bot out keeps it out across approvals.
 * - Where the bot is follows the rule of `applySlackChannelEvent`: never
 *   resolve a doubt towards "is in". Its membership events (by the ready
 *   bot's Slack user) are ordered by `bot_member_event_time`; a join Slack
 *   dispatched in the same second as the newest, or undated, is no
 *   evidence and makes a read due instead; a leave in that second wins.
 *   A join's answer and a read of the bot's own channels
 *   ({@link saveSlackBotChannels}) each note when they started (our
 *   clock, {@link slackBotCheckStart}) and never override a write made
 *   after that (`bot_member_marked_at`).
 * - Taken out in Slack (a leave, or a read no longer finding the bot
 *   where it was): `bot_removed_at` is set, and nothing puts the bot back
 *   by itself, not the sweep, a link again, or Zeke Sync approved again;
 *   only "Add Zeke Sync" (`force`). Back in by any way clears it.
 * - Unlinking leaves the bot where it is: Zeke never makes it leave.
 *
 * Exceptions to design decision 1, each acting only on our own rows:
 * {@link findSlackBotTarget}, {@link listSlackBotTargets},
 * {@link listSlackBotTargetsDue}, the marks and {@link saveSlackBotChannels}
 * act for nobody, by ids read from our rows, and answer ids only. The
 * person whose token invites is checked with their `WorkspaceMember`
 * ({@link canInviteSlackBot}).
 *
 * Lock order (the list in the header of `slackConnections.ts`): a write
 * of `slack_channels` here takes the Slack lock (3), the channel rows
 * (10), then the link row (12), as a channel event does; a failure is one
 * statement on the link row alone. No new step.
 */

export type SlackBotJoinFailure = (typeof slackBotJoinFailures)[number];

/** A linked channel the bot may be put in: what a join or an invite needs. */
export interface SlackBotTarget {
  readonly workspaceId: string;
  readonly linkId: string;
  /** The link's activation the try is for: noted only while it is still that one. */
  readonly activation: string;
  /** The Channels tab's row of its Slack channel (Zeke's own id). */
  readonly slackChannelRowId: string;
  readonly slackChannelId: string;
  readonly isPrivate: boolean;
  /** The ready bot's Slack user, whom an invite names. */
  readonly botUserId: string;
  /** In it, as written since the bot's current approval. */
  readonly botMember: boolean;
  /** Taken out in Slack since it was last in: only "Add Zeke Sync" puts it back. */
  readonly botRemoved: boolean;
  /** Why the last try of this activation, since the current approval, did not put it in, or `null`. */
  readonly failure: SlackBotJoinFailure | null;
}

const targetColumns = {
  workspaceId: slackLinks.workspaceId,
  linkId: slackLinks.id,
  activation: slackLinks.activation,
  slackChannelRowId: slackChannels.id,
  slackChannelId: slackLinks.slackChannelId,
  isPrivate: slackChannels.isPrivate,
  botUserId: sql<string>`${slackWorkspaces.botUserId}`,
  botMember: botInNow,
  botRemoved: sql<boolean>`(${slackChannels.botRemovedAt} is not null)`,
  failure: sql<SlackBotJoinFailure | null>`${botFailureNow}`,
};

/**
 * The active links of connected workspaces whose bot is ready, with their
 * Slack channel of the connected team, not deleted, archived or gone.
 * Through the active links' index and the channels' unique key; the
 * workspace by its primary key.
 */
const selectTargets = (filter: SQL | undefined) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return drizzle
      .select(targetColumns)
      .from(slackLinks)
      .innerJoin(
        slackWorkspaces,
        and(
          eq(slackWorkspaces.workspaceId, slackLinks.workspaceId),
          eq(slackWorkspaces.status, "connected"),
          eq(slackWorkspaces.botState, "ready"),
        ),
      )
      .innerJoin(
        slackChannels,
        and(
          eq(slackChannels.workspaceId, slackLinks.workspaceId),
          eq(slackChannels.slackChannelId, slackLinks.slackChannelId),
          eq(slackChannels.slackTeamId, slackWorkspaces.slackTeamId),
          isNamedSlackChannel,
          eq(slackChannels.gone, false),
          eq(slackChannels.isDeleted, false),
          eq(slackChannels.isArchived, false),
        ),
      )
      .where(and(eq(slackLinks.status, "active"), filter))
      .$dynamic();
  });

/**
 * The link `linkId` of workspace `workspaceId` (ids from our rows: the
 * link the server just made, or the one an admin pressed for), if it is a
 * target ({@link selectTargets}). One statement by primary keys.
 */
export const findSlackBotTarget = (input: {
  readonly workspaceId: string;
  readonly linkId: string;
}): Effect.Effect<SlackBotTarget | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId) || !uuidShape.test(input.linkId)) {
      return undefined;
    }
    const query = yield* selectTargets(
      and(eq(slackLinks.id, input.linkId), eq(slackLinks.workspaceId, input.workspaceId)),
    );
    const [target] = yield* query.pipe(Effect.mapError(toDatabaseError));
    return target;
  }).pipe(Effect.withSpan("findSlackBotTarget"));

/**
 * Whether the Zeke Sync bot may read the Slack channel `slackChannelId`
 * for Zeke before people's tokens: the workspace is connected, its bot is
 * `ready`, the channel (of the connected team) has an active link, and
 * the bot is in it as written since the current approval (`botInNow`).
 * Answers the bot's Slack user, for a `not_in_channel` it may answer
 * ({@link markSlackBotNotInChannel}), and our clock as the statement read
 * it (`startedAt`, `clock_timestamp()`), which comes before the call.
 * `undefined` for every other channel, so the bot never reads a channel
 * that is not linked. Acts for nobody, by ids from our rows (a linked
 * channel's, or a link's to read). One statement: the workspace by its
 * primary key, the channel by its unique key, the link by the active
 * links' index.
 */
export const findSlackBotReader = (input: {
  readonly workspaceId: string;
  readonly slackChannelId: string;
}): Effect.Effect<
  { readonly botUserId: string; readonly startedAt: string } | undefined,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId) || !isSlackIdShape(input.slackChannelId)) {
      return undefined;
    }
    const [row] = yield* (yield* botReaderQuery(input)).pipe(Effect.mapError(toDatabaseError));
    return row === undefined || row.botUserId === null
      ? undefined
      : { botUserId: row.botUserId, startedAt: row.startedAt };
  }).pipe(Effect.withSpan("findSlackBotReader"));

/** {@link findSlackBotReader}'s statement, for its plan test. */
export const findSlackBotReaderStatement = (input: {
  readonly workspaceId: string;
  readonly slackChannelId: string;
}) => botReaderQuery(input).pipe(Effect.map((query) => query.getSQL()));

const botReaderQuery = (input: { readonly workspaceId: string; readonly slackChannelId: string }) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return drizzle
      .select({
        botUserId: slackWorkspaces.botUserId,
        startedAt: sql<string>`clock_timestamp()::text`,
      })
      .from(slackWorkspaces)
      .innerJoin(
        slackChannels,
        and(
          eq(slackChannels.workspaceId, slackWorkspaces.workspaceId),
          eq(slackChannels.slackChannelId, input.slackChannelId),
          eq(slackChannels.slackTeamId, slackWorkspaces.slackTeamId),
          isNamedSlackChannel,
        ),
      )
      .innerJoin(
        slackLinks,
        and(
          eq(slackLinks.workspaceId, slackWorkspaces.workspaceId),
          eq(slackLinks.slackChannelId, slackChannels.slackChannelId),
          eq(slackLinks.status, "active"),
        ),
      )
      .where(
        and(
          eq(slackWorkspaces.workspaceId, input.workspaceId),
          eq(slackWorkspaces.status, "connected"),
          eq(slackWorkspaces.botState, "ready"),
          botInNow,
        ),
      )
      .$dynamic();
  });

/**
 * After Zeke Sync is approved: the workspace's targets the bot was not
 * taken out of, oldest link first, at most `limit` (the sweep takes the
 * public ones left). Whether the bot is in already is asked again by the
 * try: a bot approved again may not be where Zeke last saw it.
 */
export const listSlackBotTargets = (input: {
  readonly workspaceId: string;
  readonly limit: number;
}): Effect.Effect<ReadonlyArray<SlackBotTarget>, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId)) {
      return [];
    }
    const query = yield* selectTargets(
      and(
        eq(slackLinks.workspaceId, input.workspaceId),
        sql`${slackChannels.botRemovedAt} is null`,
      ),
    );
    return yield* query
      .orderBy(asc(slackLinks.linkedAt), asc(slackLinks.id))
      .limit(input.limit)
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("listSlackBotTargets"));

/**
 * For the hourly sweep: the targets the bot is not in and was not taken
 * out of, whose last try (since the current approval) may be made again
 * by nobody: a public channel never tried, tried with no answer
 * ({@link markSlackBotTried}), rate-limited, `no-inviter` (private when
 * tried), or refused more than a day ago (a join acts for nobody); a
 * private one never tried, tried with no answer, or rate-limited, which
 * the sweep, acting for nobody, notes `no-inviter` for a person. The least
 * recently tried first (never tried before all), then the oldest link, at
 * most `limit`, so links that keep failing take turns with the others.
 * `onlyWorkspaceIds` keeps the answer to those workspaces: tests share
 * one Postgres. The plan reads the ready bots
 * (`slack_workspaces_ready_bot_idx`), then each one's active links
 * (`slack_links_active_slack_channel_idx`).
 */
export const listSlackBotTargetsDue = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<ReadonlyArray<SlackBotTarget>, DatabaseError, Database> =>
  dueQuery(input).pipe(
    Effect.flatMap((query) => query.pipe(Effect.mapError(toDatabaseError))),
    Effect.withSpan("listSlackBotTargetsDue"),
  );

/** The statement {@link listSlackBotTargetsDue} runs, for the tests of its plan. */
export const listSlackBotTargetsDueStatement = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}) => dueQuery(input).pipe(Effect.map((query) => query.getSQL()));

const dueQuery = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}) =>
  selectTargets(
    and(
      sql`not ${botInNow}`,
      sql`${slackChannels.botRemovedAt} is null`,
      or(
        // Never tried under this approval, or tried with no answer (Slack
        // out of reach, no token): neither a failure nor a removal.
        sql`${botFailureNow} is null`,
        and(
          eq(slackChannels.isPrivate, false),
          or(
            sql`${botFailureNow} in ('rate-limited', 'no-inviter')`,
            and(
              sql`${botFailureNow} = 'refused'`,
              sql`${slackLinks.botJoinTriedAt} < now() - interval '1 day'`,
            ),
          ),
        ),
        and(eq(slackChannels.isPrivate, true), sql`${botFailureNow} = 'rate-limited'`),
      ),
      input.onlyWorkspaceIds === undefined
        ? undefined
        : inArray(
            slackLinks.workspaceId,
            input.onlyWorkspaceIds.filter((id) => uuidShape.test(id)),
          ),
    ),
  ).pipe(
    Effect.map((query) =>
      // The least recently tried first, so links that keep failing never
      // starve the others.
      query
        .orderBy(
          sql`${slackLinks.botJoinTriedAt} asc nulls first`,
          asc(slackLinks.linkedAt),
          asc(slackLinks.id),
        )
        .limit(input.limit),
    ),
  );

/**
 * Our clock now (`clock_timestamp()`), taken just before a call to Slack
 * whose answer will say where the bot is: the mark it then makes never
 * overrides a write made after this (an event Zeke received meanwhile).
 */
export const slackBotCheckStart: Effect.Effect<string, DatabaseError, Database> = Effect.gen(
  function* () {
    const drizzle = drizzleOf(yield* Database);
    const result = yield* drizzle
      .execute<{ now: string }>(sql`select clock_timestamp()::text as now`)
      .pipe(Effect.mapError(toDatabaseError));
    const now = result.rows[0]?.now;
    if (now === undefined) {
      return yield* Effect.die(new Error("clock_timestamp() returned no row."));
    }
    return now;
  },
).pipe(Effect.withSpan("slackBotCheckStart"));

/** A row's bot membership was last written before `startedAt` (or never): a check started then may write it. */
const markedBefore = (startedAt: string) =>
  sql`(${slackChannels.botMemberMarkedAt} is null or ${slackChannels.botMemberMarkedAt} < ${startedAt}::timestamptz)`;

/**
 * Whether one `slack_channels` row says the bot is in under the approval
 * of `approvedAt` (`botInNow`, for a statement without the workspace row).
 */
const inUnder = (approvedAt: string) =>
  sql`(${slackChannels.botMember} and coalesce(${slackChannels.botMemberMarkedAt} >= ${approvedAt}::timestamptz, false))`;

/**
 * The workspace's bot approval a check that started at `startedAt` counts
 * under: its team and `bot_approved_at`, while connected and ready, and
 * only when the check started at or after that approval (one that started
 * before is about an earlier bot). `undefined` otherwise. A read without a
 * lock, after the Slack lock: a new approval (a finish) takes that lock.
 */
const currentApproval = (
  tx: Pick<Transaction, "select">,
  workspaceId: string,
  startedAt: string,
  botUserId?: string,
) =>
  tx
    .select({
      teamId: slackWorkspaces.slackTeamId,
      approvedAt: sql<string>`${slackWorkspaces.botApprovedAt}::text`,
    })
    .from(slackWorkspaces)
    .where(
      and(
        eq(slackWorkspaces.workspaceId, workspaceId),
        eq(slackWorkspaces.status, "connected"),
        eq(slackWorkspaces.botState, "ready"),
        botUserId === undefined ? undefined : eq(slackWorkspaces.botUserId, botUserId),
        sql`${startedAt}::timestamptz >= ${slackWorkspaces.botApprovedAt}`,
      ),
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => rows[0]),
    );

/** A timestamp as Postgres prints `clock_timestamp()::text`; anything else is never sent. */
const timestampShape = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/;

/**
 * Slack answered that the bot is in the link's channel (a join, an
 * invite, or `already_in_channel`), for a check that started at
 * `startedAt`: the channel's row says so, unless something wrote it after
 * that start, and the bot is no longer taken out; the link's try is noted
 * with no failure, for its activation. Nothing is written for a check
 * that started before the bot's current approval: its answer is about an
 * earlier bot. In one transaction: the Slack lock, the channel row, the
 * link row. Answers whether the Channels tab shows something else.
 */
export const markSlackBotJoined = (input: {
  readonly workspaceId: string;
  readonly linkId: string;
  readonly activation: string;
  readonly slackChannelId: string;
  readonly startedAt: string;
}): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (
      !uuidShape.test(input.workspaceId) ||
      !uuidShape.test(input.linkId) ||
      !uuidShape.test(input.activation) ||
      !isSlackIdShape(input.slackChannelId) ||
      !timestampShape.test(input.startedAt)
    ) {
      return false;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockSlackOf(tx, input.workspaceId);
        const approval = yield* currentApproval(tx, input.workspaceId, input.startedAt);
        if (approval === undefined) {
          return false;
        }
        const channel = yield* tx
          .update(slackChannels)
          .set({ botMember: true, botMemberMarkedAt: sql`now()`, botRemovedAt: null })
          .where(
            and(
              eq(slackChannels.workspaceId, input.workspaceId),
              eq(slackChannels.slackChannelId, input.slackChannelId),
              markedBefore(input.startedAt),
              // Only where the tab shows something else: not in under this
              // approval, or taken out.
              sql`(not ${inUnder(approval.approvedAt)} or ${slackChannels.botRemovedAt} is not null)`,
            ),
          )
          .returning({ id: slackChannels.id })
          .pipe(Effect.mapError(toDatabaseError));
        const link = yield* noteTry(tx, input, null);
        return channel.length > 0 || link.changed;
      }),
    );
  }).pipe(Effect.withSpan("markSlackBotJoined"));

/**
 * Slack answered a call of the bot in the channel (a post, or a read for
 * Zeke) `not_in_channel`, for a call that started at `startedAt`: the
 * channel's row says the bot is not in it, unless something wrote it
 * after that start, and only while `botUserId` is still the workspace's
 * ready bot under the approval the call counted under. Not a removal
 * (`bot_removed_at` stays as it is): nobody is known to have taken it
 * out, so a public channel may be joined again. In one transaction: the
 * Slack lock, then the channel row. Answers whether the Channels tab
 * shows something else.
 */
export const markSlackBotNotInChannel = (input: {
  readonly workspaceId: string;
  readonly slackChannelId: string;
  readonly botUserId: string;
  readonly startedAt: string;
}): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (
      !uuidShape.test(input.workspaceId) ||
      !isSlackIdShape(input.slackChannelId) ||
      !isSlackIdShape(input.botUserId) ||
      !timestampShape.test(input.startedAt)
    ) {
      return false;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockSlackOf(tx, input.workspaceId);
        const approval = yield* currentApproval(
          tx,
          input.workspaceId,
          input.startedAt,
          input.botUserId,
        );
        if (approval === undefined) {
          return false;
        }
        const channel = yield* tx
          .update(slackChannels)
          .set({ botMember: false, botMemberMarkedAt: sql`now()` })
          .where(
            and(
              eq(slackChannels.workspaceId, input.workspaceId),
              eq(slackChannels.slackChannelId, input.slackChannelId),
              eq(slackChannels.slackTeamId, approval.teamId),
              markedBefore(input.startedAt),
              inUnder(approval.approvedAt),
            ),
          )
          .returning({ id: slackChannels.id })
          .pipe(Effect.mapError(toDatabaseError));
        return channel.length > 0;
      }),
    );
  }).pipe(Effect.withSpan("markSlackBotNotInChannel"));

/**
 * A try of the link's activation got no answer (Slack out of reach, or no
 * token to call with): only when is noted, keeping the last failure, so
 * the sweep takes the least recently tried first and a link that keeps
 * failing never starves the others. Neither a failure the tab shows nor a
 * removal: a later join is tried as before. One statement on the link row.
 */
export const markSlackBotTried = (input: {
  readonly workspaceId: string;
  readonly linkId: string;
  readonly activation: string;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (
      !uuidShape.test(input.workspaceId) ||
      !uuidShape.test(input.linkId) ||
      !uuidShape.test(input.activation)
    ) {
      return;
    }
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackLinks)
      .set({
        botJoinTriedAt: sql`now()`,
        // A failure from before the bot's current approval is no failure of it.
        botJoinFailure: sql`case when ${slackLinks.botJoinTriedAt} >= (select ${slackWorkspaces.botApprovedAt} from ${slackWorkspaces} where ${slackWorkspaces.workspaceId} = ${slackLinks.workspaceId}) then ${slackLinks.botJoinFailure} end`,
      })
      .where(
        and(
          eq(slackLinks.id, input.linkId),
          eq(slackLinks.workspaceId, input.workspaceId),
          eq(slackLinks.activation, input.activation),
          eq(slackLinks.status, "active"),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("markSlackBotTried"));

/**
 * The try of the link's activation did not put the bot in: `failure`
 * says why. One statement on the link row. Answers whether the failure
 * is another than before (the Channels tab shows something else).
 */
export const markSlackBotJoinFailed = (input: {
  readonly workspaceId: string;
  readonly linkId: string;
  readonly activation: string;
  readonly failure: SlackBotJoinFailure;
}): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (
      !uuidShape.test(input.workspaceId) ||
      !uuidShape.test(input.linkId) ||
      !uuidShape.test(input.activation)
    ) {
      return false;
    }
    const drizzle = drizzleOf(yield* Database);
    const noted = yield* noteTry(drizzle, input, input.failure);
    return noted.changed;
  }).pipe(Effect.withSpan("markSlackBotJoinFailed"));

/**
 * Notes a try on the link row, for its activation while it is active:
 * when, and `failure` (`null`: the bot went in). One statement; answers
 * whether the failure is another than before.
 */
const noteTry = (
  db: Pick<Transaction, "execute">,
  input: { readonly workspaceId: string; readonly linkId: string; readonly activation: string },
  failure: SlackBotJoinFailure | null,
) =>
  db
    .execute<{ before: string | null }>(
      sql`update ${slackLinks} set bot_join_tried_at = now(), bot_join_failure = ${failure}
        from (select id, bot_join_failure as before from ${slackLinks}
          where id = ${input.linkId}::uuid) as earlier
        where ${slackLinks.id} = earlier.id
          and ${slackLinks.workspaceId} = ${input.workspaceId}::uuid
          and ${slackLinks.activation} = ${input.activation}::uuid
          and ${slackLinks.status} = 'active'
        returning earlier.before`,
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((result) => {
        const row = result.rows[0];
        return { changed: row !== undefined && row.before !== failure };
      }),
    );

/**
 * The bot's own channels as Slack listed them (`users.conversations` with
 * its token), read from `startedAt`: the connected team's rows listed say
 * the bot is in them (no longer taken out); with the whole list
 * (`complete`), the rows it was in and that are not listed say it is
 * not, and, where Zeke saw it in under the current approval, that it was
 * taken out (a leave Zeke never heard). A row
 * written after `startedAt` keeps what it says. Only while
 * `botUserId` is still the workspace's ready bot, and only for a read that
 * started at or after its current approval. The Slack lock, then the
 * channel rows. Answers whether anything changed.
 */
export const saveSlackBotChannels = (input: {
  readonly workspaceId: string;
  readonly botUserId: string;
  readonly startedAt: string;
  readonly slackChannelIds: ReadonlyArray<string>;
  readonly complete: boolean;
}): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (
      !uuidShape.test(input.workspaceId) ||
      !isSlackIdShape(input.botUserId) ||
      !timestampShape.test(input.startedAt)
    ) {
      return false;
    }
    const listed = input.slackChannelIds.filter(isSlackIdShape);
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockSlackOf(tx, input.workspaceId);
        // A read that started before the current approval is about an earlier bot.
        const workspace = yield* currentApproval(
          tx,
          input.workspaceId,
          input.startedAt,
          input.botUserId,
        );
        if (workspace === undefined) {
          return false;
        }
        const ofTeam = and(
          eq(slackChannels.workspaceId, input.workspaceId),
          eq(slackChannels.slackTeamId, workspace.teamId),
          isNamedSlackChannel,
          markedBefore(input.startedAt),
        );
        // In it under the current approval (`botInNow`, for this one row).
        const inNow = inUnder(workspace.approvedAt);
        const joined =
          listed.length === 0
            ? []
            : yield* tx
                .update(slackChannels)
                .set({ botMember: true, botMemberMarkedAt: sql`now()`, botRemovedAt: null })
                .where(
                  and(
                    ofTeam,
                    inArray(slackChannels.slackChannelId, listed),
                    sql`(not ${inNow} or ${slackChannels.botRemovedAt} is not null)`,
                  ),
                )
                .returning({ id: slackChannels.id })
                .pipe(Effect.mapError(toDatabaseError));
        // Not listed: out. Taken out only where Zeke saw it in under the
        // current approval; a membership from an earlier one is no removal.
        const left = !input.complete
          ? []
          : yield* tx
              .update(slackChannels)
              .set({
                botMember: false,
                botMemberMarkedAt: sql`now()`,
                botRemovedAt: sql`case when ${inNow} then coalesce(${slackChannels.botRemovedAt}, now()) else ${slackChannels.botRemovedAt} end`,
              })
              .where(
                and(
                  ofTeam,
                  eq(slackChannels.botMember, true),
                  listed.length === 0
                    ? undefined
                    : notInArray(slackChannels.slackChannelId, listed),
                ),
              )
              .returning({ id: slackChannels.id })
              .pipe(Effect.mapError(toDatabaseError));
        return joined.length > 0 || left.length > 0;
      }),
    );
  }).pipe(Effect.withSpan("saveSlackBotChannels"));

/**
 * Whether `member` may invite the bot to the private Slack channel
 * `slackChannelId` with their own token: their connected account of the
 * connected Slack workspace is in it (as Zeke last read), with a scope
 * that invites (`grantsBotInvites`). Read without a lock: Slack answers
 * the invite itself.
 */
export const canInviteSlackBot = (
  member: WorkspaceMember,
  slackChannelId: string,
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!isSlackIdShape(slackChannelId)) {
      return false;
    }
    const drizzle = drizzleOf(yield* Database);
    const [own] = yield* drizzle
      .select({ scopes: slackAccounts.scopes })
      .from(slackAccounts)
      .innerJoin(
        slackWorkspaces,
        and(
          eq(slackWorkspaces.workspaceId, slackAccounts.workspaceId),
          eq(slackWorkspaces.status, "connected"),
          eq(slackWorkspaces.slackTeamId, slackAccounts.slackTeamId),
        ),
      )
      .innerJoin(
        slackChannelMembers,
        and(
          eq(slackChannelMembers.workspaceId, slackAccounts.workspaceId),
          eq(slackChannelMembers.slackChannelId, slackChannelId),
          eq(slackChannelMembers.slackUserId, slackAccounts.slackUserId),
        ),
      )
      .where(
        and(
          eq(slackAccounts.workspaceId, member.workspaceId),
          eq(slackAccounts.userId, member.userId),
          eq(slackAccounts.status, "connected"),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return own !== undefined && grantsBotInvites(own.scopes);
  }).pipe(Effect.withSpan("canInviteSlackBot"));
