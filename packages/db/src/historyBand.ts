import { type AnyColumn, and, eq, gte, sql } from "drizzle-orm";
import { Clock, Effect } from "effect";
import { type Transaction, toDatabaseError } from "./Database.ts";
import type { ChannelScope } from "./channels.ts";
import { readLatestSequence } from "./messageRows.ts";
import { channelMembers, messages, slackHistoryCopies } from "./schema.ts";

/**
 * The sequences a Slack history copy writes into, reserved when a channel
 * is linked (`slackHistory.ts` says the rest of the copy).
 *
 * A linked channel's live messages arrive while its history is still
 * being copied, newest first, and the copied messages must sit below
 * every live one, in Slack's order. So the link, in its own transaction
 * and under the channel row's lock, makes the channel's latest sequence
 * jump by {@link historyBand}: it writes one hidden row at the band's top
 * (a tombstone with no reply, which no page, count or catch-up ever
 * shows), and every later send, from Zeke or from Slack, takes the next
 * sequence after it, as any send does (`readLatestSequence` reads the
 * largest one). Nothing that reads sequences changes, and a send costs
 * nothing more.
 *
 * Each copied message then takes the sequence its Slack `ts` names: the
 * band's top, minus one, minus how many microseconds it is older than the
 * copy's boundary (`historySequenceOf`). A `ts` is unique in its Slack
 * channel and has six decimals (microseconds), so no two copied messages
 * share a sequence, a reply sits after its parent and before the later
 * replies, and a message copied late (a thread's reply, a broadcast) still
 * lands in its place: the copy needs no counter, and copying a page twice
 * names the same sequences. The band is 2^44 microseconds, about 203 days,
 * which holds the 180 days a copy goes back; the copy never reads older
 * than the band reaches (`oldestTs`).
 *
 * Read positions: everyone whose position was at the channel's latest
 * sequence moves to the band's top, so copied history is never unread;
 * someone behind keeps their position, and their unread count then counts
 * the copied messages too, capped as every count is.
 *
 * A band is 2^44, so a channel can be linked about 500 times before its
 * sequences would leave the integers JavaScript holds exactly; past that
 * (`maxSequenceForBand`) the copy is `failed` with `no-room`, and its
 * live messages still arrive.
 */

/** How many sequences one link reserves for its history copy: 2^44 (see the top). */
export const historyBand = 2 ** 44;

/** How far back a history copy goes: Slack messages older than this stay in Slack. */
export const historyCopyDays = 180;

/** The largest band top: leaves 2^40 sequences above it for live messages. */
const maxSequenceForBand = Number.MAX_SAFE_INTEGER - 2 ** 40;

const microsPerSecond = 1_000_000n;

/**
 * A Slack `ts` in microseconds, or `undefined` for one not of Slack's
 * shape (seconds, a dot, six decimals).
 */
export const tsMicros = (ts: string): bigint | undefined => {
  const match = /^(\d{1,12})\.(\d{6})$/.exec(ts);
  if (match === null) {
    return undefined;
  }
  return BigInt(match[1] ?? "0") * microsPerSecond + BigInt(match[2] ?? "0");
};

/** A time in microseconds as a Slack `ts`. */
export const microsTs = (micros: bigint): string => {
  const seconds = micros / microsPerSecond;
  const fraction = micros % microsPerSecond;
  return `${seconds}.${fraction.toString().padStart(6, "0")}`;
};

/**
 * The Slack `ts` one microsecond after `ts`, for a read that must take
 * `ts` itself while leaving out its other end (`inclusive` covers both);
 * `ts` itself when it is not of Slack's shape.
 */
export const tsJustAfter = (ts: string) => {
  const micros = tsMicros(ts);
  return micros === undefined ? ts : microsTs(micros + 1n);
};

/** Whether Slack `ts` `a` is after `b`; `false` when either is not of Slack's shape. */
export const isTsAfterTs = (a: string, b: string) => {
  const left = tsMicros(a);
  const right = tsMicros(b);
  return left !== undefined && right !== undefined && left > right;
};

/**
 * The sequence a copied Slack message `ts` takes in the copy's band (see
 * the top), or `undefined` when it is not the copy's: after its boundary,
 * at or before where it stops, or not of Slack's shape.
 */
export const historySequenceOf = (
  copy: {
    readonly top: number;
    readonly boundaryTs: string;
    readonly fromTs: string | null;
    readonly oldestTs: string;
  },
  ts: string,
): number | undefined => {
  const micros = tsMicros(ts);
  const boundary = tsMicros(copy.boundaryTs);
  const oldest = tsMicros(copy.oldestTs);
  const from = copy.fromTs === null ? undefined : tsMicros(copy.fromTs);
  if (micros === undefined || boundary === undefined || oldest === undefined) {
    return undefined;
  }
  if (micros > boundary || micros <= oldest || (from !== undefined && micros <= from)) {
    return undefined;
  }
  return copy.top - 1 - Number(boundary - micros);
};

/**
 * Inside a link's transaction, after the channel row's lock: reserves the
 * band for copying the Slack channel's messages from after `fromTs` (all
 * of them when `null`) up to `boundaryTs`, at most
 * {@link historyCopyDays} back, and records the copy. Answers its id, or
 * `null` when there is nothing to copy (an empty Slack channel, or nothing
 * after `fromTs`). Four statements: the latest sequence, the hidden row,
 * the read positions, the copy.
 */
export const reserveSlackHistory = (
  tx: Transaction,
  scope: ChannelScope,
  input: {
    readonly linkId: string;
    readonly boundaryTs: string | null;
    readonly fromTs: string | null;
  },
) =>
  Effect.gen(function* () {
    const boundary = input.boundaryTs === null ? undefined : tsMicros(input.boundaryTs);
    if (input.boundaryTs === null || boundary === undefined) {
      return null;
    }
    const now = BigInt(yield* Clock.currentTimeMillis) * 1000n;
    const daysBack = now - BigInt(historyCopyDays * 86_400) * microsPerSecond;
    // The band holds 2^44 - 2 microseconds below the boundary at most.
    const bandBottom = boundary - BigInt(historyBand - 2);
    const oldest = daysBack > bandBottom ? daysBack : bandBottom;
    const from = input.fromTs === null ? undefined : tsMicros(input.fromTs);
    const lower = from !== undefined && from > oldest ? from : oldest;
    if (boundary <= lower) {
      return null;
    }
    const latest = yield* readLatestSequence(tx, scope);
    const top = latest + historyBand;
    const noRoom = top > maxSequenceForBand;
    if (!noRoom) {
      yield* tx
        .insert(messages)
        .values({
          workspaceId: scope.workspaceId,
          channelId: scope.channelId,
          sequence: top,
          authorUserId: null,
          clientMessageId: sql`gen_random_uuid()`,
          text: "",
          kind: "text",
          deletedAt: sql`now()`,
        })
        .pipe(Effect.mapError(toDatabaseError));
      yield* tx
        .update(channelMembers)
        .set({ lastReadSequence: top })
        .where(
          and(
            eq(channelMembers.workspaceId, scope.workspaceId),
            eq(channelMembers.channelId, scope.channelId),
            gte(channelMembers.lastReadSequence, latest),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError));
    }
    const [copy] = yield* tx
      .insert(slackHistoryCopies)
      .values({
        workspaceId: scope.workspaceId,
        linkId: input.linkId,
        channelId: scope.channelId,
        top: noRoom ? latest + 1 : top,
        boundaryTs: input.boundaryTs,
        fromTs: input.fromTs,
        oldestTs: microsTs(oldest),
        ...(noRoom ? { state: "failed" as const, failure: "no-room" as const } : {}),
      })
      .returning({ id: slackHistoryCopies.id })
      .pipe(Effect.mapError(toDatabaseError));
    if (copy === undefined) {
      return yield* Effect.die(new Error("Recording a history copy returned no row."));
    }
    return noRoom ? null : copy.id;
  });

/** How a link's history copy stands, as the channel list and the Channels tab read it. */
export interface SlackHistoryStatus {
  /** `copying` from the link until the copy is done (a copy not started yet included). */
  readonly state: "copying" | "done" | "failed";
  /**
   * How much of the time the copy covers is copied, 0 to 100: Slack says
   * nothing of how many messages a channel has, so this is the time
   * between the boundary and the oldest message copied, out of the time
   * back to where the copy stops. 100 once done.
   */
  readonly percent: number;
  /** When the oldest message copied so far was sent (ISO 8601), or `null` before the first. */
  readonly since: string | null;
}

/**
 * The newest history copy of the link in `linkId`, as JSON for
 * {@link historyStatusOf}: one row from the end of
 * `slack_history_copies_link_idx`, for a select of links.
 */
export const latestHistoryOf = (linkId: AnyColumn) =>
  sql<unknown>`(select json_build_object(
      'state', copy.state, 'boundaryTs', copy.boundary_ts, 'fromTs', copy.from_ts,
      'oldestTs', copy.oldest_ts, 'walkTs', copy.walk_ts, 'walkDone', copy.walk_done)
    from ${slackHistoryCopies} as copy
    where copy.link_id = ${linkId}
    order by copy.created_at desc
    limit 1)`;

const isStoredCopy = (
  value: unknown,
): value is {
  readonly state: string;
  readonly boundaryTs: string;
  readonly fromTs: string | null;
  readonly oldestTs: string;
  readonly walkTs: string | null;
  readonly walkDone?: boolean;
} =>
  typeof value === "object" &&
  value !== null &&
  "state" in value &&
  typeof value.state === "string" &&
  "boundaryTs" in value &&
  typeof value.boundaryTs === "string" &&
  "oldestTs" in value &&
  typeof value.oldestTs === "string";

/** What {@link latestHistoryOf} read, as a status; `null` for a link with no copy. */
export const historyStatusOf = (value: unknown): SlackHistoryStatus | null => {
  if (!isStoredCopy(value)) {
    return null;
  }
  const walk = value.walkTs === null ? undefined : tsMicros(value.walkTs);
  const since =
    walk === undefined ? null : new Date(Number(walk / 1000n)).toISOString();
  if (value.state === "done") {
    return { state: "done", percent: 100, since };
  }
  if (value.state === "failed") {
    return { state: "failed", percent: 0, since };
  }
  const boundary = tsMicros(value.boundaryTs);
  const oldest = tsMicros(value.oldestTs);
  const from = value.fromTs === null ? undefined : tsMicros(value.fromTs);
  if (value.walkDone === true) {
    // Only threads' replies are left.
    return { state: "copying", percent: 99, since };
  }
  if (boundary === undefined || oldest === undefined || walk === undefined) {
    return { state: "copying", percent: 0, since };
  }
  const lower = from !== undefined && from > oldest ? from : oldest;
  const whole = boundary - lower;
  const covered = boundary - walk;
  const percent =
    whole <= 0n ? 0 : Math.min(99, Math.max(0, Number((covered * 100n) / whole)));
  return { state: "copying", percent, since };
};
