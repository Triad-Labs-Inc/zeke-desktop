import { and, eq, inArray, isNotNull, isNull, type SQL, sql } from "drizzle-orm";
import { Clock, Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { historyBand, tsMicros } from "./historyBand.ts";
import { channels, messagePositionBackfills, messages, slackHistoryCopies } from "./schema.ts";
import { uuidShape } from "./workspaces.ts";

/**
 * A message's `position`: its place in its channel by time, a whole number
 * fixed once written and never changed. `sequence` stays the send counter
 * that the history band, read positions, unread counts, mentions, thread
 * summaries and notifications go by; positions are for an app that draws a
 * channel's messages in time order, with Slack's copied history among
 * Zeke's own messages. Nothing reads them yet.
 *
 * Two kinds of rows, which never share a number:
 *
 * - Zeke's rows (a send, a Slack live message, a history line, the band's
 *   top row, a copied reply after a link's boundary) take the next odd
 *   position under the channel's lock ({@link nextLivePositions},
 *   {@link livePositionSql}): `greatest(2 * now_µs + 1, m + 2 - mod(m + 1, 2))`,
 *   where `m` is the channel's largest position (0 for none), read from the
 *   end of the `(channel_id, position)` unique index. The `greatest` is the
 *   clamp against clock skew: a clock that goes back never gives a position
 *   below one already written, so Zeke's rows rise in sequence order.
 * - A message copied from Slack's history at or before its link's boundary
 *   takes an even position by its Slack `ts`, held below the link's place
 *   (the copy's `top_position`): `least(2 * ts_µs, top_position - 1)`. A
 *   slot already taken steps down by 2 to the next free even one
 *   ({@link copiedPositions}), one indexed select a round, never a failure.
 *
 * The clock is Effect's `Clock`, the Worker's, which a test replaces; a
 * Worker's clock moves only between its I/O, which the clamp also covers.
 *
 * A channel writes positions only once it is `positions_ready`, which each
 * writer reads in the statement that locks the channel row (`lockChannel`,
 * `lockLinkedWithAuthors`), so it cannot change before the write commits.
 * Every channel made since positions came is ready from its insert; an
 * older one waits for the backfill ({@link backfillMessagePositions}).
 *
 * A position is at most about 2 × 1.8e15 (twice the microseconds since
 * 1970, for centuries), inside the integers JavaScript holds exactly.
 * Wherever one crosses into JavaScript it is checked
 * ({@link checkedPosition}): past `Number.MAX_SAFE_INTEGER` the write dies
 * and rolls back, never stores a number an app would round.
 */

/** Postgres' error, rolled back: a position past the integers JavaScript holds exactly. */
const unsafePosition = (value: string | number | bigint) =>
  Effect.die(new Error(`A position left JavaScript's exact integers: ${String(value)}.`));

/** Whether `value` is a position JavaScript holds exactly: a whole number from 1 to 2^53 - 1. */
export const isSafePosition = (value: bigint) =>
  value >= 1n && value <= BigInt(Number.MAX_SAFE_INTEGER);

/**
 * A position as JavaScript reads it, checked: from Postgres' text or
 * `bigint`, or a number Drizzle already converted (one past 2^53 is not a
 * safe integer, however it rounded). Dies on any other.
 */
export const checkedPosition = (value: string | number | bigint): Effect.Effect<number> => {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 1
      ? Effect.succeed(value)
      : unsafePosition(value);
  }
  let big: bigint;
  try {
    big = typeof value === "bigint" ? value : BigInt(value);
  } catch {
    return unsafePosition(value);
  }
  return isSafePosition(big) ? Effect.succeed(Number(big)) : unsafePosition(value);
};

/** Now, in microseconds, by Effect's `Clock`. */
const nowMicros = Clock.currentTimeNanos.pipe(Effect.map((nanos) => nanos / 1000n));

/** The first odd position after `largest` (0 for none), clamped to `now` (see the top). */
const firstLive = (largest: bigint, now: bigint) => {
  const byClock = 2n * now + 1n;
  const afterLargest = largest + 2n - ((largest + 1n) % 2n);
  return byClock > afterLargest ? byClock : afterLargest;
};

/**
 * The channel's largest position as text, `null` for none: one row from
 * the end of the `(channel_id, position)` unique index. Exported for the
 * plan test.
 */
export const largestPositionStatement = (scope: {
  readonly workspaceId: string;
  readonly channelId: string;
}) =>
  sql`select max(${messages.position})::text as largest from ${messages}
    where ${messages.workspaceId} = ${scope.workspaceId}::uuid
      and ${messages.channelId} = ${scope.channelId}::uuid`;

const largestPositionOf = (
  tx: Transaction,
  scope: { readonly workspaceId: string; readonly channelId: string },
) =>
  tx.execute<{ readonly largest: string | null }>(largestPositionStatement(scope), "objects").pipe(
    Effect.mapError(toDatabaseError),
    Effect.map(([row]) => BigInt(row?.largest ?? "0")),
  );

/**
 * The next `count` positions of Zeke's rows in the channel, in order, for
 * rows written one after another in this transaction (a step's copied
 * replies after the boundary, the band's top row). Call it only under the
 * channel's lock, in a channel that is `positions_ready`. One statement.
 */
export const nextLivePositions = (
  tx: Transaction,
  scope: { readonly workspaceId: string; readonly channelId: string },
  count: number,
): Effect.Effect<ReadonlyArray<number>, DatabaseError> =>
  Effect.gen(function* () {
    if (count === 0) {
      return [];
    }
    const largest = yield* largestPositionOf(tx, scope);
    const first = firstLive(largest, yield* nowMicros);
    const positions: Array<number> = [];
    for (let index = 0n; index < BigInt(count); index += 1n) {
      positions.push(yield* checkedPosition(first + 2n * index));
    }
    return positions;
  });

/** {@link nextLivePositions} for one row. */
export const nextLivePosition = (
  tx: Transaction,
  scope: { readonly workspaceId: string; readonly channelId: string },
) =>
  nextLivePositions(tx, scope, 1).pipe(
    Effect.flatMap(([position]) =>
      position === undefined
        ? Effect.die(new Error("One position asked for, none given."))
        : Effect.succeed(position),
    ),
  );

/**
 * The next position of Zeke's rows as an insert's value, worked out by
 * Postgres in the insert itself: the send costs no statement more, only
 * the probe at the end of the unique index. For a row of one channel per
 * insert (several channels in one insert are fine: each row reads its
 * own). Read the inserted position back through {@link checkedPosition}.
 */
export const livePositionSql = (
  scope: { readonly workspaceId: string; readonly channelId: string },
  now: bigint,
) =>
  sql`(select greatest(${(2n * now + 1n).toString()}::bigint, latest.m + 2 - mod(latest.m + 1, 2))
    from (select coalesce(max(${messages.position}), 0) as m from ${messages}
      where ${messages.workspaceId} = ${scope.workspaceId}::uuid
        and ${messages.channelId} = ${scope.channelId}::uuid) as latest)`;

/** {@link livePositionSql} at the clock's now. */
export const livePositionNow = (scope: {
  readonly workspaceId: string;
  readonly channelId: string;
}) => nowMicros.pipe(Effect.map((now) => livePositionSql(scope, now)));

/** Where a copied Slack `ts` wants to sit below its link's place: `least(2 * ts_µs, top - 1)`. */
export const copiedPositionWanted = (topPosition: number, ts: string) => {
  const micros = tsMicros(ts);
  const below = BigInt(topPosition) - 1n;
  if (micros === undefined) {
    return below;
  }
  const byTime = 2n * micros;
  return byTime < below ? byTime : below;
};

/**
 * The even positions of messages copied from Slack's history at or before
 * the boundary, one per `ts` (pass them in sequence order, which for a
 * band is `ts` order), in the same order, each at
 * {@link copiedPositionWanted} or, when that slot is taken, the next free
 * even one below it. Call it only under the channel's lock, in a channel
 * that is `positions_ready`.
 */
export const copiedPositions = (
  tx: Transaction,
  scope: { readonly workspaceId: string; readonly channelId: string },
  topPosition: number,
  tses: ReadonlyArray<string>,
) =>
  evenPositions(
    tx,
    scope,
    tses.map((ts) => copiedPositionWanted(topPosition, ts)),
  );

/**
 * Free even positions for `wanted`, in the same order: each the slot it
 * wants or the next free even one below it. Pass the rows in sequence
 * order. The highest wanted is placed first, and of rows that want the
 * same slot (several held at `top_position - 1`: Slack messages posted
 * between the link's commit and its boundary read, or a Slack clock ahead
 * of ours) the later in sequence, so it takes the higher slot and the
 * others step down below it: their order is kept, a reply above its
 * parent. A round asks which of its tries are taken with one select
 * through the unique index, and the next round steps the taken ones down
 * past what it learned: one round when nothing collides.
 *
 * The limit, which the spec accepts: rows are ordered only within one
 * call. A held reply copied in a later step than its held parent finds
 * the parent's slot taken and steps down below it.
 */
export const evenPositions = (
  tx: Transaction,
  scope: { readonly workspaceId: string; readonly channelId: string },
  wanted: ReadonlyArray<bigint>,
): Effect.Effect<ReadonlyArray<number>, DatabaseError> =>
  Effect.gen(function* () {
    const order = wanted
      .map((value, index) => ({ value, index }))
      .toSorted((left, right) =>
        // On a tie, the later row (in sequence order) takes the higher slot.
        left.value === right.value ? right.index - left.index : left.value > right.value ? -1 : 1,
      );
    const taken = new Set<bigint>();
    const checked = new Set<bigint>();
    for (;;) {
      const used = new Set<bigint>();
      const tries: Array<bigint> = Array.from({ length: wanted.length }, () => 0n);
      for (const { value, index } of order) {
        // An odd wish (none is) goes to the even slot below it.
        let slot = value % 2n === 0n ? value : value - 1n;
        while (taken.has(slot) || used.has(slot)) {
          slot -= 2n;
        }
        if (slot < 2n) {
          return yield* Effect.die(new Error("A copied message found no even position."));
        }
        used.add(slot);
        tries[index] = slot;
      }
      const unchecked = [...used].filter((slot) => !checked.has(slot));
      if (unchecked.length === 0) {
        const positions: Array<number> = [];
        for (const slot of tries) {
          positions.push(yield* checkedPosition(slot));
        }
        return positions;
      }
      for (const slot of unchecked) {
        checked.add(slot);
      }
      const asked: Array<number> = [];
      for (const slot of unchecked) {
        asked.push(yield* checkedPosition(slot));
      }
      const found = yield* tx
        .select({ position: messages.position })
        .from(messages)
        .where(
          and(
            eq(messages.workspaceId, scope.workspaceId),
            eq(messages.channelId, scope.channelId),
            inArray(messages.position, asked),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError));
      for (const row of found) {
        if (row.position !== null) {
          taken.add(BigInt(row.position));
        }
      }
    }
  });

/**
 * The backfill: gives every message of a channel that is not
 * `positions_ready` its position, then makes the channel ready, without
 * holding the channel's lock but for the last batch.
 *
 * First pass (`outside-band`): every row but the copied rows in a history
 * copy's band, in sequence order, as if each had been written by today's
 * rule at its `created_at`: row `i` (0, 1, 2, …) takes
 * `pos_i = greatest(c_i, pos_{i-1} + 2)` with `c_i = 2 * created_µs + 1`
 * (odd), and `pos_{-1} = -1`, so the first row of an empty channel takes at
 * least 1, as a live write does. The closed form one window function
 * works out over a batch: let `q_i = pos_i - 2i`. Then
 * `q_i = greatest(c_i - 2i, pos_{i-1} + 2 - 2i) = greatest(c_i - 2i, q_{i-1})`,
 * a running maximum, so `q_i = greatest(q_{-1}, max(c_j - 2j) for j ≤ i)`
 * and `pos_i = 2i + q_i`, with `q_{-1} = pos_{-1} + 2 = 1`. A batch carries
 * `rank` (the next `i`) and `running_max` (the `q` of the batch before,
 * 1 to start) over to the next. So Zeke's rows rise in sequence order,
 * odd, from their own times.
 *
 * A copied row whose copy is gone (its link row deleted when its Slack
 * channel's id changed, the copies with it) has no band to sit in: it is
 * placed in this pass too, by its `created_at`, as a row of its sequence.
 * That keeps every rule: sequence order is position order for these rows,
 * so a thread's order holds, and the band sat below its top row (still
 * there: messages are never deleted), so they stay below the link's place.
 * Placing them by their exact time instead would need the copy's
 * boundary, which went with it, and `created_at` holds only milliseconds,
 * which could put a reply before its parent.
 *
 * Second pass (`band`): each copied row of a band takes
 * `least(2 * ts_µs, top - 1)`, where `top` is the position the first pass
 * gave its band's top row, and `ts_µs` its exact Slack time, which its
 * sequence names (`historySequenceOf`: `boundary - (top_sequence - 1 - sequence)`;
 * its `created_at` holds only milliseconds), a taken slot stepping down as
 * a live copy's does ({@link evenPositions}).
 *
 * Each batch takes at most `batchSize` rows, in its own transaction, with
 * no channel lock (and a short `lock_timeout`, so it gives way to a write
 * rather than wait on it), through `messages_position_missing_idx`. Writes
 * go on meanwhile with no position. The last batch takes the channel's
 * lock, places what was written since (sends after the first pass's last
 * row, copied rows anywhere in a band), sets each copy's `top_position`
 * and makes the channel ready: from its commit every write places its own.
 *
 * A row the last batch still cannot place (a copy deleted after the first
 * pass went by its rows) makes it start the channel again: every
 * position of the channel goes back to null and the progress to the
 * start. Nothing reads a channel's positions before it is ready, so
 * that is safe, and the next run places them all.
 * The restart's cost, as the mend's below: it clears every position of the channel in one transaction
 * under the channel's lock, so a large channel's sends wait for that
 * update. It is rare (a rollback, a deploy overlap, a copy deleted
 * mid-backfill). The reset stays locked because making the channel not
 * ready first and clearing in unlocked batches would leave the backfill a
 * mix of old positions and nulls, the hazard a copied history had, unless
 * a clearing phase were added.
 *
 * One runner per channel: a lease in `message_position_backfills`, which
 * every batch checks first and moves on, so a runner whose lease ran out
 * writes nothing. The progress row makes it resumable: a run stopped
 * anywhere (its time budget, a deploy, a failure) goes on where it was.
 *
 * It mends a ready channel with rows that have no position (written by a
 * Worker from before positions: a rollback, or an old instance still
 * running during a deploy) before anything else: one transaction under
 * the channel's lock makes it not ready, with no position on any of its
 * rows or copies, and the backfill then places it as an older channel
 * ({@link mendChannelsMissingPositions}).
 *
 * Exception to design decision 1: it acts for nobody, on channels read
 * from our own rows (`channels.positions_ready`), and answers counts only.
 */

/** How many rows one batch places at most. */
export const positionBatchSize = 5000;

/** How long a runner holds a channel without moving on. */
const positionLeaseSeconds = 120;

/** How long an unlocked batch waits for a row a write holds before giving way. */
const batchLockTimeout = "200ms";

/** What {@link backfillMessagePositions} did. */
export interface PositionBackfillRun {
  /** The channels it made ready. */
  readonly channelsReady: number;
  /** The batches it ran (a channel's last one included). */
  readonly batches: number;
  /** Batches that failed (a write held a row; the next run tries again). */
  readonly failures: number;
  /**
   * Channels it started again: a row neither pass could place (a copy
   * deleted after the first pass went by its rows). The next run goes on.
   */
  readonly restarted: number;
  /** Ready channels with rows that had no position, made not ready to be placed again. */
  readonly mended: number;
  /** Whether it stopped at its time budget with work left. */
  readonly timeUp: boolean;
}

/** One channel a runner holds the lease of. */
interface PositionClaim {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly token: string;
}

/** What one call of {@link runPositionBatch} did. */
type PositionBatchOutcome = "more" | "ready" | "lost" | "restarted";

/**
 * Runs the backfill for at most `budgetMillis` (the hourly sweep's share),
 * a channel at a time, oldest first, each to the end or until time is up.
 * `onlyWorkspaceIds` keeps it to those workspaces (tests share one
 * Postgres). First it mends ready channels missing positions
 * ({@link mendChannelsMissingPositions}). A batch that fails, or a
 * channel started again, leaves its channel's lease to run out and the
 * run goes on with the next channel.
 */
export const backfillMessagePositions = (options: {
  readonly budgetMillis: number;
  readonly batchSize?: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
  /** How many channels it mends at most; for tests. */
  readonly mendLimit?: number;
}): Effect.Effect<PositionBackfillRun, DatabaseError, Database> =>
  Effect.gen(function* () {
    const batchSize = options.batchSize ?? positionBatchSize;
    const deadline = (yield* Clock.currentTimeMillis) + options.budgetMillis;
    const run = {
      channelsReady: 0,
      batches: 0,
      failures: 0,
      restarted: 0,
      mended: yield* mendChannelsMissingPositions(
        options.onlyWorkspaceIds,
        options.mendLimit ?? mendLimit,
      ),
      timeUp: false,
    };
    for (;;) {
      if ((yield* Clock.currentTimeMillis) >= deadline) {
        run.timeUp = yield* positionBackfillWaiting(options.onlyWorkspaceIds);
        return run;
      }
      const claim = yield* claimPositionBackfill(options.onlyWorkspaceIds);
      if (claim === null) {
        return run;
      }
      for (;;) {
        const outcome: PositionBatchOutcome | "failed" = yield* runPositionBatch(
          claim,
          batchSize,
        ).pipe(Effect.catchTag("DatabaseError", () => Effect.succeed("failed" as const)));
        run.batches += 1;
        if (outcome === "failed") {
          run.failures += 1;
          break;
        }
        if (outcome === "ready") {
          run.channelsReady += 1;
          break;
        }
        if (outcome === "restarted") {
          run.restarted += 1;
          break;
        }
        if (outcome === "lost") {
          break;
        }
        if ((yield* Clock.currentTimeMillis) >= deadline) {
          yield* releasePositionBackfill(claim);
          run.timeUp = true;
          return run;
        }
      }
    }
  }).pipe(Effect.withSpan("backfillMessagePositions"));

/** The workspaces filter of the claim, `true` for all. */
const onlyIn = (onlyWorkspaceIds: ReadonlyArray<string> | undefined) => {
  if (onlyWorkspaceIds === undefined) {
    return sql`true`;
  }
  const ids = onlyWorkspaceIds.filter((id) => uuidShape.test(id));
  return ids.length === 0
    ? sql`false`
    : sql`channel.workspace_id in (${sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})`;
};

/**
 * The oldest channel not `positions_ready` whose lease is free, read with
 * no lock.
 */
const waitingChannel = (onlyWorkspaceIds: ReadonlyArray<string> | undefined) =>
  sql`select channel.id, channel.workspace_id from ${channels} as channel
    where not channel.positions_ready and ${onlyIn(onlyWorkspaceIds)}
      and not exists (select 1 from ${messagePositionBackfills} as held
        where held.channel_id = channel.id and held.lease_until > now())
    order by channel.created_at, channel.id
    limit 1`;

/** Whether a channel waits for the backfill with its lease free. One statement. */
const positionBackfillWaiting = (onlyWorkspaceIds: ReadonlyArray<string> | undefined) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .execute<{ readonly id: string }>(waitingChannel(onlyWorkspaceIds), "objects")
      .pipe(Effect.mapError(toDatabaseError));
    return rows.length > 0;
  });

/**
 * Takes the lease of the oldest channel not `positions_ready` whose lease
 * is free (its progress row made when it has none), or answers `null`.
 * One statement.
 */
const claimPositionBackfill = (
  onlyWorkspaceIds: ReadonlyArray<string> | undefined,
): Effect.Effect<PositionClaim | null, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const candidate = waitingChannel(onlyWorkspaceIds);
    const token = crypto.randomUUID();
    const [row] = yield* drizzle
      .execute<{ readonly channel_id: string; readonly workspace_id: string }>(
        sql`insert into ${messagePositionBackfills}
            (channel_id, workspace_id, lease_token, lease_until)
          select candidate.id, candidate.workspace_id, ${token}::uuid,
            now() + make_interval(secs => ${positionLeaseSeconds})
          from (${candidate}) as candidate
          on conflict (channel_id) do update
            set lease_token = excluded.lease_token, lease_until = excluded.lease_until,
              moved_at = now()
            where ${messagePositionBackfills.leaseUntil} <= now()
          returning channel_id, workspace_id`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return row === undefined
      ? null
      : { workspaceId: row.workspace_id, channelId: row.channel_id, token };
  });

/** Gives a channel's lease back, for the next run to take at once. */
const releasePositionBackfill = (claim: PositionClaim) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(messagePositionBackfills)
      .set({ leaseUntil: sql`now()` })
      .where(
        and(
          eq(messagePositionBackfills.channelId, claim.channelId),
          eq(messagePositionBackfills.leaseToken, claim.token),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

/** Where a channel's backfill stands, as its progress row holds it. */
interface PositionProgress {
  readonly phase: "outside-band" | "band";
  readonly throughSequence: number;
  readonly rank: number;
  readonly runningMax: string;
}

/**
 * The first statement of every batch: the lease checked and moved on,
 * and the progress read under the row's lock; `null` once the lease is
 * someone else's.
 */
const holdProgress = (tx: Transaction, claim: PositionClaim) =>
  tx
    .execute<{
      readonly phase: "outside-band" | "band";
      readonly through_sequence: string;
      readonly rank: string;
      readonly running_max: string;
    }>(
      sql`update ${messagePositionBackfills}
        set lease_until = now() + make_interval(secs => ${positionLeaseSeconds}), moved_at = now()
        where channel_id = ${claim.channelId}::uuid and lease_token = ${claim.token}::uuid
        returning phase, through_sequence::text, rank::text, running_max::text`,
      "objects",
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]): PositionProgress | null =>
        row === undefined
          ? null
          : {
              phase: row.phase,
              throughSequence: Number(row.through_sequence),
              rank: Number(row.rank),
              runningMax: row.running_max,
            },
      ),
    );

const saveProgress = (tx: Transaction, claim: PositionClaim, progress: PositionProgress) =>
  tx
    .update(messagePositionBackfills)
    .set({
      phase: progress.phase,
      throughSequence: progress.throughSequence,
      rank: progress.rank,
      runningMax: sql`${progress.runningMax}::bigint`,
    })
    .where(eq(messagePositionBackfills.channelId, claim.channelId))
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * Whether the row `message` (an alias) lies in the band of one of its
 * channel's copies that has a boundary: a copied row whose copy is still
 * there. Through `slack_history_copies_channel_idx`.
 */
const inCopiedBand = (message: SQL) =>
  sql`exists (select 1 from ${slackHistoryCopies} as band_copy
    where band_copy.workspace_id = ${message}.workspace_id
      and band_copy.channel_id = ${message}.channel_id
      and band_copy.boundary_ts is not null
      and ${message}.sequence < band_copy.top
      and ${message}.sequence > band_copy.top - ${historyBand}::bigint)`;

/**
 * The statement of {@link placeOutsideBand}: the batch through
 * `messages_position_missing_idx`, the closed form over it, the update,
 * and what carries over. Exported for the plan test.
 */
export const outsideBandStatement = (
  scope: { readonly workspaceId: string; readonly channelId: string },
  progress: {
    readonly throughSequence: number;
    readonly rank: number;
    readonly runningMax: string;
  },
  limit: number,
) =>
  sql`with batch as (
      select message.id, message.sequence,
        2 * (extract(epoch from message.created_at) * 1000000)::bigint + 1 as c,
        ${progress.rank}::bigint + row_number() over (order by message.sequence) - 1 as i
      from ${messages} as message
      where message.workspace_id = ${scope.workspaceId}::uuid
        and message.channel_id = ${scope.channelId}::uuid
        and message.position is null
        and message.sequence > ${progress.throughSequence}::bigint
        and not (message.slack_history and ${inCopiedBand(sql`message`)})
      order by message.sequence
      limit ${limit}
    ),
    placed as (
      -- k = c_i - 2i: q_i, the running maximum of k, is pos_i - 2i.
      select id, sequence, c - 2 * i as k,
        2 * i + greatest(${progress.runningMax}::bigint,
          max(c - 2 * i) over (order by sequence rows between unbounded preceding and current row)) as position
      from batch
    ),
    written as (
      update ${messages} as message set position = placed.position
      from placed
      where message.workspace_id = ${scope.workspaceId}::uuid
        and message.channel_id = ${scope.channelId}::uuid
        and message.id = placed.id
      returning placed.sequence, placed.k, placed.position
    )
    select count(*) as placed, max(sequence)::text as through,
      greatest(${progress.runningMax}::bigint, max(k))::text as running_max,
      max(position)::text as highest
    from written`;

/**
 * One batch of the first pass (see the top): at most `limit` rows outside
 * the bands without a position, after `throughSequence`, in sequence
 * order, placed by the closed form in one statement. Answers the progress
 * after it and how many rows it placed.
 */
const placeOutsideBand = (
  tx: Transaction,
  claim: PositionClaim,
  progress: PositionProgress,
  limit: number,
) =>
  Effect.gen(function* () {
    const [row] = yield* tx
      .execute<{
        readonly placed: string | number;
        readonly through: string | null;
        readonly running_max: string | null;
        readonly highest: string | null;
      }>(outsideBandStatement(claim, progress, limit), "objects")
      .pipe(Effect.mapError(toDatabaseError));
    const placed = Number(row?.placed ?? 0);
    if (placed > 0 && row?.highest !== null && row?.highest !== undefined) {
      yield* checkedPosition(row.highest);
    }
    return {
      placed,
      progress: {
        ...progress,
        throughSequence:
          row?.through === null || row?.through === undefined
            ? progress.throughSequence
            : Number(row.through),
        rank: progress.rank + placed,
        runningMax: row?.running_max ?? progress.runningMax,
      },
    };
  });

/**
 * One batch of the second pass (see the top): at most `limit` copied rows
 * of the bands without a position whose band's top row has one, placed
 * below it. Answers how many it placed.
 */
const placeBand = (tx: Transaction, claim: PositionClaim, limit: number) =>
  Effect.gen(function* () {
    const rows = yield* tx
      .execute<{
        readonly id: string;
        readonly sequence: string;
        readonly top: string;
        readonly boundary_ts: string;
        readonly top_position: string;
      }>(
        sql`select message.id, message.sequence::text, copy.top::text, copy.boundary_ts,
            top_row.position::text as top_position
          from ${messages} as message
          join ${slackHistoryCopies} as copy
            on copy.workspace_id = message.workspace_id
              and copy.channel_id = message.channel_id
              and copy.boundary_ts is not null
              and message.sequence < copy.top
              and message.sequence > copy.top - ${historyBand}::bigint
          join ${messages} as top_row
            on top_row.channel_id = copy.channel_id
              and top_row.sequence = copy.top
              and top_row.position is not null
          where message.workspace_id = ${claim.workspaceId}::uuid
            and message.channel_id = ${claim.channelId}::uuid
            and message.position is null
            and message.slack_history
          order by message.sequence
          limit ${limit}`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (rows.length === 0) {
      return 0;
    }
    const wanted = rows.map((row) => {
      const boundary = tsMicros(row.boundary_ts) ?? 0n;
      const micros = boundary - (BigInt(row.top) - 1n - BigInt(row.sequence));
      const below = BigInt(row.top_position) - 1n;
      return 2n * micros < below ? 2n * micros : below;
    });
    const positions = yield* evenPositions(tx, claim, wanted);
    yield* writePositions(
      tx,
      claim,
      rows.map((row) => row.id),
      positions,
    );
    return rows.length;
  });

/** Sets each row's position, still null, in one statement. */
const writePositions = (
  tx: Transaction,
  scope: { readonly workspaceId: string; readonly channelId: string },
  ids: ReadonlyArray<string>,
  positions: ReadonlyArray<number>,
) =>
  tx
    .execute(
      sql`update ${messages} as message set position = given.position
        from unnest(
          array[${sql.join(
            ids.map((id) => sql`${id}`),
            sql`, `,
          )}]::uuid[],
          array[${sql.join(
            positions.map((position) => sql`${position}`),
            sql`, `,
          )}]::bigint[]
        ) as given(id, position)
        where message.workspace_id = ${scope.workspaceId}::uuid
          and message.channel_id = ${scope.channelId}::uuid
          and message.id = given.id
          and message.position is null`,
    )
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * One batch of the channel `claim` holds, in its own transaction: the
 * first pass until a batch comes back short, then the second, then the
 * last batch under the channel's lock ({@link finishPositions}).
 */
const runPositionBatch = (
  claim: PositionClaim,
  batchSize: number,
): Effect.Effect<PositionBatchOutcome, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const unlocked = yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* tx
          .execute(sql`set local lock_timeout = ${sql.raw(`'${batchLockTimeout}'`)}`)
          .pipe(Effect.mapError(toDatabaseError));
        const progress = yield* holdProgress(tx, claim);
        if (progress === null) {
          return "lost" as const;
        }
        if (progress.phase === "outside-band") {
          const batch = yield* placeOutsideBand(tx, claim, progress, batchSize);
          yield* saveProgress(tx, claim, {
            ...batch.progress,
            phase: batch.placed < batchSize ? "band" : "outside-band",
          });
          return "more" as const;
        }
        const placed = yield* placeBand(tx, claim, batchSize);
        return placed < batchSize ? ("finish" as const) : ("more" as const);
      }),
    );
    return unlocked === "finish" ? yield* finishPositions(claim, batchSize) : unlocked;
  });

/**
 * The last batch, under the channel's lock (the lock order: the channel
 * row, then its copies' rows, then its messages): what was written since
 * the passes went by, both passes again; each copy's `top_position`; then
 * the channel is `positions_ready` and its progress row goes. When more
 * than a batch was written since, it saves what it placed and lets the
 * unlocked batches go on; a row neither pass can place (a copy deleted
 * after the first pass went by its rows) starts the channel again
 * (`restarted`, see the top), clearing every position of the channel
 * under its lock.
 */
const finishPositions = (
  claim: PositionClaim,
  batchSize: number,
): Effect.Effect<PositionBatchOutcome, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const [channel] = yield* tx
          .select({ positionsReady: channels.positionsReady })
          .from(channels)
          .where(and(eq(channels.id, claim.channelId), eq(channels.workspaceId, claim.workspaceId)))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        const progress = yield* holdProgress(tx, claim);
        if (progress === null) {
          return "lost" as const;
        }
        if (channel === undefined || channel.positionsReady) {
          yield* deleteProgress(tx, claim);
          return "ready" as const;
        }
        yield* lockCopies(tx, claim);
        const outside = yield* placeOutsideBand(tx, claim, progress, batchSize);
        if (outside.placed >= batchSize) {
          yield* saveProgress(tx, claim, { ...outside.progress, phase: "outside-band" });
          return "more" as const;
        }
        const band = yield* placeBand(tx, claim, batchSize);
        if (band >= batchSize) {
          yield* saveProgress(tx, claim, { ...outside.progress, phase: "band" });
          return "more" as const;
        }
        const [left] = yield* tx
          .select({ id: messages.id })
          .from(messages)
          .where(
            and(
              eq(messages.workspaceId, claim.workspaceId),
              eq(messages.channelId, claim.channelId),
              isNull(messages.position),
            ),
          )
          .limit(1)
          .pipe(Effect.mapError(toDatabaseError));
        if (left !== undefined) {
          yield* forgetPositions(tx, claim);
          yield* saveProgress(tx, claim, fromTheStart);
          return "restarted" as const;
        }
        yield* tx
          .execute(
            sql`update ${slackHistoryCopies} as copy set top_position = top_row.position
              from ${messages} as top_row
              where copy.workspace_id = ${claim.workspaceId}::uuid
                and copy.channel_id = ${claim.channelId}::uuid
                and copy.top_position is null
                and copy.failure is distinct from 'no-room'
                and top_row.channel_id = copy.channel_id
                and top_row.sequence = copy.top`,
          )
          .pipe(Effect.mapError(toDatabaseError));
        yield* tx
          .update(channels)
          .set({ positionsReady: true })
          .where(and(eq(channels.id, claim.channelId), eq(channels.workspaceId, claim.workspaceId)))
          .pipe(Effect.mapError(toDatabaseError));
        yield* deleteProgress(tx, claim);
        return "ready" as const;
      }),
    );
  });

/** Where a channel's backfill starts. */
const fromTheStart: PositionProgress = {
  phase: "outside-band",
  throughSequence: 0,
  rank: 0,
  runningMax: "1",
};

/**
 * Every position of the channel back to null: its messages' and its
 * copies' top positions. Only under the channel's lock, with its copies'
 * rows locked first (the lock order), in a channel that is not ready or
 * is being made not ready in the same transaction.
 */
const forgetPositions = (
  tx: Transaction,
  scope: { readonly workspaceId: string; readonly channelId: string },
) =>
  Effect.gen(function* () {
    yield* tx
      .update(messages)
      .set({ position: null })
      .where(
        and(
          eq(messages.workspaceId, scope.workspaceId),
          eq(messages.channelId, scope.channelId),
          isNotNull(messages.position),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    yield* tx
      .update(slackHistoryCopies)
      .set({ topPosition: null })
      .where(
        and(
          eq(slackHistoryCopies.workspaceId, scope.workspaceId),
          eq(slackHistoryCopies.channelId, scope.channelId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

/** Locks the channel's copies' rows, in `id` order (step 13, after the channel row). */
const lockCopies = (
  tx: Transaction,
  scope: { readonly workspaceId: string; readonly channelId: string },
) =>
  tx
    .select({ id: slackHistoryCopies.id })
    .from(slackHistoryCopies)
    .where(
      and(
        eq(slackHistoryCopies.channelId, scope.channelId),
        eq(slackHistoryCopies.workspaceId, scope.workspaceId),
      ),
    )
    .orderBy(slackHistoryCopies.id)
    .for("update")
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/** How many channels one run mends at most (each a locked reset, see below). */
const mendLimit = 100;

/**
 * The ready channels that have rows with no position, the first `limit`
 * by id. It reads only ready channels (`channels` is small) and asks
 * `messages_position_missing_idx` one probe each, so channels waiting for
 * their backfill, however many and whatever their ids, never hide a ready
 * one, and once every channel is ready the index is empty and each probe
 * finds nothing at once. The cost is bounded by the channels table, read
 * once an hour. A walk over the index's distinct channels would count
 * the waiting ones too, and a cursor kept between runs would need a
 * column. Exported for the plan test.
 */
export const mendWalkStatement = (
  onlyWorkspaceIds: ReadonlyArray<string> | undefined,
  limit: number = mendLimit,
) =>
  sql`select channel.id, channel.workspace_id from ${channels} as channel
    where channel.positions_ready and ${onlyIn(onlyWorkspaceIds)}
      and exists (select 1 from ${messages} as missing
        where missing.channel_id = channel.id and missing.position is null)
    order by channel.id
    limit ${limit}`;

/**
 * Mends the ready channels that have rows with no position (see the top).
 * They are found by {@link mendWalkStatement}, which looks only at ready
 * channels, at most {@link mendLimit} mended a run (the rest at the next).
 * Each one found is made not ready in one transaction:
 * the channel row locked for update and checked again, its copies' rows
 * locked, every position of its messages and copies back to null,
 * `positions_ready` false and any progress row deleted. The backfill then
 * places it from the start. Answers how many it mended.
 *
 * Its cost: it clears every position of the channel in one transaction
 * under the channel's lock, so a large channel's sends wait for that
 * update. It is rare (a rollback, a deploy overlap, a copy deleted
 * mid-backfill). The reset stays locked because making the channel not
 * ready first and clearing in unlocked batches would leave the backfill a
 * mix of old positions and nulls, the hazard a copied history had, unless
 * a clearing phase were added.
 */
export const mendChannelsMissingPositions = (
  onlyWorkspaceIds: ReadonlyArray<string> | undefined,
  limit: number = mendLimit,
): Effect.Effect<number, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const broken = yield* drizzle
      .execute<{ readonly id: string; readonly workspace_id: string }>(
        mendWalkStatement(onlyWorkspaceIds, limit),
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    let mended = 0;
    for (const row of broken) {
      const scope = { workspaceId: row.workspace_id, channelId: row.id };
      const done = yield* inTransaction(drizzle, (tx) =>
        Effect.gen(function* () {
          const [channel] = yield* tx
            .select({ positionsReady: channels.positionsReady })
            .from(channels)
            .where(
              and(eq(channels.id, scope.channelId), eq(channels.workspaceId, scope.workspaceId)),
            )
            .for("update")
            .pipe(Effect.mapError(toDatabaseError));
          const [missing] = yield* tx
            .select({ id: messages.id })
            .from(messages)
            .where(
              and(
                eq(messages.workspaceId, scope.workspaceId),
                eq(messages.channelId, scope.channelId),
                isNull(messages.position),
              ),
            )
            .limit(1)
            .pipe(Effect.mapError(toDatabaseError));
          if (channel?.positionsReady !== true || missing === undefined) {
            return false;
          }
          yield* lockCopies(tx, scope);
          yield* forgetPositions(tx, scope);
          yield* tx
            .update(channels)
            .set({ positionsReady: false })
            .where(
              and(eq(channels.id, scope.channelId), eq(channels.workspaceId, scope.workspaceId)),
            )
            .pipe(Effect.mapError(toDatabaseError));
          yield* tx
            .delete(messagePositionBackfills)
            .where(eq(messagePositionBackfills.channelId, scope.channelId))
            .pipe(Effect.mapError(toDatabaseError));
          return true;
        }),
      );
      if (done) {
        mended += 1;
      }
    }
    return mended;
  });

const deleteProgress = (tx: Transaction, claim: PositionClaim) =>
  tx
    .delete(messagePositionBackfills)
    .where(eq(messagePositionBackfills.channelId, claim.channelId))
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);
