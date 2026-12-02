import { and, eq, inArray, sql } from "drizzle-orm";
import { Clock, Effect } from "effect";
import { type DatabaseError, type Transaction, toDatabaseError } from "./Database.ts";
import { tsMicros } from "./historyBand.ts";
import { messages } from "./schema.ts";

/**
 * A message's `position`: its place in its channel by time, a whole number
 * fixed once written and never changed. `sequence` stays the send counter
 * that the history band, read positions, unread counts, mentions, thread
 * summaries and notifications go by; positions are for an app that draws a
 * channel's messages in time order, with Slack's copied history among
 * Zeke's own messages. The desktop app from 0.1.7 pages a channel by them
 * (`listMessagesBefore` and `listMessagesAfter` in `messages.ts`, with
 * `by: "position"`); everything else stays by sequence.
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
 * Every insert of a message sets one (the column is NOT NULL); the
 * migration that added it gave every row already there its position by
 * the same rules (`message_positions_fill`).
 *
 * A position is at most about 2 × 1.8e15 (twice the microseconds since
 * 1970, for centuries), inside the integers JavaScript holds exactly.
 * Wherever one crosses into JavaScript it is checked
 * ({@link checkedPosition}): past `Number.MAX_SAFE_INTEGER` it is a defect
 * that rolls the write back, never a number stored for an app to round.
 */

/** A defect that rolls the write back: a position past the integers JavaScript holds exactly. */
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

/**
 * A channel's largest position as JavaScript reads it, checked as
 * {@link checkedPosition} checks a position: 0 for a channel with none.
 */
export const checkedLatestPosition = (value: string | number | bigint): Effect.Effect<number> =>
  value === 0 || value === "0" || value === 0n ? Effect.succeed(0) : checkedPosition(value);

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
 * plan test. The reads' own (`latestPositionOf` in `latestSequence.ts`) is
 * the same probe as a correlated subquery, 0 for none.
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
 * channel's lock. One statement.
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
 * even one below it. Call it only under the channel's lock.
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
 * An accepted limit: rows are ordered only within one call. A held reply
 * copied in a later step than its held parent finds the parent's slot
 * taken and steps down below it.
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
        taken.add(BigInt(row.position));
      }
    }
  });
