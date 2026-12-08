import {
  type AnyColumn,
  and,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  type SQL,
  sql,
} from "drizzle-orm";
import { Effect } from "effect";
import {
  type DatabaseError,
  type drizzleOf,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import type { ChannelScope } from "./channels.ts";
import { readLatestSequence } from "./messageRows.ts";
import { nextLivePosition } from "./messagePositions.ts";
import {
  channelMembers,
  messages,
  slackHistoryCopies,
  slackHistoryFailures,
  slackHistoryHolds,
  slackHistoryWaitings,
  slackInbox,
  slackLinks,
} from "./schema.ts";

const slackHistoryFailureValues: ReadonlyArray<(typeof slackHistoryFailures)[number]> =
  slackHistoryFailures;
const slackHistoryWaitingValues: ReadonlyArray<(typeof slackHistoryWaitings)[number]> =
  slackHistoryWaitings;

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
 * sequence moves to the band's top. Someone behind keeps their position,
 * and copied history is still never unread for them: every copied row,
 * in the band or above it, carries `copied_from_slack`, which the unread
 * count leaves out (`unreadCountOf` in `readPositions.ts`).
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

/** Whether a band above a channel's latest sequence `latest` fits. */
const bandFits = (latest: number) => latest + historyBand <= maxSequenceForBand;

/**
 * Whether a link to the channel would find room for its band (none past
 * `maxSequenceForBand`), under the channel row's lock: for a write that
 * must not link without a copy (`slackDmMerge.ts`).
 */
export const hasRoomForHistory = (tx: Transaction, scope: ChannelScope) =>
  readLatestSequence(tx, scope).pipe(Effect.map(bandFits));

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
 * Whether Slack `ts` `a` is after `b` in microseconds, for the band's
 * sums; `false` when either is not of Slack's six decimals. Everywhere
 * else compares with `isSlackTsAfter` (`slackMessages.ts`), which takes any
 * fraction.
 */
const isTsAfterTs = (a: string, b: string) => {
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
 * The later of a copy's `fromTs` and `oldestTs`: its band takes only what
 * is after it (exclusive). For the copy, the progress it shows and the
 * server's reads.
 */
export const copyLowerTs = (copy: {
  readonly fromTs: string | null;
  readonly oldestTs: string;
}): string =>
  copy.fromTs !== null && isTsAfterTs(copy.fromTs, copy.oldestTs) ? copy.fromTs : copy.oldestTs;

/**
 * Where a copy up to `boundaryTs` reads down to: 180 days before
 * `nowMillis` or as far as the band holds below the boundary, whichever
 * is later. Answers the copy's `oldestTs` (exclusive), or `undefined`
 * when there is nothing to read at all (an empty channel's `0.000000`, or
 * a boundary not of Slack's shape). A copy whose `fromTs` is at or after
 * its boundary still runs: it copies nothing into its band, but it reads
 * the threads of earlier messages for replies posted since (see
 * `slackHistory.ts`).
 */
export const copyOldestTs = (boundaryTs: string, nowMillis: number): string | undefined => {
  const boundary = tsMicros(boundaryTs);
  if (boundary === undefined) {
    return undefined;
  }
  const now = BigInt(nowMillis) * 1000n;
  const daysBack = now - BigInt(historyCopyDays * 86_400) * microsPerSecond;
  // The band holds 2^44 - 2 microseconds below the boundary at most.
  const bandBottom = boundary - BigInt(historyBand - 2);
  const oldest = daysBack > bandBottom ? daysBack : bandBottom;
  return boundary <= oldest ? undefined : microsTs(oldest);
};

/**
 * Where a copy's replies stop (`slack_history_copies.replies_until`): the
 * moment the link's write is about to commit, by Postgres' clock
 * (`clock_timestamp()`, taken in the link's last statement, never the
 * transaction's start, which can be long before: the link waits for the
 * actor's row, the Slack lock and the channel's row), as a Slack `ts`,
 * five seconds late. Events are stored only for a committed link, so a
 * thread's reply posted before that sent an event Zeke did not keep and
 * the copy must take it; one posted after has a stored live event, which
 * must write it (with its mentions and follows). The five seconds cover
 * the commit itself and the skew between Slack's clock and Postgres'
 * (both kept by NTP), leaning on purpose toward copying: a reply posted
 * in the seconds after the link reaches nobody as a mention, rather than
 * being lost for want of an event.
 */
export const historyRepliesUntil = sql`trunc(extract(epoch from clock_timestamp() + interval '5 seconds'), 6)::text`;

/**
 * Inside the link's transaction, as its last statement: the copies it
 * made or resumed (`copyIds`) take their `replies_until` now, the moment
 * closest to the commit ({@link historyRepliesUntil}). One statement by
 * the copies' primary keys (step 13 of the lock order).
 */
export const stampRepliesUntil = (tx: Transaction, copyIds: ReadonlyArray<string>) =>
  copyIds.length === 0
    ? Effect.void
    : tx
        .update(slackHistoryCopies)
        .set({ repliesUntil: historyRepliesUntil })
        .where(inArray(slackHistoryCopies.id, [...copyIds]))
        .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * Inside a link's transaction, after the channel row's lock: reserves the
 * band for copying the Slack channel's messages from after `fromTs` (all
 * of them when `null`) up to the link's boundary, at most
 * {@link historyCopyDays} back, and records the copy. Answers its id, or
 * `null` when the band does not fit (`no-room`).
 *
 * The link commits with no boundary: the server reads the Slack channel's
 * newest message after the commit (`saveSlackLinkBoundary`), and live
 * events wait for it. The band is reserved all the same, now, under this
 * lock, and the copy starts once its link has a boundary
 * (`startSlackHistoryCopy`), however long the read takes (the hourly
 * sweep reads a failed one again); a boundary with nothing after `fromTs`
 * (an empty channel's `0.000000` among them) ends the copy with nothing
 * copied.
 *
 * The hidden row takes the next position of Zeke's rows, the link's place
 * by time, which the copy keeps as its `top_position`: every message it
 * copies at or before the boundary sits below it (`messagePositions.ts`).
 * One statement more, the channel's largest position.
 *
 * With `line` (a link to an existing channel), the hidden row is the
 * link's line: kind `slack-linked`, with the Slack channel's name, still
 * deleted (`deleted_at` set), so every page by sequence (the desktop
 * 0.1.6, a rolled-back Worker) reads it as the hidden row it always was,
 * and only the pages by position show it, at the link's place by time,
 * among the messages it copies below and the channel's own. A link that
 * made its channel passes none: the channel starts with the link, and its
 * row stays the plain hidden one. Each link, a pair linked again
 * included, writes its own row, so each has its own line. Answers the
 * line's sequence and position, for its notice.
 *
 * Four statements, in the lock order (the copy row before the channel's
 * messages): the latest sequence, the copy, the hidden row, the read
 * positions.
 */
export const reserveSlackHistory = (
  tx: Transaction,
  scope: ChannelScope,
  input: {
    readonly linkId: string;
    readonly fromTs: string | null;
    /**
     * For a link to an existing channel, or one auto-sync made: the Slack
     * channel's name, for its line, and whether auto-sync made it.
     */
    readonly line: { readonly slackChannelName: string; readonly automatic?: boolean } | null;
  },
): Effect.Effect<
  {
    readonly copyId: string;
    /** The line written, for a link given `line`. */
    readonly line: { readonly sequence: number; readonly position: number } | null;
  } | null,
  DatabaseError
> =>
  Effect.gen(function* () {
    const latest = yield* readLatestSequence(tx, scope);
    const top = latest + historyBand;
    const noRoom = !bandFits(latest);
    const topPosition = noRoom ? null : yield* nextLivePosition(tx, scope);
    const [copy] = yield* tx
      .insert(slackHistoryCopies)
      .values({
        workspaceId: scope.workspaceId,
        linkId: input.linkId,
        channelId: scope.channelId,
        top: noRoom ? latest + 1 : top,
        fromTs: input.fromTs,
        repliesUntil: historyRepliesUntil,
        topPosition,
        ...(noRoom ? { state: "failed" as const, failure: "no-room" as const } : {}),
      })
      .returning({ id: slackHistoryCopies.id })
      .pipe(Effect.mapError(toDatabaseError));
    if (copy === undefined) {
      return yield* Effect.die(new Error("Recording a history copy returned no row."));
    }
    if (topPosition === null) {
      return null;
    }
    const { line } = input;
    yield* tx
      .insert(messages)
      .values({
        workspaceId: scope.workspaceId,
        channelId: scope.channelId,
        sequence: top,
        authorUserId: null,
        clientMessageId: sql`gen_random_uuid()`,
        text: "",
        ...(line === null
          ? { kind: "text" as const }
          : {
              kind: "slack-linked" as const,
              event:
                line.automatic === true
                  ? { slackChannelName: line.slackChannelName, automatic: true }
                  : { slackChannelName: line.slackChannelName },
            }),
        deletedAt: sql`now()`,
        position: topPosition,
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
    return {
      copyId: copy.id,
      line: line === null ? null : { sequence: top, position: topPosition },
    };
  });

/** What a copy's row becomes when it ends `failed` with `failure`. */
export const failedCopy = (failure: (typeof slackHistoryFailures)[number]) => ({
  state: "failed" as const,
  failure,
  version: sql`${slackHistoryCopies.version} + 1`,
  movedAt: sql`now()`,
});

/**
 * The one way live events held for the history copy leave their hold
 * rows: the holds `where` names are deleted, and their inbox rows still
 * queued are due now. Answers the inbox ids made due, for the caller to
 * send to the live queue (a stopped copy's are left to the inbox's sweep
 * of due rows). Two statements through `slack_history_holds_held_idx`
 * (step 17 of the lock order).
 */
export const releaseHeldEvents = (
  tx: Transaction | ReturnType<typeof drizzleOf>,
  where: SQL,
): Effect.Effect<ReadonlyArray<string>, DatabaseError> =>
  Effect.gen(function* () {
    const left = yield* tx
      .delete(slackHistoryHolds)
      .where(where)
      .returning({ inboxId: slackHistoryHolds.inboxId })
      .pipe(Effect.mapError(toDatabaseError));
    if (left.length === 0) {
      return [];
    }
    const woken = yield* tx
      .update(slackInbox)
      .set({ nextTryAt: sql`now()` })
      .where(
        and(
          inArray(
            slackInbox.id,
            left.map((row) => row.inboxId),
          ),
          eq(slackInbox.state, "queued"),
        ),
      )
      .returning({ id: slackInbox.id })
      .pipe(Effect.mapError(toDatabaseError));
    return woken.map((row) => row.id);
  });

/**
 * Inside a write that holds the links `linkIds` (step 12 of the lock
 * order): their history copies still to do (or waiting for a boundary)
 * end `failed` with `failure`, so no step copies more (a step finds them
 * done with, `findSlackHistoryCopy`). Every write that turns a link off
 * calls it, in the same transaction. The live events held for them leave
 * their hold rows and are due now, and the live layer then drops what it
 * cannot place. One statement through `slack_history_copies_link_idx`
 * (step 13), then the holds and their inbox rows (17).
 */
export const stopSlackHistoryCopies = (
  tx: Transaction,
  linkIds: ReadonlyArray<string>,
  failure: (typeof slackHistoryFailures)[number],
) =>
  linkIds.length === 0
    ? Effect.void
    : Effect.gen(function* () {
        yield* tx
          .update(slackHistoryCopies)
          .set(failedCopy(failure))
          .where(
            and(
              inArray(slackHistoryCopies.linkId, [...linkIds]),
              inArray(slackHistoryCopies.state, ["queued", "copying"]),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        // Their held events leave their hold rows and are due now (step 17).
        yield* releaseHeldEvents(
          tx,
          sql`(${slackHistoryHolds.workspaceId}, ${slackHistoryHolds.slackChannelId}) in (
            select ${slackLinks.workspaceId}, ${slackLinks.slackChannelId} from ${slackLinks}
            where ${inArray(slackLinks.id, [...linkIds])})`,
        );
      });

/**
 * The failures a copy comes back from when the same pair is linked again:
 * its link was turned off, or its Slack channel closed, while it ran.
 * `now-private` and `no-room` are for good.
 */
const resumableFailures = ["unlinked", "slack-channel-closed"] as const;

/**
 * Inside the transaction that links a pair again, after its link row
 * (step 12): the link's copies that a turn-off stopped
 * ({@link resumableFailures}) go on. One that had started copies on in
 * its own band, below every later one, so its messages keep Slack's
 * order: `copying` again, and answered for the server to queue. One that
 * never started wrote nothing: it is deleted, and answered as where the
 * new copy starts from instead (`fromTs`, the earliest of them; `null`
 * for all of the channel), so its range is not lost; `undefined` when
 * there is none. Two statements through `slack_history_copies_link_idx`
 * (step 13).
 */
export const resumeSlackHistoryCopies = (tx: Transaction, linkId: string) =>
  Effect.gen(function* () {
    const resumed = yield* tx
      .update(slackHistoryCopies)
      .set({
        state: "copying",
        failure: null,
        // Replies posted while it was off sent no event Zeke kept.
        repliesUntil: historyRepliesUntil,
        version: sql`${slackHistoryCopies.version} + 1`,
        movedAt: sql`now()`,
      })
      .where(
        and(
          eq(slackHistoryCopies.linkId, linkId),
          eq(slackHistoryCopies.state, "failed"),
          inArray(slackHistoryCopies.failure, [...resumableFailures]),
          isNotNull(slackHistoryCopies.boundaryTs),
        ),
      )
      .returning({ id: slackHistoryCopies.id })
      .pipe(Effect.mapError(toDatabaseError));
    const unstarted = yield* tx
      .delete(slackHistoryCopies)
      .where(
        and(
          eq(slackHistoryCopies.linkId, linkId),
          eq(slackHistoryCopies.state, "failed"),
          inArray(slackHistoryCopies.failure, [...resumableFailures]),
          isNull(slackHistoryCopies.boundaryTs),
        ),
      )
      .returning({ fromTs: slackHistoryCopies.fromTs })
      .pipe(Effect.mapError(toDatabaseError));
    let fromTs: string | null | undefined = undefined;
    for (const copy of unstarted) {
      if (fromTs === undefined || copy.fromTs === null) {
        fromTs = copy.fromTs;
      } else if (fromTs !== null && isTsAfterTs(fromTs, copy.fromTs)) {
        fromTs = copy.fromTs;
      }
    }
    return { resumedIds: resumed.map((row) => row.id), fromTs };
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
  /** Why a `failed` copy stopped; absent otherwise. */
  readonly failure?: (typeof slackHistoryFailures)[number];
  /** Why a copy still to do is not moving now; absent while it moves. */
  readonly waiting?: (typeof slackHistoryWaitings)[number];
}

/**
 * The newest history copy of the link in `linkId`, as JSON for
 * {@link historyStatusOf}: one row from the end of
 * `slack_history_copies_link_idx`, for a select of links.
 */
export const latestHistoryOf = (linkId: AnyColumn) =>
  sql<unknown>`(select json_build_object(
      'state', copy.state, 'failure', copy.failure, 'waiting', copy.waiting,
      'boundaryTs', copy.boundary_ts,
      'fromTs', copy.from_ts,
      'oldestTs', copy.oldest_ts, 'walkTs', copy.walk_ts, 'walkDone', copy.walk_done)
    from ${slackHistoryCopies} as copy
    where copy.link_id = ${linkId}
    order by copy.created_at desc
    limit 1)`;

const isStoredCopy = (
  value: unknown,
): value is {
  readonly state: string;
  readonly boundaryTs: string | null;
  readonly fromTs: string | null;
  readonly oldestTs: string | null;
  readonly walkTs: string | null;
  readonly walkDone?: boolean;
  readonly failure?: unknown;
  readonly waiting?: unknown;
} =>
  typeof value === "object" &&
  value !== null &&
  "state" in value &&
  typeof value.state === "string" &&
  "boundaryTs" in value &&
  (value.boundaryTs === null || typeof value.boundaryTs === "string") &&
  "oldestTs" in value &&
  (value.oldestTs === null || typeof value.oldestTs === "string") &&
  "fromTs" in value &&
  (value.fromTs === null || typeof value.fromTs === "string") &&
  "walkTs" in value &&
  (value.walkTs === null || typeof value.walkTs === "string");

/** What {@link latestHistoryOf} read, as a status; `null` for a link with no copy. */
export const historyStatusOf = (value: unknown): SlackHistoryStatus | null => {
  if (!isStoredCopy(value)) {
    return null;
  }
  const status = historyStatusWithoutWaiting(value);
  const waiting = slackHistoryWaitingValues.find((known) => known === value.waiting);
  return status.state === "copying" && waiting !== undefined ? { ...status, waiting } : status;
};

const historyStatusWithoutWaiting = (value: {
  readonly state: string;
  readonly boundaryTs: string | null;
  readonly fromTs: string | null;
  readonly oldestTs: string | null;
  readonly walkTs: string | null;
  readonly walkDone?: boolean;
  readonly failure?: unknown;
}): SlackHistoryStatus => {
  const walk = value.walkTs === null ? undefined : tsMicros(value.walkTs);
  const since = walk === undefined ? null : new Date(Number(walk / 1000n)).toISOString();
  if (value.state === "done") {
    return { state: "done", percent: 100, since };
  }
  if (value.state === "failed") {
    const failure = slackHistoryFailureValues.find((known) => known === value.failure);
    return failure === undefined
      ? { state: "failed", percent: 0, since }
      : { state: "failed", percent: 0, since, failure };
  }
  if (value.boundaryTs === null || value.oldestTs === null) {
    // Waiting for the link's boundary.
    return { state: "copying", percent: 0, since };
  }
  const boundary = tsMicros(value.boundaryTs);
  const lower = tsMicros(copyLowerTs({ fromTs: value.fromTs, oldestTs: value.oldestTs }));
  if (value.walkDone === true) {
    // Only threads' replies are left.
    return { state: "copying", percent: 99, since };
  }
  if (boundary === undefined || lower === undefined || walk === undefined) {
    return { state: "copying", percent: 0, since };
  }
  const whole = boundary - lower;
  const covered = boundary - walk;
  const percent = whole <= 0n ? 0 : Math.min(99, Math.max(0, Number((covered * 100n) / whole)));
  return { state: "copying", percent, since };
};
