import { and, asc, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "../Database.ts";
import { slackInbox, slackLinks, slackPauses, slackWorkspaces } from "../schema.ts";
import { isSlackIdShape } from "./slackChannels.ts";
import { uuidShape } from "../workspaces.ts";

/**
 * The Slack events Zeke still has work for (`slack_inbox`), and Slack's
 * pauses (`slack_pauses`).
 *
 * The steps, each one statement:
 *
 * 1. The events address stores a signed event of a connected Slack
 *    workspace ({@link storeSlackEvent}), only for a Slack channel with an
 *    active link: Slack sends every message and reaction its connected
 *    people see, and those of any other channel (a private one's text
 *    included) are never kept. A second delivery of the same `event_id`
 *    adds nothing, nor does another delivery of the same message or
 *    reaction under another `event_id` (its `dedupe_key`: one Slack
 *    message can come through a person's subscription and the bot's):
 *    each is stored, and so worked, once. The route then hands the row's
 *    id to the live queue and answers Slack.
 * 2. The queue's consumer claims the rows of a batch
 *    ({@link claimSlackInboxRows}): only rows still `queued`, due, and
 *    held by no other consumer's lease, so a row sent to the queue twice
 *    is worked on once. A row still to do that it could not claim (a
 *    lease left by a batch that crashed, or not due yet) keeps its queue
 *    message, tried again once it can be claimed
 *    ({@link slackInboxRowsWaiting}).
 * 3. It settles each ({@link settleSlackInboxRow}): `done`, tried again
 *    later, or `failed` after {@link slackInboxMaxAttempts} or at once (a
 *    statement Postgres refuses for its data, which would be refused
 *    again); or held (an
 *    event of a link whose boundary is not read yet), which gives the
 *    claim's attempt back and is `failed` only once the row is
 *    {@link slackInboxHoldHours} old. A row done with keeps no payload:
 *    the event's text leaves the table at once.
 * 4. The hourly sweep sends the queue again the rows that have not moved
 *    for a while ({@link listStuckSlackInboxRows}: a queue message lost
 *    to a deploy), and deletes the rows done with three days ago
 *    ({@link pruneSlackInbox}), both bounded.
 *
 * Exceptions to design decision 1, each acting only on our own rows:
 * {@link storeSlackEvent} acts for a signed Slack event, whose team only
 * finds the connected `slack_workspaces` row; the rest act for nobody on
 * the ids those rows carry, and answer ids and Slack's own payload. What
 * an event may change is decided later, through a `LinkedChannel`
 * (`slackLinks.ts`).
 *
 * Nothing here logs; a payload can hold message text.
 */

/** How often a row is tried before it is `failed`. */
export const slackInboxMaxAttempts = 12;

/**
 * How long an event of a link whose boundary is not read yet is held. The
 * boundary is read right after the link commits, and the hourly sweep
 * reads it again after a failure (`listSlackLinksToRead`); an event held
 * past a day is `failed`. Most held events end as history's anyway: a
 * boundary read after them is at or after their message.
 */
export const slackInboxHoldHours = 24;

/** How long a consumer holds the rows it claimed: far longer than a batch takes. */
const leaseMinutes = 5;

/** How long a row may stay due without moving before the sweep sends it again. */
const stuckAfterMinutes = 10;

/** How long a row done with is kept, for Slack's retries to find (they come within hours). */
export const slackInboxKeepDays = 3;

/** One stored event as the consumer reads it. */
export interface SlackInboxRow {
  readonly id: string;
  readonly workspaceId: string;
  readonly eventType: string;
  readonly eventTime: number;
  readonly receivedAt: Date;
  readonly attempts: number;
  readonly payload: unknown;
}

/**
 * `value` as `jsonb` takes it: every string (keys included) without NUL
 * characters and with no lone surrogate (made U+FFFD), since `jsonb`
 * refuses both `\u0000` and a lone `\ud800`, whatever Slack sent.
 */
export const jsonbSafe = (value: unknown): unknown => {
  if (typeof value === "string") {
    return value.replaceAll("\u0000", "").toWellFormed();
  }
  if (Array.isArray(value)) {
    return value.map(jsonbSafe);
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [jsonbSafe(key), jsonbSafe(entry)]),
    );
  }
  return value;
};

/** What {@link storeSlackEvent} answered for a signed Slack event. */
export type StoreSlackEventResult =
  | { readonly kind: "stored"; readonly id: string }
  | { readonly kind: "duplicate" }
  | { readonly kind: "unlinked" };

/**
 * Stores Slack's event `eventId` for the Zeke workspace connected to Slack
 * team `teamId`, when Slack channel `slackChannelId` (the event's
 * `channel`, or a reaction's `item.channel`) has an active link there, and
 * answers:
 * - `{ kind: "stored", id }` for the new row, or an existing still-queued row
 *   from an earlier delivery (Slack retries when our answer was lost, and the
 *   queue message may have been lost with it), by its `event_id` or `dedupeKey`;
 * - `{ kind: "duplicate" }` when the event was already stored and settled;
 * - `{ kind: "unlinked" }` when no workspace is connected to that team, the
 *   channel has no active link (nothing of it is kept), or the ids are malformed.
 */
export const storeSlackEvent = (input: {
  readonly teamId: string;
  readonly slackChannelId: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly eventTime: number;
  readonly payload: unknown;
  /**
   * What the event is about, whatever delivered it (`slackEventDedupeKey`
   * in the server): a second event with the same key in the workspace
   * adds nothing. `null` stores it by its `event_id` alone.
   */
  readonly dedupeKey?: string | null;
}): Effect.Effect<StoreSlackEventResult, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (
      !isSlackIdShape(input.teamId) ||
      !isSlackIdShape(input.slackChannelId) ||
      !/^[A-Za-z0-9]{1,64}$/.test(input.eventId) ||
      !/^[a-z_.]{1,64}$/.test(input.eventType) ||
      !Number.isSafeInteger(input.eventTime)
    ) {
      return { kind: "unlinked" as const };
    }
    const dedupeKey =
      input.dedupeKey === undefined ||
      input.dedupeKey === null ||
      input.dedupeKey.length === 0 ||
      input.dedupeKey.length > 512
        ? null
        : input.dedupeKey;
    const drizzle = drizzleOf(yield* Database);
    const inserted = yield* drizzle
      .execute<{ readonly id: string }>(
        sql`insert into ${slackInbox}
            (workspace_id, event_id, event_type, event_time, payload, dedupe_key)
          select ${slackWorkspaces.workspaceId}, ${input.eventId}, ${input.eventType},
            ${input.eventTime}, ${JSON.stringify(jsonbSafe(input.payload))}::jsonb, ${dedupeKey}
          from ${slackWorkspaces}
          where ${slackWorkspaces.slackTeamId} = ${input.teamId}
            and ${slackWorkspaces.status} = 'connected'
            and exists (select 1 from ${slackLinks}
              where ${slackLinks.workspaceId} = ${slackWorkspaces.workspaceId}
                and ${slackLinks.slackChannelId} = ${input.slackChannelId}
                and ${slackLinks.status} = 'active')
          on conflict do nothing
          returning id`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (inserted[0] !== undefined) {
      return { kind: "stored" as const, id: inserted[0].id };
    }
    // The same delivery again, or the same message through another one:
    // re-enqueue if still queued, or recognize as already settled.
    const [stored] = yield* drizzle
      .execute<{ readonly id: string; readonly state: string }>(
        storedSlackEventStatement({ ...input, dedupeKey }),
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (stored === undefined) {
      return { kind: "unlinked" as const };
    }
    return stored.state === "queued"
      ? { kind: "stored" as const, id: stored.id }
      : { kind: "duplicate" as const };
  }).pipe(Effect.withSpan("storeSlackEvent"));

/**
 * The existing row that an event already stored: by its `event_id`
 * (`slack_inbox_event_id_idx`), or by its `dedupeKey` in the workspace
 * connected to Slack team `teamId` (`slack_inbox_dedupe_idx`). For
 * {@link storeSlackEvent}, and its plan test.
 */
export const storedSlackEventStatement = (input: {
  readonly teamId: string;
  readonly eventId: string;
  readonly dedupeKey: string | null;
}) =>
  sql`select id, state from ${slackInbox}
    where event_id = ${input.eventId}
    ${
      input.dedupeKey === null
        ? sql``
        : sql`union all
      select inbox.id, inbox.state from ${slackInbox} as inbox
      join ${slackWorkspaces} as connected on connected.workspace_id = inbox.workspace_id
      where connected.slack_team_id = ${input.teamId}
        and connected.status = 'connected'
        and inbox.dedupe_key = ${input.dedupeKey}`
    }
    limit 1`;

/**
 * Claims the rows `ids` that are still to do, due, and not held by
 * another consumer: each takes one more attempt and a lease. Answers the
 * rows claimed, in the order Slack's events happened (`event_time`, then
 * arrival), which is the order the consumer works in.
 */
export const claimSlackInboxRows = (
  ids: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<SlackInboxRow>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const wanted = ids.filter((id) => uuidShape.test(id));
    if (wanted.length === 0) {
      return [];
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .update(slackInbox)
      .set({
        attempts: sql`${slackInbox.attempts} + 1`,
        leaseUntil: sql`now() + make_interval(mins => ${leaseMinutes})`,
      })
      .where(
        and(
          inArray(slackInbox.id, wanted),
          eq(slackInbox.state, "queued"),
          lte(slackInbox.nextTryAt, sql`now()`),
          or(isNull(slackInbox.leaseUntil), lt(slackInbox.leaseUntil, sql`now()`)),
        ),
      )
      .returning({
        id: slackInbox.id,
        workspaceId: slackInbox.workspaceId,
        eventType: slackInbox.eventType,
        eventTime: slackInbox.eventTime,
        receivedAt: slackInbox.receivedAt,
        attempts: slackInbox.attempts,
        payload: slackInbox.payload,
      })
      .pipe(Effect.mapError(toDatabaseError));
    return rows.toSorted(
      (a, b) =>
        a.eventTime - b.eventTime ||
        a.receivedAt.getTime() - b.receivedAt.getTime() ||
        (a.id < b.id ? -1 : 1),
    );
  }).pipe(Effect.withSpan("claimSlackInboxRows"));

/**
 * For the rows of `ids` still to do that a claim did not take: how many
 * seconds until one can be claimed (its lease ends, or it is due), at
 * least 1. A row leased by a batch that crashed, or not due yet, keeps
 * its queue message this way, rather than waiting for the hourly sweep.
 * One statement by the primary key.
 */
export const slackInboxRowsWaiting = (
  ids: ReadonlyArray<string>,
): Effect.Effect<ReadonlyMap<string, number>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const wanted = ids.filter((id) => uuidShape.test(id));
    if (wanted.length === 0) {
      return new Map();
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({
        id: slackInbox.id,
        seconds: sql<number>`greatest(1, ceil(extract(epoch from (greatest(
          ${slackInbox.nextTryAt}, coalesce(${slackInbox.leaseUntil}, ${slackInbox.nextTryAt})
        ) - now()))))::int`,
      })
      .from(slackInbox)
      .where(and(inArray(slackInbox.id, wanted), eq(slackInbox.state, "queued")))
      .pipe(Effect.mapError(toDatabaseError));
    return new Map(rows.map((row) => [row.id, row.seconds]));
  }).pipe(Effect.withSpan("slackInboxRowsWaiting"));

/** How a row's work ended. */
export type SlackInboxOutcome =
  | { readonly kind: "done" }
  /** Try again in `delaySeconds`, or give up once the row took its last attempt. */
  | { readonly kind: "retry"; readonly delaySeconds: number }
  /**
   * Try again in `delaySeconds` without counting this attempt: the link's
   * boundary is not read yet. Given up once the row is
   * {@link slackInboxHoldHours} old.
   */
  | { readonly kind: "hold"; readonly delaySeconds: number }
  /** Give up now: trying again would fail the same way. */
  | { readonly kind: "failed" };

/** Where a settled row is: due again, done with, or given up. */
export type SlackInboxSettled = "queued" | "done" | "failed";

/**
 * Settles a row this consumer claimed: `done` (its payload emptied), or
 * due again in `delaySeconds`, or `failed` (payload emptied too) when that
 * was its last attempt or the outcome says so, or held (its attempt given
 * back) until it is too old. Answers where the row is now (`done` too for
 * a row no longer this consumer's).
 */
export const settleSlackInboxRow = (
  id: string,
  outcome: SlackInboxOutcome,
): Effect.Effect<SlackInboxSettled, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(id)) {
      // "done" here means no longer this consumer's: nothing to come back for.
      return "done";
    }
    const drizzle = drizzleOf(yield* Database);
    if (outcome.kind === "done" || outcome.kind === "failed") {
      const [row] = yield* drizzle
        .update(slackInbox)
        .set({
          state: outcome.kind,
          doneAt: sql`now()`,
          leaseUntil: null,
          payload: sql`'{}'::jsonb`,
        })
        .where(and(eq(slackInbox.id, id), eq(slackInbox.state, "queued")))
        .returning({ state: slackInbox.state })
        .pipe(Effect.mapError(toDatabaseError));
      return row?.state === "failed" ? "failed" : "done";
    }
    const delay = Math.min(Math.max(Math.ceil(outcome.delaySeconds), 1), 24 * 60 * 60);
    if (outcome.kind === "hold") {
      const tooOld = sql`${slackInbox.receivedAt} < now() - make_interval(hours => ${slackInboxHoldHours})`;
      const [held] = yield* drizzle
        .update(slackInbox)
        .set({
          attempts: sql`greatest(${slackInbox.attempts} - 1, 0)`,
          state: sql`case when ${tooOld} then 'failed' else 'queued' end`,
          doneAt: sql`case when ${tooOld} then now() end`,
          payload: sql`case when ${tooOld} then '{}'::jsonb else ${slackInbox.payload} end`,
          nextTryAt: sql`now() + make_interval(secs => ${delay})`,
          leaseUntil: null,
        })
        .where(and(eq(slackInbox.id, id), eq(slackInbox.state, "queued")))
        .returning({ state: slackInbox.state })
        .pipe(Effect.mapError(toDatabaseError));
      // No row updated: it is no longer this consumer's ("done" for the caller).
      return held === undefined ? "done" : held.state;
    }
    const [row] = yield* drizzle
      .update(slackInbox)
      .set({
        state: sql`case when ${slackInbox.attempts} >= ${slackInboxMaxAttempts} then 'failed' else 'queued' end`,
        doneAt: sql`case when ${slackInbox.attempts} >= ${slackInboxMaxAttempts} then now() end`,
        payload: sql`case when ${slackInbox.attempts} >= ${slackInboxMaxAttempts} then '{}'::jsonb else ${slackInbox.payload} end`,
        nextTryAt: sql`now() + make_interval(secs => ${delay})`,
        leaseUntil: null,
      })
      .where(and(eq(slackInbox.id, id), eq(slackInbox.state, "queued")))
      .returning({ state: slackInbox.state })
      .pipe(Effect.mapError(toDatabaseError));
    // No row updated: it is no longer this consumer's ("done" for the caller).
    return row === undefined ? "done" : row.state;
  }).pipe(Effect.withSpan("settleSlackInboxRow"));

/**
 * The condition that keeps a sweep to `onlyWorkspaceIds`, or none for
 * every workspace: tests share one Postgres, and a sweep of one test must
 * not take another's rows.
 */
const onlyWorkspaces = (
  column: typeof slackInbox.workspaceId | typeof slackPauses.workspaceId,
  onlyWorkspaceIds: ReadonlyArray<string> | undefined,
) =>
  onlyWorkspaceIds === undefined
    ? undefined
    : inArray(
        column,
        onlyWorkspaceIds.filter((id) => uuidShape.test(id)),
      );

/**
 * At most `limit` rows still to do that have been due for a while with no
 * consumer on them, oldest first: their queue message was lost (a deploy,
 * a failure to send). Through `slack_inbox_due_idx`. `onlyWorkspaceIds`
 * keeps it to those workspaces.
 */
export const listStuckSlackInboxRows = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ id: slackInbox.id })
      .from(slackInbox)
      .where(
        and(
          eq(slackInbox.state, "queued"),
          lt(slackInbox.nextTryAt, sql`now() - make_interval(mins => ${stuckAfterMinutes})`),
          or(isNull(slackInbox.leaseUntil), lt(slackInbox.leaseUntil, sql`now()`)),
          onlyWorkspaces(slackInbox.workspaceId, input.onlyWorkspaceIds),
        ),
      )
      .orderBy(asc(slackInbox.nextTryAt))
      .limit(input.limit)
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.id);
  }).pipe(Effect.withSpan("listStuckSlackInboxRows"));

/**
 * Deletes at most `limit` rows done with (or failed) more than
 * {@link slackInboxKeepDays} days ago, through `slack_inbox_done_idx`,
 * and Slack's pauses that ended (`slack_pauses`, a handful per workspace
 * at most). `onlyWorkspaceIds` keeps it to those workspaces. Answers how
 * many rows of the inbox went.
 */
export const pruneSlackInbox = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<number, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const only = onlyWorkspaces(slackInbox.workspaceId, input.onlyWorkspaceIds);
    yield* drizzle
      .delete(slackPauses)
      .where(
        and(
          lt(slackPauses.pausedUntil, sql`now()`),
          onlyWorkspaces(slackPauses.workspaceId, input.onlyWorkspaceIds),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const rows = yield* drizzle
      .execute<{ readonly id: string }>(
        sql`delete from ${slackInbox} where id in (
          select id from ${slackInbox}
          where state <> 'queued'
            and done_at < now() - make_interval(days => ${slackInboxKeepDays})
            ${only === undefined ? sql`` : sql`and ${only}`}
          order by done_at
          limit ${input.limit}
        ) returning id`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.length;
  }).pipe(Effect.withSpan("pruneSlackInbox"));

/** A Web API method's name, as `slack_pauses_method_check` takes it. */
const methodShape = /^[a-z]+\.[A-Za-z.]+$/;

/**
 * How many seconds are left of Slack's pause of `method` in the workspace,
 * or 0 when it is not paused (https://docs.slack.dev/apis/web-api/rate-limits).
 */
export const slackPauseLeft = (
  workspaceId: string,
  method: string,
): Effect.Effect<number, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(workspaceId) || !methodShape.test(method)) {
      return 0;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        left: sql<number>`ceil(extract(epoch from (${slackPauses.pausedUntil} - now())))`.mapWith(
          Number,
        ),
      })
      .from(slackPauses)
      .where(and(eq(slackPauses.workspaceId, workspaceId), eq(slackPauses.method, method)))
      .pipe(Effect.mapError(toDatabaseError));
    return Math.max(row?.left ?? 0, 0);
  }).pipe(Effect.withSpan("slackPauseLeft"));

/** Saves Slack's `Retry-After` for `method` in the workspace, never shortening a longer pause. */
export const pauseSlackMethod = (
  workspaceId: string,
  method: string,
  seconds: number,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(workspaceId) || !methodShape.test(method)) {
      return;
    }
    const wait = Math.min(Math.max(Math.ceil(seconds), 1), 60 * 60);
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .insert(slackPauses)
      .values({
        workspaceId,
        method,
        pausedUntil: sql`now() + make_interval(secs => ${wait})`,
      })
      .onConflictDoUpdate({
        target: [slackPauses.workspaceId, slackPauses.method],
        set: { pausedUntil: sql`greatest(${slackPauses.pausedUntil}, excluded.paused_until)` },
      })
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("pauseSlackMethod"));
