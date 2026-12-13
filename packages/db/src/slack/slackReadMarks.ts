import { and, eq, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  toDatabaseError,
} from "../Database.ts";
import {
  channelMembers,
  isMainListRow,
  isNotDeleted,
  messages,
  slackAccounts,
  slackReadMarks,
  workspaceMembers,
} from "../schema.ts";
import type { EncryptedSlackToken } from "./slackConnections.ts";
import { isSlackTs, isSlackTsAfter } from "./slackMessages.ts";
import { activeMember, uuidShape } from "../workspaces.ts";

/**
 * Read marks, Zeke to Slack (`slack_read_marks`): when a person's read
 * position in a channel synced with Slack moves (`markChannelRead`), the
 * live queue's consumer (`slackReadMarks.ts` in `apps/server`) marks the
 * Slack channel read as them with `conversations.mark`, up to the newest
 * Slack message they read in Zeke.
 *
 * - The mark route adds nothing but its one statement's answer
 *   (`slackReadMark`: the position moved and the channel may need a
 *   mark) and, when it says so, one queue message of ids
 *   (workspace, channel, person). Everything else happens here, on the
 *   queue.
 * - One call per person and channel per `slackReadMarkSpacingSeconds`:
 *   {@link claimSlackReadMark} keeps one queue message promised per row
 *   (`due_at`), and every other message for that row while one is promised
 *   is dropped; the promised one reads the position as it is when it runs,
 *   so the newest read wins. The first mark after a quiet time waits
 *   `slackReadMarkDelaySeconds`, as Slack asks.
 * - What is marked ({@link readSlackReadMarkFacts}): the newest top-level
 *   Slack message at or below the person's read position (a reply also sent
 *   to the channel counts as read and as unread, but is never the target:
 *   `conversations.mark` documents a message's `ts`, and Slack's documents
 *   never say a reply's works for the channel's cursor), among the main-list
 *   messages of the channel that the map holds for its link (so only
 *   messages that exist in Slack; copied history counts) and that are not
 *   deleted, and strictly before every such message past the position: a
 *   message Slack has at an earlier `ts` that Zeke numbered later (it
 *   arrived late) is never marked read for someone who did not read it. Both
 *   sides look at `slackReadMarkWindow` rows at most, and a full window past
 *   the position marks nothing (an earlier unread message may lie beyond
 *   it).
 * - Nothing is marked while a Slack message event of that channel at or
 *   before the target waits in `slack_inbox` (`queued`: held for the
 *   link's boundary or a thread, or retried): Zeke has not stored it, so
 *   the person has not read it. Read through the partial
 *   `slack_inbox_due_idx` (the queued rows) on the consumer only, never
 *   on the mark route; the next read after it lands marks. A queued
 *   event whose `ts` does not read holds the channel's marks until it is
 *   given up (`failed`).
 * - Never backwards: nothing at or before `marked_ts` (what Zeke set, or
 *   found Slack already at, as that Slack user) is ever sent again, and
 *   the consumer reads Slack's own cursor first.
 * - Only as the person: the mark goes with their own connected account's
 *   token, for their own position, and only while the channel is synced
 *   (an active link of a connected workspace, its Slack channel not
 *   closed, not a private Slack channel linked to a public Zeke channel)
 *   and they are still an active member in the channel.
 * - `missing_scope` turns read marks off for that account
 *   ({@link refuseSlackReadMarks}, `read_marks_refused_at`) until the
 *   person connects again.
 *
 * Exceptions to design decision 1, acting only on our own rows: every step
 * here starts from the ids of one queue message our own route sent (or the
 * sweep, from our own rows), acts for nobody, and reads the person's
 * membership and account from our rows again.
 *
 * Lock order: a claim locks the person's `channel_members` row (key share)
 * before its `slack_read_marks` row, the order in which leaving the
 * channel deletes it (the foreign key's cascade). Every other write here
 * is one statement on one row.
 *
 * Nothing here logs, or puts in an error, a name, a `ts` or an id.
 */

/** One person in one channel, as a queue message names them. */
export interface SlackReadMarkKey {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly userId: string;
}

/** What a queue message for a read mark does now. */
export type SlackReadMarkClaim =
  /** Mark now: this message holds the row. */
  | { readonly kind: "run" }
  /** Come back in `seconds`: this message is the one promised for the row. */
  | { readonly kind: "wait"; readonly seconds: number }
  /** Another message is promised for the row: drop this one. */
  | { readonly kind: "coalesced" }
  /** The person is no longer in the channel: nothing to do. */
  | { readonly kind: "gone" };

/**
 * How many main-list rows on each side of the read position the target is
 * looked for in. Nearly every message of a synced channel is in Slack, so
 * the newest one read is close; the bound keeps a mark's read small
 * whatever the channel holds.
 */
export const slackReadMarkWindow = 200;

/** How long a promised mark's queue message may be late before the sweep sends it again. */
const lostAfterMinutes = 10;

/**
 * A promised message that arrives up to this many seconds before its
 * time (the queue's clock and Postgres' may differ) is still the promised
 * one: it waits, and is never dropped as another.
 */
const earlyToleranceSeconds = 2;

const validKey = (key: SlackReadMarkKey) =>
  uuidShape.test(key.workspaceId) && uuidShape.test(key.channelId) && key.userId.length > 0;

/**
 * Decides what a queue message for `key` does, in one transaction: the
 * person's `channel_members` row first (key share; none means they left),
 * then the read mark's row (for update):
 *
 * - no row yet: a mark is promised `delaySeconds` from now (this message);
 * - a mark promised later than now: another message holds it, drop this;
 * - a promised mark due now (this message, or the lost one's place): wait
 *   until `spacingSeconds` after the last call (and any `hold_until`), or
 *   run;
 * - nothing promised: promise one, `delaySeconds` from now and at least
 *   `spacingSeconds` after the last call.
 */
export const claimSlackReadMark = (
  key: SlackReadMarkKey,
  timing: { readonly delaySeconds: number; readonly spacingSeconds: number },
): Effect.Effect<SlackReadMarkClaim, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!validKey(key)) {
      return { kind: "gone" } as const;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const [member] = yield* tx
          .select({ userId: channelMembers.userId })
          .from(channelMembers)
          .where(
            and(
              eq(channelMembers.channelId, key.channelId),
              eq(channelMembers.userId, key.userId),
              eq(channelMembers.workspaceId, key.workspaceId),
            ),
          )
          .for("key share")
          .pipe(Effect.mapError(toDatabaseError));
        if (member === undefined) {
          return { kind: "gone" } as const;
        }
        const [row] = yield* tx
          .select({
            dueIn: sql<
              number | null
            >`extract(epoch from (${slackReadMarks.dueAt} - now()))::float8`.mapWith(
              (value: unknown) => (value === null ? null : Number(value)),
            ),
            // `greatest` skips a null: the spacing, or a hold, or both.
            nextCallIn: sql<number>`coalesce(extract(epoch from (greatest(
              ${slackReadMarks.markedAt} + make_interval(secs => ${timing.spacingSeconds}),
              ${slackReadMarks.holdUntil}) - now())), 0)::float8`.mapWith(Number),
          })
          .from(slackReadMarks)
          .where(
            and(eq(slackReadMarks.channelId, key.channelId), eq(slackReadMarks.userId, key.userId)),
          )
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        const promise = (seconds: number) =>
          Effect.gen(function* () {
            const wait = Math.max(Math.ceil(seconds), 1);
            yield* tx
              .insert(slackReadMarks)
              .values({
                workspaceId: key.workspaceId,
                channelId: key.channelId,
                userId: key.userId,
                dueAt: sql`now() + make_interval(secs => ${wait})`,
              })
              .onConflictDoUpdate({
                target: [slackReadMarks.channelId, slackReadMarks.userId],
                set: { dueAt: sql`now() + make_interval(secs => ${wait})` },
              })
              .pipe(Effect.mapError(toDatabaseError));
            return { kind: "wait", seconds: wait } as const;
          });
        if (row === undefined) {
          return yield* promise(timing.delaySeconds);
        }
        if (row.dueIn !== null && row.dueIn > earlyToleranceSeconds) {
          return { kind: "coalesced" } as const;
        }
        if (row.dueIn !== null && row.dueIn > 0) {
          return yield* promise(row.dueIn);
        }
        if (row.dueIn !== null && row.nextCallIn <= 0) {
          yield* tx
            .update(slackReadMarks)
            .set({ dueAt: null })
            .where(
              and(
                eq(slackReadMarks.channelId, key.channelId),
                eq(slackReadMarks.userId, key.userId),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
          return { kind: "run" } as const;
        }
        if (row.dueIn !== null) {
          // This message is the promised one, early for the spacing: it waits it out.
          return yield* promise(row.nextCallIn);
        }
        // Nothing promised: this message is promised for the next mark.
        return yield* promise(Math.max(timing.delaySeconds, row.nextCallIn));
      }),
    );
  }).pipe(Effect.withSpan("claimSlackReadMark"));

/** What a read mark needs, read together when it runs. */
export interface SlackReadMarkFacts {
  /** The synced link's Slack channel, or `null` when the channel is not synced now. */
  readonly slackChannelId: string | null;
  /** Whether the synced Slack channel is a DM (`im` or `mpim`) rather than a named channel. */
  readonly isDm: boolean;
  /** The person's own connected account there, or `null` for none. */
  readonly account: {
    readonly slackUserId: string;
    readonly scopes: string;
    /** Slack answered `missing_scope` to a channel read mark with it. */
    readonly refused: boolean;
    /** Slack answered `missing_scope` to a DM read mark with it. */
    readonly dmRefused: boolean;
    readonly token: EncryptedSlackToken;
  } | null;
  /** The Slack `ts` to mark, or `null` for none (see the top of this file). */
  readonly targetTs: string | null;
  /** The newest `ts` Zeke set or found for that Slack user, or `null`. */
  readonly markedTs: string | null;
}

/**
 * The facts of a read mark for `key` as our rows hold them now, in one
 * statement: the person's read position (only while they are an active
 * member in the channel; `undefined` otherwise), the synced link of the
 * channel and their own account there, the `ts` to mark (the top of this
 * file says which, through `messages_main_list_idx` and the map's unique
 * index on the message, at most {@link slackReadMarkWindow} rows a side),
 * and what was marked before.
 */
export const readSlackReadMarkFacts = (
  key: SlackReadMarkKey,
): Effect.Effect<SlackReadMarkFacts | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!validKey(key)) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    const window = sql.raw(String(slackReadMarkWindow));
    const [row] = yield* drizzle
      .execute<{
        readonly slack_channel_id: string | null;
        readonly is_dm: boolean | null;
        readonly slack_user_id: string | null;
        readonly scopes: string | null;
        readonly refused: boolean | null;
        readonly dm_refused: boolean | null;
        readonly token_ciphertext: Uint8Array | null;
        readonly token_iv: Uint8Array | null;
        readonly token_key_version: number | null;
        readonly target_ts: string | null;
        readonly marked_ts: string | null;
        readonly marked_slack_user_id: string | null;
      }>(
        sql`with person as (
            select ${channelMembers.lastReadSequence} as position
            from ${channelMembers}
            join ${workspaceMembers}
              on ${workspaceMembers.workspaceId} = ${channelMembers.workspaceId}
                and ${workspaceMembers.userId} = ${channelMembers.userId}
                and ${activeMember}
            where ${channelMembers.channelId} = ${key.channelId}::uuid
              and ${channelMembers.userId} = ${key.userId}
              and ${channelMembers.workspaceId} = ${key.workspaceId}::uuid
          ),
          synced as (
            select link.slack_channel_id,
              slack_channel.kind <> 'channel' as is_dm,
              account.slack_user_id, account.scopes,
              account.read_marks_refused_at is not null as refused,
              account.dm_read_marks_refused_at is not null as dm_refused,
              account.token_ciphertext, account.token_iv, account.token_key_version
            from slack_links as link
            join slack_workspaces as connected
              on connected.workspace_id = link.workspace_id and connected.status = 'connected'
            join slack_channels as slack_channel
              on slack_channel.workspace_id = link.workspace_id
                and slack_channel.slack_channel_id = link.slack_channel_id
                and not slack_channel.gone and not slack_channel.is_deleted
                and not slack_channel.is_archived
            join channels as channel
              on channel.id = link.channel_id and channel.workspace_id = link.workspace_id
            left join slack_accounts as account
              on account.workspace_id = link.workspace_id
                and account.user_id = ${key.userId}
                and account.status = 'connected'
                and account.slack_team_id = connected.slack_team_id
                and account.token_ciphertext is not null
            left join slack_dm_syncs as dm_sync
              on dm_sync.workspace_id = link.workspace_id
                and dm_sync.user_id = ${key.userId}
                and dm_sync.state = 'active'
            left join slack_dm_sync_links as dm_sync_link
              on dm_sync_link.workspace_id = link.workspace_id
                and dm_sync_link.user_id = ${key.userId}
                and dm_sync_link.link_id = link.id
                and dm_sync_link.state = 'active'
            where link.channel_id = ${key.channelId}::uuid
              and link.workspace_id = ${key.workspaceId}::uuid
              and link.status = 'active'
              and (slack_channel.kind = 'channel' or (connected.allow_dm_sync and dm_sync.user_id is not null and dm_sync_link.link_id is not null))
              and not (slack_channel.is_private and channel.visibility = 'public')
          ),
          read_rows as (
            select ${messages.id} as id, ${messages.parentMessageId} is null as top_level
            from ${messages}, person
            where ${messages.channelId} = ${key.channelId}::uuid
              and ${isMainListRow}
              and ${messages.sequence} <= person.position
              and ${isNotDeleted}
            order by ${messages.sequence} desc
            limit ${window}
          ),
          unread_rows as (
            select ${messages.id} as id from ${messages}, person
            where ${messages.channelId} = ${key.channelId}::uuid
              and ${isMainListRow}
              and ${messages.sequence} > person.position
              and ${isNotDeleted}
            order by ${messages.sequence} asc
            limit ${window}
          ),
          first_unread as (
            select min(mapped.slack_ts::numeric) as ts
            from unread_rows
            join slack_messages as mapped on mapped.message_id = unread_rows.id
            join synced on mapped.slack_channel_id = synced.slack_channel_id
            where mapped.channel_id = ${key.channelId}::uuid
          ),
          target as (
            select mapped.slack_ts
            from read_rows
            join slack_messages as mapped on mapped.message_id = read_rows.id
            join synced on mapped.slack_channel_id = synced.slack_channel_id
            where mapped.channel_id = ${key.channelId}::uuid
              and read_rows.top_level
              and ((select ts from first_unread) is null
                or mapped.slack_ts::numeric < (select ts from first_unread))
              -- A full window past the position may hide an earlier unread one.
              and (select count(*) from unread_rows) < ${window}
            order by mapped.slack_ts::numeric desc
            limit 1
          ),
          held as (
            select 1 from slack_inbox as held_row, target, synced
            where held_row.workspace_id = ${key.workspaceId}::uuid
              and held_row.state = 'queued'
              and held_row.event_type = 'message'
              and held_row.payload -> 'event' ->> 'channel' = synced.slack_channel_id
              and case when held_row.payload -> 'event' ->> 'ts' ~ '^[0-9]{1,12}[.][0-9]{1,9}$'
                then (held_row.payload -> 'event' ->> 'ts')::numeric <= target.slack_ts::numeric
                else true end
            limit 1
          )
          select synced.slack_channel_id, synced.is_dm, synced.slack_user_id, synced.scopes,
            synced.refused, synced.dm_refused,
            synced.token_ciphertext, synced.token_iv, synced.token_key_version,
            case when exists (select 1 from held) then null
              else (select slack_ts from target) end as target_ts,
            mark.marked_ts, mark.slack_user_id as marked_slack_user_id
          from person
          left join synced on true
          left join slack_read_marks as mark
            on mark.channel_id = ${key.channelId}::uuid and mark.user_id = ${key.userId}`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return undefined;
    }
    const account =
      row.slack_user_id === null ||
      row.scopes === null ||
      row.token_ciphertext === null ||
      row.token_iv === null ||
      row.token_key_version === null
        ? null
        : {
            slackUserId: row.slack_user_id,
            scopes: row.scopes,
            refused: row.refused === true,
            dmRefused: row.dm_refused === true,
            token: {
              ciphertext: row.token_ciphertext,
              iv: row.token_iv,
              keyVersion: row.token_key_version,
            },
          };
    return {
      slackChannelId: row.slack_channel_id,
      isDm: row.is_dm === true,
      account,
      targetTs: row.target_ts !== null && isSlackTs(row.target_ts) ? row.target_ts : null,
      // What was marked as another Slack user says nothing about this one.
      markedTs:
        account !== null &&
        row.marked_slack_user_id === account.slackUserId &&
        row.marked_ts !== null &&
        isSlackTs(row.marked_ts)
          ? row.marked_ts
          : null,
    };
  }).pipe(Effect.withSpan("readSlackReadMarkFacts"));

/**
 * Slack's cursor is at `ts` for `slackUserId` (Zeke just set it, or found
 * Slack already there): kept as `marked_ts` unless one later is kept for
 * that same Slack user, and `marked_at` moves when a call went (`called`).
 * One statement by the primary key; nothing for a row the person's leaving
 * deleted meanwhile.
 */
export const saveSlackReadMark = (
  key: SlackReadMarkKey,
  input: { readonly slackUserId: string; readonly ts: string; readonly called: boolean },
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!validKey(key) || !isSlackTs(input.ts)) {
      return;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ slackUserId: slackReadMarks.slackUserId, markedTs: slackReadMarks.markedTs })
      .from(slackReadMarks)
      .where(
        and(eq(slackReadMarks.channelId, key.channelId), eq(slackReadMarks.userId, key.userId)),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const keepsOlder =
      row !== undefined &&
      row.slackUserId === input.slackUserId &&
      row.markedTs !== null &&
      !isSlackTsAfter(input.ts, row.markedTs);
    yield* drizzle
      .update(slackReadMarks)
      .set({
        slackUserId: input.slackUserId,
        ...(keepsOlder ? {} : { markedTs: input.ts }),
        ...(input.called ? { markedAt: sql`now()` } : {}),
      })
      .where(
        and(
          eq(slackReadMarks.channelId, key.channelId),
          eq(slackReadMarks.userId, key.userId),
          eq(slackReadMarks.workspaceId, key.workspaceId),
          // Only over what was read above: a later mark saved meanwhile stays.
          row === undefined || row.markedTs === null
            ? sql`${slackReadMarks.markedTs} is null`
            : eq(slackReadMarks.markedTs, row.markedTs),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("saveSlackReadMark"));

/**
 * The mark could not go now (Slack's pause, a 429, Slack out of reach):
 * this message is promised again in `seconds`. One statement by the
 * primary key.
 */
export const postponeSlackReadMark = (
  key: SlackReadMarkKey,
  seconds: number,
): Effect.Effect<number, DatabaseError, Database> =>
  Effect.gen(function* () {
    const wait = Math.min(Math.max(Math.ceil(seconds), 1), 60 * 60);
    if (!validKey(key)) {
      return wait;
    }
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackReadMarks)
      .set({ dueAt: sql`now() + make_interval(secs => ${wait})` })
      .where(
        and(eq(slackReadMarks.channelId, key.channelId), eq(slackReadMarks.userId, key.userId)),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return wait;
  }).pipe(Effect.withSpan("postponeSlackReadMark"));

/**
 * Ends this mark and holds the person and channel `seconds` (the person
 * is not in the Slack channel): nothing is promised, so nothing runs
 * until their next read, which waits out the hold. One statement by the
 * primary key.
 */
export const holdSlackReadMark = (
  key: SlackReadMarkKey,
  seconds: number,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!validKey(key)) {
      return;
    }
    const wait = Math.min(Math.max(Math.ceil(seconds), 1), 24 * 60 * 60);
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackReadMarks)
      .set({ dueAt: null, holdUntil: sql`now() + make_interval(secs => ${wait})` })
      .where(
        and(eq(slackReadMarks.channelId, key.channelId), eq(slackReadMarks.userId, key.userId)),
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("holdSlackReadMark"));

/**
 * Slack answered `missing_scope` to a mark with the account of `key`'s
 * person as Slack user `slackUserId`: turns channel read marks (or DM read
 * marks when `isDm` is true, leaving channel read marks untouched) off for
 * that account until the person connects again (the finish clears it).
 * Answers whether it changed, for the room to be told. One statement by the
 * primary key.
 */
export const refuseSlackReadMarks = (
  key: SlackReadMarkKey,
  slackUserId: string,
  options: { readonly isDm?: boolean } = {},
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!validKey(key)) {
      return false;
    }
    const drizzle = drizzleOf(yield* Database);
    const isDm = options.isDm === true;
    const rows = yield* drizzle
      .update(slackAccounts)
      .set(isDm ? { dmReadMarksRefusedAt: sql`now()` } : { readMarksRefusedAt: sql`now()` })
      .where(
        and(
          eq(slackAccounts.workspaceId, key.workspaceId),
          eq(slackAccounts.userId, key.userId),
          eq(slackAccounts.slackUserId, slackUserId),
          eq(slackAccounts.status, "connected"),
          isDm
            ? sql`${slackAccounts.dmReadMarksRefusedAt} is null`
            : sql`${slackAccounts.readMarksRefusedAt} is null`,
        ),
      )
      .returning({ userId: slackAccounts.userId })
      .pipe(Effect.mapError(toDatabaseError));
    return rows.length > 0;
  }).pipe(Effect.withSpan("refuseSlackReadMarks"));

/**
 * The hourly sweep: marks promised more than {@link lostAfterMinutes} ago
 * whose queue message never came (lost, or dropped after the queue's
 * retries), at most `limit`, for the queue to get them again. Through
 * `slack_read_marks_due_idx`.
 */
export const listLostSlackReadMarks = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<ReadonlyArray<SlackReadMarkKey>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select({
        workspaceId: slackReadMarks.workspaceId,
        channelId: slackReadMarks.channelId,
        userId: slackReadMarks.userId,
      })
      .from(slackReadMarks)
      .where(
        and(
          isNotNull(slackReadMarks.dueAt),
          lt(slackReadMarks.dueAt, sql`now() - make_interval(mins => ${lostAfterMinutes})`),
          input.onlyWorkspaceIds === undefined
            ? undefined
            : inArray(
                slackReadMarks.workspaceId,
                input.onlyWorkspaceIds.filter((id) => uuidShape.test(id)),
              ),
        ),
      )
      .orderBy(slackReadMarks.dueAt)
      .limit(input.limit)
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("listLostSlackReadMarks"));
