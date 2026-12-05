import { mentionClaimsOf } from "@zeke/shared/mentionClaims";
import { maxReactionsPerMessage } from "@zeke/shared/reactionEmoji";
import { maxRecentRepliers } from "@zeke/shared/threadSummaries";
import {
  type AnyColumn,
  and,
  asc,
  eq,
  inArray,
  lt,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { Clock, Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import {
  copyOldestTs,
  failedCopy,
  historySequenceOf,
  microsTs,
  releaseHeldEvents,
  tsMicros,
} from "../historyBand.ts";
import { latestChangeOf } from "../latestSequence.ts";
import { copiedPositionWanted, evenPositions, nextLivePositions } from "../messagePositions.ts";
import { isKeptAtSlackTs, keptAtSlackTs, retentionFloorMicros } from "../messageRetention.ts";
import { readLatestSequence } from "../messageRows.ts";
import { resolveMentionsOfMany, slackWriterPeople } from "../mentions.ts";
import {
  channels,
  messages,
  slackHistoryCopies,
  slackHistoryHolds,
  slackInbox,
  slackLinks,
  slackMessages,
  slackChannels,
  slackPeople,
  slackReactions,
  slackWorkspaces,
  type ChannelKind,
  type slackHistoryFailures,
  type slackHistoryHoldKinds,
  type slackHistoryWaitings,
  slackLiveReadsWaiting,
  type StoredLinkPreview,
  type StoredMentions,
  workspaceMembers,
} from "../schema.ts";
import { findLinkedChannelOfLink, type LinkedChannel } from "./slackLinks.ts";
import {
  isSlackTs,
  isSlackTsAfter,
  lockLinked,
  lockLinkedWithAuthors,
  mappedIn,
  placeOf,
  scopeOf,
  type SlackLinkChanged,
  type SlackPersonGone,
  type SlackAuthorRef,
  type SlackWritePlace,
} from "./slackMessages.ts";
import { isSlackIdShape } from "./slackChannels.ts";
import { insertSlackFiles, type SlackFileInput } from "./slackFiles.ts";
import { activeMember, uuidShape } from "../workspaces.ts";

/**
 * The copy of a linked Slack channel's history into its Zeke channel
 * (`slack_history_copies`). The link reserved the copy's sequences
 * (`historyBand.ts`); the server's history queue runs it a step at a time
 * (`apps/server/src/slack/slackHistory.ts`), and each step saves here, in
 * one transaction:
 *
 * 1. The server finds the copy and its link ({@link findSlackHistoryCopy}),
 *    only while the link receives messages: active, for a connected
 *    workspace, its Slack channel not deleted, archived or gone. A copy
 *    whose link is off, or whose Slack channel is deleted, ends `failed`
 *    (`unlinked` or `slack-channel-closed`, {@link failSlackHistoryCopy},
 *    which releases its holds); one whose Slack channel is archived or
 *    gone waits (`waiting: archived`), and the hourly sweep sends it
 *    again until the channel reopens. The step that saves re-checks both
 *    under the channel lock, so a copy never writes into such a link.
 *    Every write that turns a link off also fails its copies
 *    (`stopSlackHistoryCopies`), and linking the pair again resumes them
 *    (`resumeSlackHistoryCopies` in `historyBand.ts`).
 * 2. It reads one page of Slack's main list before `walk_ts` (newest
 *    first), or the replies still to read of the threads of messages the
 *    walk has read (`threads`), within a bound, and reads them into
 *    Zeke's Markdown. A thread is read from the step after its parent's,
 *    to its newest reply, whatever the reply's time.
 * 3. {@link saveSlackHistoryStep} writes what the map does not know yet,
 *    each message at the sequence its `ts` names, with its map row, its
 *    reactions, and its thread's summary, stamped with the channel's next
 *    changes, and moves the copy on (`walk_ts`, `threads`, `version`). A
 *    step saves only over the version it read, so a queue message
 *    delivered twice saves nothing twice; the next step goes on from what
 *    was saved, so a copy stopped anywhere (a restart, a deploy, a lost
 *    message) goes on where it was.
 *
 * The boundary and replies. The boundary is the channel's newest
 * top-level message when it was linked, read after the link committed
 * (`slackLinks.ts`), so a thread's replies can be newer than it and older
 * than the link: Slack sent no event for them that Zeke kept. So a reply
 * belongs to the copy by its parent's `ts`: the copy takes every reply of
 * every thread it reads, up to the link's time (`replies_until`, see
 * `historyRepliesUntil`; a later reply has a live event, which writes it
 * after the thread is read). One at or before the boundary goes into the
 * band like any copied message; one after it takes the channel's next
 * sequence above the band (`SlackHistoryMessage.aboveBand`), in the
 * thread's order, once its parent is known to be in Zeke, and is a copied
 * message (no mention row, no `thread_reads`, its `created_at` its `ts`'s
 * time, never moving the link's `last_seen_ts`) but for `slack_history`,
 * which is false: the history line and the desktop's late inserts go by
 * the band alone, and it sits among live messages, which the rooms tell
 * apps of with a fact-free `ChannelMessage`. The map makes a live event of
 * the same reply a no-op. A link made again walks on below its `fromTs`
 * to its `oldest_ts`, copying nothing there, to read the threads of
 * earlier messages that got replies while it was off (`latest_reply`
 * after `fromTs`, or unknown), from `fromTs` on.
 *
 * What a copied message is: a message from Slack as the live layer writes
 * it (`slackMessages.ts`: as author the member matched to the Slack person
 * and active at the step's write, read under a share lock of the person's
 * row, as `lockLinked` reads it for a live message, so a match changed
 * meanwhile is either read here or rewrites the row after; the Slack
 * person always; `client_message_id` from the Slack channel and `ts`), with
 * `slack_history` set and its `created_at` the `ts`'s own time. Its
 * mentions show (`messages.mentions`) but count for nobody: no
 * `message_mentions` row, no notification, and no `thread_reads` row, so
 * a copied thread is never "New". The live layer skips every top-level
 * `ts` at or before the link's boundary and every reply of a thread a
 * copy still reads, so the two never write the same message; the map's
 * key is the backstop, and a `ts` the map knows (a message deleted before
 * Zeke saw it, or a copy already saved) is skipped.
 *
 * Live events held for the copy (`slack_history_holds`, the live layer's
 * `HeldForHistory`; the hold of every event while a link has no boundary
 * yet is another mechanism, `HeldForBoundary`). A hold row says what the
 * event waits for (`kind`):
 *
 * - `thread`: every event about a reply of a thread a running copy has
 *   still to read (a parent its walk reaches and has not read, or a
 *   thread in `threads`): the reply itself, at or after the boundary, its
 *   edit, a reaction. It is released by the step that finishes the thread
 *   (its walk passed the parent and the thread left `threads`), so it is
 *   worked after every reply the copy took, in order: one the copy wrote
 *   is found in the map, one posted since is written live, after them.
 * - `message`: an edit or a reaction (added or taken back) of a top-level
 *   message at or before the boundary that the copy has not written yet:
 *   the step may have read it before the change, and would then write the
 *   earlier state. It is released by the step that writes it.
 *
 * {@link holdSlackEventForHistory} holds such an event under the channel
 * lock only while it still has to wait (else it answers `ready`, and the
 * event is worked at once); its inbox row stays `queued` but is due only
 * {@link historyHoldHours} later, and the try it took is given back. The
 * step that releases it does so in its own transaction, under the same
 * lock, so an event held just before is woken by it and one held after
 * finds nothing to wait for. A copy that ends wakes every event of its
 * channel; a `message` event that still finds no message then is older
 * than the copy reaches (or a message the copy skips), and the live layer
 * drops it. At most {@link maxSlackHistoryHolds} are held per workspace;
 * past that an event is tried again later, as one held for its boundary
 * is. The hourly sweep sends a held event again once it is due, so an
 * event whose copy stopped (an unlink, nobody left who can read) is
 * settled within hours.
 *
 * Lock order (the header of `slackConnections.ts`): the channel row for
 * update, then a step's authors and reactors for share, the Slack
 * channel's row for share and the link row (`lockLinkedWithAuthors`,
 * steps 2, 8, 10 and 12), then the copy row (13), then `slack_messages`
 * (15), the channel's messages and reactions (16), then
 * `slack_history_holds` and their `slack_inbox` rows (17).
 *
 * Exception to design decision 1: the steps act for nobody, on the id of
 * our own copy row that our own queue message carried, through a
 * {@link LinkedChannel} built only from an active link of a connected
 * workspace (`findLinkedChannelOfLink`). Nothing here logs.
 */

/** A thread whose replies a copy still has to read: its parent's `ts`, and the last reply copied. */
/**
 * A thread whose replies a copy still has to read: its parent's `ts`, the
 * `oldest` its read asks from (exclusive; `null` from the parent), and
 * Slack's cursor for the next page of that read (`null` for the first).
 */
export interface SlackHistoryThread {
  readonly ts: string;
  readonly after: string | null;
  readonly cursor?: string | null;
}

/** A copy as a step reads it. */
export interface SlackHistoryCopy {
  readonly id: string;
  readonly top: number;
  readonly boundaryTs: string;
  readonly fromTs: string | null;
  readonly oldestTs: string;
  readonly walkTs: string | null;
  /** Whether the main list is read down to where the copy stops. */
  readonly walkDone: boolean;
  /** The newest reply `ts` the copy takes: the link's commit, see `historyRepliesUntil`. */
  readonly repliesUntil: string;
  readonly threads: ReadonlyArray<SlackHistoryThread>;
  readonly version: number;
}

/** A copy not started yet: its link's boundary was not read when it was made (see `reserveSlackHistory`). */
export interface UnstartedSlackHistoryCopy {
  readonly id: string;
  /** How long ago the link made it. */
  readonly waitedSeconds: number;
}

const isThread = (value: unknown): value is SlackHistoryThread =>
  typeof value === "object" &&
  value !== null &&
  "ts" in value &&
  typeof value.ts === "string" &&
  "after" in value &&
  (value.after === null || typeof value.after === "string") &&
  (!("cursor" in value) || value.cursor === null || typeof value.cursor === "string");

/**
 * The copy `copyId` still to do, with its link's {@link LinkedChannel}, or
 * `undefined` when it is done, failed or gone. A copy not started yet
 * (every copy starts so: its link commits with no boundary) comes as
 * `unstarted`. A copy whose link no longer receives messages (turned off,
 * its workspace disconnected, its Slack channel deleted, archived or
 * gone) comes as `closed`, with why, for the server to end it
 * ({@link failSlackHistoryCopy}). Two statements by primary keys.
 */
export const findSlackHistoryCopy = (
  copyId: string,
): Effect.Effect<
  | { readonly kind: "started"; readonly copy: SlackHistoryCopy; readonly linked: LinkedChannel }
  | {
      readonly kind: "unstarted";
      readonly copy: UnstartedSlackHistoryCopy;
      readonly linked: LinkedChannel;
    }
  | { readonly kind: "closed"; readonly failure: ClosedLinkFailure }
  /** Its Slack channel is archived or not seen: the copy waits for it (`markSlackHistoryWaiting`). */
  | { readonly kind: "archived" }
  | undefined,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(copyId)) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        id: slackHistoryCopies.id,
        linkId: slackHistoryCopies.linkId,
        top: slackHistoryCopies.top,
        boundaryTs: slackHistoryCopies.boundaryTs,
        fromTs: slackHistoryCopies.fromTs,
        oldestTs: slackHistoryCopies.oldestTs,
        walkTs: slackHistoryCopies.walkTs,
        walkDone: slackHistoryCopies.walkDone,
        repliesUntil: slackHistoryCopies.repliesUntil,
        threads: slackHistoryCopies.threads,
        version: slackHistoryCopies.version,
        waitedSeconds:
          sql<number>`extract(epoch from now() - ${slackHistoryCopies.createdAt})`.mapWith(Number),
      })
      .from(slackHistoryCopies)
      .where(
        and(
          eq(slackHistoryCopies.id, copyId),
          inArray(slackHistoryCopies.state, ["queued", "copying"]),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return undefined;
    }
    const linked = yield* findLinkedChannelOfLink(row.linkId);
    if (linked === "slack-channel-archived") {
      return { kind: "archived" } as const;
    }
    if (typeof linked === "string") {
      return { kind: "closed", failure: linked } as const;
    }
    const { linkId: _linkId, threads, boundaryTs, oldestTs, waitedSeconds, ...rest } = row;
    if (boundaryTs === null || oldestTs === null) {
      return { kind: "unstarted", copy: { id: row.id, waitedSeconds }, linked } as const;
    }
    return {
      kind: "started",
      copy: {
        ...rest,
        boundaryTs,
        oldestTs,
        threads: Array.isArray(threads) ? threads.filter(isThread) : [],
      },
      linked,
    } as const;
  }).pipe(Effect.withSpan("findSlackHistoryCopy"));

/** Why a copy ends when its link no longer receives messages. */
export type ClosedLinkFailure = Extract<
  (typeof slackHistoryFailures)[number],
  "unlinked" | "slack-channel-closed"
>;

/**
 * Whether link `linkId` still receives messages: active, for a
 * connected workspace, its Slack channel not deleted, archived or gone
 * (the rule of `findLinkedChannel`).
 */
const linkReceives = (linkId: AnyColumn | SQL) => sql`exists (
  select 1 from ${slackLinks} as link
  join ${slackWorkspaces} as connected
    on connected.workspace_id = link.workspace_id and connected.status = 'connected'
  join ${slackChannels} as slack_channel
    on slack_channel.workspace_id = link.workspace_id
    and slack_channel.slack_channel_id = link.slack_channel_id
    and not (slack_channel.gone or slack_channel.is_deleted or slack_channel.is_archived)
  where link.id = ${linkId} and link.status = 'active')`;

/**
 * Ends copy `copyId`, `failed` with `failure`, when its link no longer
 * receives messages, which this statement reads again (a link made
 * active again meanwhile keeps its copy): {@link findSlackHistoryCopy}
 * found it `closed`. One statement by the copy's primary key; the copy
 * row alone is locked. Answers whether it ended the copy, and the rows it
 * wrote that the rooms are still to hear of (two statements more). The events
 * held for it are left to the hourly sweep (`stopSlackHistoryCopies`
 * says why). Linking the pair again resumes it
 * (`resumeSlackHistoryCopies`).
 */
export const failSlackHistoryCopy = (
  copyId: string,
  failure: ClosedLinkFailure,
): Effect.Effect<
  { readonly ended: boolean; readonly untold: UntoldSlackHistoryRows | null },
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(copyId)) {
      return { ended: false, untold: null };
    }
    const drizzle = drizzleOf(yield* Database);
    const ended = yield* drizzle
      .update(slackHistoryCopies)
      .set(failedCopy(failure))
      .where(
        and(
          eq(slackHistoryCopies.id, copyId),
          inArray(slackHistoryCopies.state, ["queued", "copying"]),
          sql`not ${linkReceives(slackHistoryCopies.linkId)}`,
        ),
      )
      .returning({
        workspaceId: slackHistoryCopies.workspaceId,
        channelId: slackHistoryCopies.channelId,
        linkId: slackHistoryCopies.linkId,
        untoldLowest: slackHistoryCopies.untoldLowest,
      })
      .pipe(Effect.mapError(toDatabaseError));
    const [row] = ended;
    if (row === undefined) {
      return { ended: false, untold: null };
    }
    const [link] = yield* drizzle
      .select({ slackChannelId: slackLinks.slackChannelId })
      .from(slackLinks)
      .where(eq(slackLinks.id, row.linkId))
      .pipe(Effect.mapError(toDatabaseError));
    if (link !== undefined) {
      yield* releaseHolds(drizzle, row.workspaceId, link.slackChannelId);
    }
    return { ended: true, untold: yield* untoldOf(drizzle, row, row.untoldLowest) };
  }).pipe(Effect.withSpan("failSlackHistoryCopy"));

/**
 * Inside a step's transaction, after `lockLinked` answered nothing: the
 * linked Slack channel's state, to tell a link turned off (`open`) from a
 * deleted Slack channel (`deleted`) and one archived or not seen by the
 * last read (`archived`, which may come back). One statement by the Slack
 * channel's key.
 */
const slackChannelStateOf = (tx: Transaction, linked: LinkedChannel) =>
  tx
    .select({
      gone: slackChannels.gone,
      isDeleted: slackChannels.isDeleted,
      isArchived: slackChannels.isArchived,
    })
    .from(slackChannels)
    .where(
      and(
        eq(slackChannels.workspaceId, linked.workspaceId),
        eq(slackChannels.slackChannelId, linked.slackChannelId),
      ),
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]): "open" | "deleted" | "archived" => {
        if (row?.isDeleted === true) {
          return "deleted";
        }
        if (row === undefined || row.gone || row.isArchived) {
          return "archived";
        }
        return "open";
      }),
    );

/** Copy `copyId` still to do waits, for `reason`, until a step saves (one statement). */
const markWaiting = (
  tx: Pick<Transaction, "update">,
  copyId: string,
  reason: (typeof slackHistoryWaitings)[number],
) =>
  tx
    .update(slackHistoryCopies)
    .set({ waiting: reason, movedAt: sql`now()` })
    .where(
      and(
        eq(slackHistoryCopies.id, copyId),
        inArray(slackHistoryCopies.state, ["queued", "copying"]),
      ),
    )
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * Copy `copyId`, still to do, is not moving for `reason` (Slack asked to
 * wait, nobody can read the channel, its Slack channel is archived, its
 * boundary is not read yet): the
 * window says so (`SlackHistory.waiting`) until a step saves. Its
 * `moved_at` moves too, so the hourly sweep sends it again in turn, never
 * first every time. One statement by the primary key.
 */
export const markSlackHistoryWaiting = (
  copyId: string,
  reason: (typeof slackHistoryWaitings)[number],
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(copyId)) {
      return;
    }
    yield* markWaiting(drizzleOf(yield* Database), copyId, reason);
  }).pipe(Effect.withSpan("markSlackHistoryWaiting"));

/**
 * The live events held for a stopped copy's channel leave their hold rows
 * and are due now (the live layer then drops what it cannot place),
 * rather than waiting hours for the sweep. Two statements through
 * `slack_history_holds_held_idx`.
 */
const releaseHolds = (
  tx: Transaction | ReturnType<typeof drizzleOf>,
  workspaceId: string,
  slackChannelId: string,
) => {
  const where = and(
    eq(slackHistoryHolds.workspaceId, workspaceId),
    eq(slackHistoryHolds.slackChannelId, slackChannelId),
  );
  return where === undefined ? Effect.void : releaseHeldEvents(tx, where).pipe(Effect.asVoid);
};

/**
 * Ends copy `copyId` for good, `failed` with `bad-data`: a step's write
 * that Postgres refuses for its data (a check, a bad value) would fail
 * the same way every time. Its held events are released. One transaction
 * by the copy's primary key and its link's Slack channel.
 */
export const giveUpSlackHistoryCopy = (
  copyId: string,
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(copyId)) {
      return false;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const [ended] = yield* tx
          .update(slackHistoryCopies)
          .set(failedCopy("bad-data"))
          .where(
            and(
              eq(slackHistoryCopies.id, copyId),
              inArray(slackHistoryCopies.state, ["queued", "copying"]),
            ),
          )
          .returning({
            workspaceId: slackHistoryCopies.workspaceId,
            linkId: slackHistoryCopies.linkId,
          })
          .pipe(Effect.mapError(toDatabaseError));
        if (ended === undefined) {
          return false;
        }
        const [link] = yield* tx
          .select({ slackChannelId: slackLinks.slackChannelId })
          .from(slackLinks)
          .where(eq(slackLinks.id, ended.linkId))
          .pipe(Effect.mapError(toDatabaseError));
        if (link !== undefined) {
          yield* releaseHolds(tx, ended.workspaceId, link.slackChannelId);
        }
        return true;
      }),
    );
  }).pipe(Effect.withSpan("giveUpSlackHistoryCopy"));

/** How long a live read's wait counts (a row older is taken for one left behind). */
const liveReadWaitMinutes = 15;

/**
 * A live event's read of `method` in the workspace waits (the method is
 * paused, or Slack just refused it for its rate): noted, so the history
 * copy leaves the method's next call to it (`slackLiveReadWaiting`). One
 * upsert.
 */
export const noteSlackLiveReadWaiting = (
  workspaceId: string,
  method: string,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    yield* drizzleOf(yield* Database)
      .insert(slackLiveReadsWaiting)
      .values({ workspaceId, method })
      .onConflictDoNothing()
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("noteSlackLiveReadWaiting"));

/** A live read of `method` in the workspace answered: nothing waits on it now. One delete. */
export const clearSlackLiveReadWaiting = (
  workspaceId: string,
  method: string,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    yield* drizzleOf(yield* Database)
      .delete(slackLiveReadsWaiting)
      .where(
        and(
          eq(slackLiveReadsWaiting.workspaceId, workspaceId),
          eq(slackLiveReadsWaiting.method, method),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("clearSlackLiveReadWaiting"));

/**
 * Whether a live read of `method` in the workspace waits for its turn
 * (noted within {@link liveReadWaitMinutes}): the history copy then does
 * not spend a call of it. One primary-key read.
 */
export const slackLiveReadWaiting = (
  workspaceId: string,
  method: string,
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const rows = yield* drizzleOf(yield* Database)
      .select({ since: slackLiveReadsWaiting.since })
      .from(slackLiveReadsWaiting)
      .where(
        and(
          eq(slackLiveReadsWaiting.workspaceId, workspaceId),
          eq(slackLiveReadsWaiting.method, method),
          sql`${slackLiveReadsWaiting.since} > now() - make_interval(mins => ${liveReadWaitMinutes})`,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.length > 0;
  }).pipe(Effect.withSpan("slackLiveReadWaiting"));

/**
 * Inside a step's transaction: ends copy `copyId` `failed` with `failure`
 * (step 13), for a link the step found turned off or a Slack channel it
 * found closed under the channel lock. One statement.
 */
const endCopy = (tx: Transaction, copyId: string, failure: ClosedLinkFailure) =>
  tx
    .update(slackHistoryCopies)
    .set(failedCopy(failure))
    .where(
      and(
        eq(slackHistoryCopies.id, copyId),
        inArray(slackHistoryCopies.state, ["queued", "copying"]),
      ),
    )
    .returning({ untoldLowest: slackHistoryCopies.untoldLowest })
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => row?.untoldLowest ?? null),
    );

/**
 * Rows a copy that stopped wrote since its last telling (`untold_lowest`):
 * the rooms are still to hear of them, with the channel's latest change.
 */
export interface UntoldSlackHistoryRows {
  readonly place: SlackWritePlace;
  readonly change: number | null;
  readonly lowestSequence: number;
}

/**
 * What a stopped copy still has to tell, read in the transaction that
 * stopped it: `null` when every row it wrote was told. Two statements
 * when there is something: the channel's visibility and latest change.
 */
const untoldOf = (
  tx: Pick<Transaction, "select" | "execute">,
  scope: { readonly workspaceId: string; readonly channelId: string },
  untoldLowest: number | null,
): Effect.Effect<UntoldSlackHistoryRows | null, DatabaseError> =>
  Effect.gen(function* () {
    if (untoldLowest === null) {
      return null;
    }
    const [channel] = yield* tx
      .select({ visibility: channels.visibility })
      .from(channels)
      .where(and(eq(channels.id, scope.channelId), eq(channels.workspaceId, scope.workspaceId)))
      .pipe(Effect.mapError(toDatabaseError));
    if (channel === undefined) {
      return null;
    }
    const [latest] = yield* tx
      .execute<{ readonly change: string | number | null }>(
        sql`select ${latestChangeOf(scope.workspaceId, scope.channelId)} as change`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return {
      place: { ...scope, visibility: channel.visibility },
      change:
        latest?.change === null || latest?.change === undefined ? null : Number(latest.change),
      lowestSequence: untoldLowest,
    };
  });

/**
 * What a step's lock answers when the link moved since it was found
 * (`SlackLinkChanged`: a channel's visibility, or its Slack channel made
 * private while its Zeke channel is public), or a Slack person the step
 * read is gone (`SlackPersonGone`): `changed`, so nothing is written and
 * the server finds the link, and reads the people, again.
 */
const changedIfLinkMoved = <A, R>(
  effect: Effect.Effect<A, DatabaseError | SlackLinkChanged | SlackPersonGone, R>,
) =>
  effect.pipe(
    Effect.catchTags({
      SlackLinkChanged: () => Effect.succeed("changed" as const),
      SlackPersonGone: () => Effect.succeed("changed" as const),
    }),
  );

/**
 * Inside a step's transaction, with what `lockLinked` answered: `open`
 * with the locked channel while the link receives messages; `archived`,
 * the copy marked waiting, for a Slack channel archived or gone; else the
 * copy ends `failed` (`unlinked` for a link turned off or a workspace
 * disconnected, `slack-channel-closed` for a Slack channel deleted) in
 * the same transaction, its holds released, so a step never writes into
 * a link that no longer receives.
 */
const closedUnderLock = <C>(
  tx: Transaction,
  linked: LinkedChannel,
  copyId: string,
  channel: C | undefined | "changed",
): Effect.Effect<
  | { readonly kind: "open"; readonly channel: C }
  | {
      readonly kind: "closed";
      readonly failure: ClosedLinkFailure;
      readonly untold: UntoldSlackHistoryRows | null;
    }
  | { readonly kind: "archived" }
  | { readonly kind: "changed" },
  DatabaseError
> =>
  Effect.gen(function* () {
    if (channel === "changed") {
      return { kind: "changed" } as const;
    }
    if (channel !== undefined) {
      return { kind: "open", channel } as const;
    }
    // The lock answers nothing for a link turned off and for a Slack
    // channel closed alike, and for a link whose Slack channel took a new
    // id since the step found it (`mergeChannelIds` moves the link and its
    // map): that one still receives, and the step finds it again.
    const [now] = yield* tx
      .execute<{ readonly receives: boolean }>(
        sql`select ${linkReceives(sql`${linked.linkId}::uuid`)} as receives`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (now?.receives === true) {
      return { kind: "changed" } as const;
    }
    const state = yield* slackChannelStateOf(tx, linked);
    if (state === "archived") {
      // Archived, or not seen by the last read: it may come back, so the
      // copy waits for it, and the hourly sweep sends it again.
      yield* markWaiting(tx, copyId, "archived");
      return { kind: "archived" } as const;
    }
    const failure: ClosedLinkFailure = state === "open" ? "unlinked" : "slack-channel-closed";
    const untold = yield* untoldOf(tx, linked, yield* endCopy(tx, copyId, failure));
    yield* releaseHolds(tx, linked.workspaceId, linked.slackChannelId);
    return { kind: "closed", failure, untold } as const;
  });

/** What {@link startSlackHistoryCopy} did. */
export type SlackHistoryStartOutcome =
  /** The copy has its boundary and where it stops: its steps can run. */
  | { readonly kind: "started" }
  /** Nothing to copy: the copy is done, and `woken` are the events of its channel that waited. */
  | {
      readonly kind: "done";
      readonly place: SlackWritePlace;
      readonly woken: ReadonlyArray<string>;
    }
  /** Started or ended by another delivery. */
  | { readonly kind: "stale" }
  /** Its link no longer receives messages: the copy ended `failed` with `failure`. */
  | {
      readonly kind: "closed";
      readonly failure: ClosedLinkFailure;
      readonly untold: UntoldSlackHistoryRows | null;
    }
  /** The link moved since it was found (`SlackLinkChanged`): nothing written; find it again. */
  | { readonly kind: "changed" }
  /** Its Slack channel is archived or not seen: nothing written; the copy waits. */
  | { readonly kind: "archived" };

/**
 * Starts the unstarted copy `copyId` from its link's boundary
 * (`linked.boundaryTs`, read when the step found it): sets the copy's
 * boundary and where it stops (180 days before now, `copyOldestTs`). A
 * boundary with nothing to read (an empty Slack channel's `0.000000`) ends
 * the copy `done`. A link with no boundary yet starts nothing (`stale`): the
 * server waits for it. One transaction: the channel and the link, then
 * the copy row, then, when it ends, the events that waited (the lock
 * order of the top).
 */
export const startSlackHistoryCopy = (
  linked: LinkedChannel,
  copyId: string,
): Effect.Effect<SlackHistoryStartOutcome, DatabaseError, Database> =>
  Effect.gen(function* () {
    const boundaryTs = linked.boundaryTs;
    if (boundaryTs === null || !isSlackTs(boundaryTs)) {
      return { kind: "stale" } as const;
    }
    const nowMillis = yield* Clock.currentTimeMillis;
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const closed = yield* closedUnderLock(
          tx,
          linked,
          copyId,
          yield* lockLinked(tx, linked, null).pipe(changedIfLinkMoved),
        );
        if (closed.kind !== "open") {
          return closed;
        }
        const { channel } = closed;
        const [copy] = yield* tx
          .select({ fromTs: slackHistoryCopies.fromTs })
          .from(slackHistoryCopies)
          .where(
            and(
              eq(slackHistoryCopies.id, copyId),
              eq(slackHistoryCopies.linkId, linked.linkId),
              inArray(slackHistoryCopies.state, ["queued", "copying"]),
              sql`${slackHistoryCopies.boundaryTs} is null`,
            ),
          )
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (copy === undefined) {
          return { kind: "stale" } as const;
        }
        // Not past the channel's "Keep messages" either: what is older
        // would only be deleted again (`messageRetention.ts`).
        const oldestTs = laterThanFloor(
          copyOldestTs(boundaryTs, nowMillis),
          boundaryTs,
          yield* retentionFloorMicros(tx, linked),
        );
        if (oldestTs !== undefined) {
          yield* tx
            .update(slackHistoryCopies)
            .set({
              boundaryTs,
              oldestTs,
              waiting: null,
              version: sql`${slackHistoryCopies.version} + 1`,
              movedAt: sql`now()`,
            })
            .where(eq(slackHistoryCopies.id, copyId))
            .pipe(Effect.mapError(toDatabaseError));
          return { kind: "started" } as const;
        }
        yield* tx
          .update(slackHistoryCopies)
          .set({
            state: "done",
            doneAt: sql`now()`,
            version: sql`${slackHistoryCopies.version} + 1`,
            movedAt: sql`now()`,
          })
          .where(eq(slackHistoryCopies.id, copyId))
          .pipe(Effect.mapError(toDatabaseError));
        const woken = yield* wakeHeld(tx, linked, "all");
        return { kind: "done", place: placeOf(linked, channel.visibility), woken } as const;
      }),
    );
  }).pipe(Effect.withSpan("startSlackHistoryCopy"));

/**
 * A copy's `oldestTs` moved up to the channel's retention cutoff `floor`
 * (microseconds, `null` for none) when that is later; `undefined` when
 * nothing is left to read below `boundaryTs`.
 */
const laterThanFloor = (
  oldestTs: string | undefined,
  boundaryTs: string,
  floor: bigint | null,
): string | undefined => {
  const oldest = oldestTs === undefined ? undefined : tsMicros(oldestTs);
  const boundary = tsMicros(boundaryTs);
  if (oldest === undefined || boundary === undefined || floor === null || floor <= oldest) {
    return oldestTs;
  }
  return floor >= boundary ? undefined : microsTs(floor);
};

/**
 * The `ts`es a running copy covers: its own once started, else the ones
 * it will take when it starts from its link's boundary (as
 * {@link startSlackHistoryCopy} does); `undefined` when it covers none or
 * its link has no boundary yet (a live event is held until it has one).
 */
const rangeOf = (
  copy: {
    readonly top: number;
    readonly boundaryTs: string | null;
    readonly fromTs: string | null;
    readonly oldestTs: string | null;
  },
  linked: LinkedChannel,
  nowMillis: number,
) => {
  if (copy.boundaryTs !== null && copy.oldestTs !== null) {
    return { ...copy, boundaryTs: copy.boundaryTs, oldestTs: copy.oldestTs };
  }
  if (linked.boundaryTs === null || !isSlackTs(linked.boundaryTs)) {
    return undefined;
  }
  const oldestTs = copyOldestTs(linked.boundaryTs, nowMillis);
  return oldestTs === undefined ? undefined : { ...copy, boundaryTs: linked.boundaryTs, oldestTs };
};

/** A running copy as the holds read it. */
interface RunningCopy {
  readonly top: number;
  readonly boundaryTs: string | null;
  readonly fromTs: string | null;
  readonly oldestTs: string | null;
  readonly walkTs: string | null;
  readonly walkDone: boolean;
  readonly threads: unknown;
}

/**
 * The link's copies still to do, as the holds read them. One statement
 * through `slack_history_copies_link_idx`.
 */
const runningCopiesOf = (db: Pick<Transaction, "select">, linked: LinkedChannel) =>
  db
    .select({
      top: slackHistoryCopies.top,
      boundaryTs: slackHistoryCopies.boundaryTs,
      fromTs: slackHistoryCopies.fromTs,
      oldestTs: slackHistoryCopies.oldestTs,
      walkTs: slackHistoryCopies.walkTs,
      walkDone: slackHistoryCopies.walkDone,
      threads: slackHistoryCopies.threads,
    })
    .from(slackHistoryCopies)
    .where(
      and(
        eq(slackHistoryCopies.linkId, linked.linkId),
        inArray(slackHistoryCopies.state, ["queued", "copying"]),
      ),
    )
    .pipe(Effect.mapError(toDatabaseError));

/**
 * Whether a copy with no range yet waits for its link's boundary: neither
 * it nor its link has one. Its link's live events are held for the
 * boundary anyway, so it counts as covering everything.
 */
const awaitsBoundary = (copy: RunningCopy, linked: LinkedChannel) =>
  copy.boundaryTs === null && linked.boundaryTs === null;

/** Whether a running copy is to write message `ts` into its band (see `rangeOf`). */
const writesTs = (copy: RunningCopy, linked: LinkedChannel, ts: string, nowMillis: number) => {
  const range = rangeOf(copy, linked, nowMillis);
  return range === undefined
    ? awaitsBoundary(copy, linked)
    : historySequenceOf(range, ts) !== undefined;
};

/**
 * Whether a running copy has still to read every reply of the thread of
 * parent `parentTs` (see the top): a parent its walk reaches (after
 * `oldest_ts`, at or before the boundary) that the walk has not read yet,
 * or whose thread it is still reading. A copy not started yet judges from
 * its link's boundary, as its start will; one whose link has no boundary
 * yet counts as pending (its live events are held for the boundary
 * anyway).
 */
const readsThread = (
  copy: RunningCopy,
  linked: LinkedChannel,
  parentTs: string,
  nowMillis: number,
) => {
  const range = rangeOf(copy, linked, nowMillis);
  if (range === undefined) {
    return awaitsBoundary(copy, linked);
  }
  if (isSlackTsAfter(parentTs, range.boundaryTs) || !isSlackTsAfter(parentTs, range.oldestTs)) {
    return false;
  }
  const threads = Array.isArray(copy.threads) ? copy.threads.filter(isThread) : [];
  if (threads.some((thread) => thread.ts === parentTs)) {
    return true;
  }
  if (copy.walkDone) {
    return false;
  }
  return copy.walkTs === null || isSlackTsAfter(copy.walkTs, parentTs);
};

/**
 * Whether a history copy of the link that still runs has yet to read
 * every reply of the thread of parent `parentTs`: the live layer leaves
 * every reply of such a thread to the copy (written in its band at or
 * before the boundary, above it after), and holds the
 * events about them until the copy is done with the thread. One
 * statement, without a lock: the hold that follows reads it again under
 * the channel lock.
 */
export const slackHistoryReadsThread = (
  linked: LinkedChannel,
  parentTs: string,
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!isSlackTs(parentTs)) {
      return false;
    }
    const nowMillis = yield* Clock.currentTimeMillis;
    const running = yield* runningCopiesOf(drizzleOf(yield* Database), linked);
    return running.some((copy) => readsThread(copy, linked, parentTs, nowMillis));
  }).pipe(Effect.withSpan("slackHistoryReadsThread"));

/** How long a held event waits before the hourly sweep sends it again whatever happened. */
const historyHoldHours = 6;

/** The most live events that may be held for history copies in one workspace. */
export const maxSlackHistoryHolds = 1000;

/** What {@link holdSlackEventForHistory} did. */
export type SlackHistoryHoldOutcome =
  /** The event is held until the copy writes its message or reads its thread. */
  | "held"
  /** Nothing to wait for any more (the message is written, the thread read): work it at once. */
  | "ready"
  /** No copy that will write the message runs (or the link is gone): it will never come. */
  | "not-copying"
  /** {@link maxSlackHistoryHolds} events are held already: try the event again later. */
  | "full";

/**
 * Holds the live event of inbox row `inboxId` (see the top) until a
 * running copy of the linked channel writes Slack message `heldTs`
 * (`message`) or reads every reply of the thread of parent `heldTs`
 * (`thread`). One transaction, in the lock order: the channel and the
 * link, a read of the link's running copies (and, for a message, of the
 * map), the count, then the hold row and the inbox row, which is left
 * `queued`, due {@link historyHoldHours} later, its lease ended and the
 * try it took given back.
 */
export const holdSlackEventForHistory = (
  linked: LinkedChannel,
  input: {
    readonly inboxId: string;
    readonly heldTs: string;
    readonly kind: (typeof slackHistoryHoldKinds)[number];
  },
): Effect.Effect<SlackHistoryHoldOutcome, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.inboxId) || !isSlackTs(input.heldTs)) {
      return "not-copying";
    }
    const nowMillis = yield* Clock.currentTimeMillis;
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const channel = yield* lockLinked(tx, linked, null).pipe(changedIfLinkMoved);
        if (channel === "changed") {
          // The live layer finds the link again and decides afresh.
          return "ready" as const;
        }
        if (channel === undefined) {
          return "not-copying" as const;
        }
        const running = yield* runningCopiesOf(tx, linked);
        if (input.kind === "thread") {
          if (!running.some((copy) => readsThread(copy, linked, input.heldTs, nowMillis))) {
            return "ready" as const;
          }
        } else {
          if (!running.some((copy) => writesTs(copy, linked, input.heldTs, nowMillis))) {
            return "not-copying" as const;
          }
          if ((yield* mappedIn(tx, linked, [input.heldTs])).length > 0) {
            return "ready" as const;
          }
        }
        const [counted] = yield* tx
          .execute<{ readonly held: number }>(
            sql`select count(*)::int as held from (
              select 1 from ${slackHistoryHolds} as hold
              join ${slackInbox} as row on row.id = hold.inbox_id and row.state = 'queued'
              where hold.workspace_id = ${linked.workspaceId}::uuid
                and hold.inbox_id <> ${input.inboxId}::uuid
              limit ${maxSlackHistoryHolds}
            ) as held`,
            "objects",
          )
          .pipe(Effect.mapError(toDatabaseError));
        if ((counted?.held ?? 0) >= maxSlackHistoryHolds) {
          return "full" as const;
        }
        yield* tx
          .insert(slackHistoryHolds)
          .values({
            inboxId: input.inboxId,
            workspaceId: linked.workspaceId,
            slackChannelId: linked.slackChannelId,
            heldTs: input.heldTs,
            kind: input.kind,
          })
          .onConflictDoUpdate({
            target: slackHistoryHolds.inboxId,
            set: {
              slackChannelId: linked.slackChannelId,
              heldTs: input.heldTs,
              kind: input.kind,
              createdAt: sql`now()`,
            },
          })
          .pipe(Effect.mapError(toDatabaseError));
        const held = yield* tx
          .update(slackInbox)
          .set({
            nextTryAt: sql`now() + make_interval(hours => ${historyHoldHours})`,
            attempts: sql`greatest(${slackInbox.attempts} - 1, 0)`,
            leaseUntil: null,
          })
          .where(
            and(
              eq(slackInbox.id, input.inboxId),
              eq(slackInbox.workspaceId, linked.workspaceId),
              eq(slackInbox.state, "queued"),
            ),
          )
          .returning({ id: slackInbox.id })
          .pipe(Effect.mapError(toDatabaseError));
        return held.length > 0 ? ("held" as const) : ("not-copying" as const);
      }),
    );
  }).pipe(Effect.withSpan("holdSlackEventForHistory"));

/**
 * What a step releases: the events held for the messages it wrote
 * (`messages`), and those held for threads it is done reading: every
 * thread whose parent its walk has now passed (at or after `walkTs`, or
 * all once `walkDone`) and that is not still in `threads`. `"all"` when
 * the copy ends.
 */
type Released =
  | "all"
  | {
      readonly messages: ReadonlyArray<string>;
      readonly walkTs: string | null;
      readonly walkDone: boolean;
      readonly threads: ReadonlyArray<string>;
    };

/** The hold rows of `message` events for one of `messagesTs`. */
const heldForMessages = (messagesTs: ReadonlyArray<string>) =>
  messagesTs.length === 0
    ? sql`false`
    : and(
        eq(slackHistoryHolds.kind, "message"),
        inArray(slackHistoryHolds.heldTs, [...messagesTs]),
      );

/** The hold rows of `thread` events whose thread the walk passed and `threads` no longer holds. */
const heldForThreadsDone = (
  walkTs: string | null,
  walkDone: boolean,
  threads: ReadonlyArray<string>,
) =>
  !walkDone && walkTs === null
    ? sql`false`
    : and(
        eq(slackHistoryHolds.kind, "thread"),
        walkDone ? undefined : sql`${slackHistoryHolds.heldTs}::numeric >= ${walkTs}::numeric`,
        threads.length === 0 ? undefined : notInArray(slackHistoryHolds.heldTs, [...threads]),
      );

/**
 * Inside a step's transaction, holding the channel lock: the events of the
 * linked channel `released` names leave their hold rows and are due now.
 * Answers their inbox rows, for the server to send to the live queue once
 * the transaction committed. Two statements through
 * `slack_history_holds_held_idx`, at most {@link maxSlackHistoryHolds} rows.
 */
const wakeHeld = (
  tx: Transaction,
  linked: LinkedChannel,
  released: Released,
): Effect.Effect<ReadonlyArray<string>, DatabaseError> => {
  const where = and(
    eq(slackHistoryHolds.workspaceId, linked.workspaceId),
    eq(slackHistoryHolds.slackChannelId, linked.slackChannelId),
    released === "all"
      ? undefined
      : or(
          heldForMessages(released.messages),
          heldForThreadsDone(released.walkTs, released.walkDone, released.threads),
        ),
  );
  return where === undefined ? Effect.succeed([]) : releaseHeldEvents(tx, where);
};

/**
 * The Slack people of the linked channel's workspace that a page's
 * authors and reactors are, by Slack user id or bot id (`ids`), with the
 * active member matched to each: the server keeps them to choose whom it
 * still has to read from Slack (`users.info`, `bots.info`). One statement
 * through `slack_people`'s unique indexes, for a whole page of messages.
 * Who a step writes as author or reactor is read again under its lock
 * (`saveSlackHistoryStep`), never taken from here.
 */
export const findSlackAuthors = (
  linked: LinkedChannel,
  ids: { readonly slackUserIds: ReadonlyArray<string>; readonly botIds: ReadonlyArray<string> },
): Effect.Effect<
  {
    readonly byUser: ReadonlyMap<string, SlackAuthorRef>;
    readonly byBot: ReadonlyMap<string, SlackAuthorRef>;
  },
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const slackUserIds = [...new Set(ids.slackUserIds.filter(isSlackIdShape))];
    const botIds = [...new Set(ids.botIds.filter(isSlackIdShape))];
    if (slackUserIds.length === 0 && botIds.length === 0) {
      return { byUser: new Map(), byBot: new Map() };
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({
        slackPersonId: slackPeople.id,
        slackUserId: slackPeople.slackUserId,
        botId: slackPeople.botId,
        matchedUserId: workspaceMembers.userId,
      })
      .from(slackPeople)
      .leftJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.workspaceId, slackPeople.workspaceId),
          eq(workspaceMembers.userId, slackPeople.matchedUserId),
          activeMember,
        ),
      )
      .where(
        and(
          eq(slackPeople.workspaceId, linked.workspaceId),
          sql`(${slackUserIds.length === 0 ? sql`false` : inArray(slackPeople.slackUserId, slackUserIds)}
            or ${botIds.length === 0 ? sql`false` : inArray(slackPeople.botId, botIds)})`,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const byUser = new Map<string, SlackAuthorRef>();
    const byBot = new Map<string, SlackAuthorRef>();
    for (const row of rows) {
      const ref = { slackPersonId: row.slackPersonId, matchedUserId: row.matchedUserId };
      if (row.slackUserId !== null) {
        byUser.set(row.slackUserId, ref);
      }
      if (row.botId !== null) {
        byBot.set(row.botId, ref);
      }
    }
    return { byUser, byBot };
  }).pipe(Effect.withSpan("findSlackAuthors"));

/** One Slack message a step copies, already read into Zeke's Markdown. */
export interface SlackHistoryMessage {
  readonly ts: string;
  /** The Slack thread's parent for a reply; `null` for a message of the main list. */
  readonly threadTs: string | null;
  /** A reply Slack also showed in the channel (`thread_broadcast`). */
  readonly alsoInChannel: boolean;
  readonly text: string;
  /** `null` only for a parent Slack shows as deleted (a tombstone with replies). */
  readonly author: SlackAuthorRef | null;
  readonly deleted: boolean;
  readonly openInSlackUrl: string | null;
  readonly clientMessageId: string;
  /** Its text's version, for the order of later edits: `edited.ts`, else its `ts`. */
  readonly versionTs: string;
  /**
   * A reply after the boundary, posted before the link (see the top):
   * written at the channel's next sequence, above the band, with every
   * other trait of a copied message.
   */
  readonly aboveBand: boolean;
  /** Whether Slack shows replies under it: a parent deleted meanwhile is kept for them. */
  readonly hasReplies: boolean;
  /** Its standard emoji reactions, by who reacted. */
  readonly reactions: ReadonlyArray<{ readonly emoji: string; readonly reactor: SlackAuthorRef }>;
  /** Its Slack files, for the file copy (`slackFiles.ts`); its text may be empty when it has some. */
  readonly files: ReadonlyArray<SlackFileInput>;
  /** Slack's own unfurls of its links (`linkPreviews.ts`); `null` for none. */
  readonly linkPreviews: ReadonlyArray<StoredLinkPreview> | null;
}

/** What {@link saveSlackHistoryStep} did. */
export type SlackHistoryStepOutcome =
  | {
      readonly kind: "saved";
      readonly place: SlackWritePlace;
      /**
       * The channel's latest sequence when the step wrote replies after the
       * boundary (above the band), for the rooms' `ChannelMessage`; else
       * `null`.
       */
      readonly aboveBandSequence: number | null;
      /** The position of that highest reply, for the same notice; `null` with none. */
      readonly aboveBandPosition: number | null;
      /** How many messages it wrote. */
      readonly copied: number;
      /**
       * The channel's latest change after it, or `null` when it wrote
       * nothing and does not tell; when it tells, the channel's latest
       * change whatever it wrote.
       */
      readonly change: number | null;
      /**
       * When it tells, the lowest main-list sequence written since the last
       * telling (by this step or earlier ones), or `null` for none; `null`
       * when it does not tell.
       */
      readonly lowestMainSequence: number | null;
      /** The inbox rows of the live events it released (or, done, every one of its channel). */
      readonly woken: ReadonlyArray<string>;
      /** Whether to tell the rooms now: at most once a minute, and when the copy is done. */
      readonly tell: boolean;
      readonly done: boolean;
      /** The messages it wrote that have Slack files to copy, for the file copy. */
      readonly filesQueued: ReadonlyArray<string>;
    }
  /** Another step saved first (a queue message delivered twice), or the copy ended. */
  | { readonly kind: "stale" }
  /** Its link no longer receives messages: the copy ended `failed` with `failure`, nothing written. */
  | {
      readonly kind: "closed";
      readonly failure: ClosedLinkFailure;
      readonly untold: UntoldSlackHistoryRows | null;
    }
  /** The link moved since it was found (`SlackLinkChanged`): nothing written; find it again. */
  | { readonly kind: "changed" }
  /** Its Slack channel is archived or not seen: nothing written; the copy waits. */
  | { readonly kind: "archived" };

/** How often a copy tells the rooms at most while it runs (`told_at`). */
const tellEverySeconds = 60;

/** The time of a Slack `ts`. */
const dateOfTs = (ts: string) => new Date(Number((tsMicros(ts) ?? 0n) / 1000n));

/**
 * Saves one step of copy `copyId` (see the top), in one transaction, over
 * the `version` the step read: `messages` (each parent before its
 * replies), and where the copy stands after it (`walkTs`, `threads`,
 * `done`).
 *
 * A link found turned off, or its Slack channel closed, under the
 * channel lock ends the copy instead and writes nothing (`closed`).
 *
 * Statements: the channel, the step's authors and reactors (one, for
 * share), the link, the Slack channel's row, the copy, the map's rows
 * for the step's `ts`es and parents, the latest change, one to resolve the
 * mentions of each text that has some, the main list's insert, the
 * replies' insert, the map's insert, at most two for reactions, one for
 * the threads' summaries, the copy's update, and the wake of the live
 * events that waited (one, and one more when any did): about fifteen,
 * whatever the number of messages, which the server bounds.
 */
export const saveSlackHistoryStep = (
  linked: LinkedChannel,
  input: {
    readonly copyId: string;
    readonly version: number;
    readonly messages: ReadonlyArray<SlackHistoryMessage>;
    /**
     * The `ts`es of the step's messages with nothing to show (no text and
     * no file): recorded as skipped in the map (`empty`), as live does, so
     * a reply to one settles at once.
     */
    readonly skipped: ReadonlyArray<string>;
    readonly walkTs: string | null;
    readonly walkDone: boolean;
    readonly threads: ReadonlyArray<SlackHistoryThread>;
    readonly done: boolean;
  },
): Effect.Effect<SlackHistoryStepOutcome, DatabaseError, Database> =>
  Effect.gen(function* () {
    const people = input.messages.flatMap((message) => [
      ...(message.author === null ? [] : [message.author.slackPersonId]),
      ...message.reactions.map((reaction) => reaction.reactor.slackPersonId),
    ]);
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const closed = yield* closedUnderLock(
          tx,
          linked,
          input.copyId,
          yield* lockLinkedWithAuthors(tx, linked, null, people).pipe(changedIfLinkMoved),
        );
        if (closed.kind !== "open") {
          return closed;
        }
        const { channel } = closed;
        const [copy] = yield* tx
          .select({
            top: slackHistoryCopies.top,
            topPosition: slackHistoryCopies.topPosition,
            boundaryTs: slackHistoryCopies.boundaryTs,
            fromTs: slackHistoryCopies.fromTs,
            oldestTs: slackHistoryCopies.oldestTs,
            state: slackHistoryCopies.state,
            version: slackHistoryCopies.version,
            untoldLowest: slackHistoryCopies.untoldLowest,
            tellDue: sql<boolean>`${slackHistoryCopies.toldAt} is null
              or ${slackHistoryCopies.toldAt} < now() - make_interval(secs => ${tellEverySeconds})`,
          })
          .from(slackHistoryCopies)
          .where(
            and(
              eq(slackHistoryCopies.id, input.copyId),
              eq(slackHistoryCopies.linkId, linked.linkId),
            ),
          )
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (
          copy === undefined ||
          copy.version !== input.version ||
          copy.state === "done" ||
          copy.state === "failed" ||
          copy.boundaryTs === null ||
          copy.oldestTs === null
        ) {
          return { kind: "stale" } as const;
        }
        const range = { ...copy, boundaryTs: copy.boundaryTs, oldestTs: copy.oldestTs };
        const wanted = input.messages.flatMap((message): ReadonlyArray<CopiedPlace> => {
          if (message.aboveBand) {
            return message.threadTs !== null && isSlackTsAfter(message.ts, range.boundaryTs)
              ? [{ message, sequence: "next", topPosition: null }]
              : [];
          }
          const sequence = historySequenceOf(range, message.ts);
          return sequence === undefined
            ? []
            : [{ message, sequence, topPosition: copy.topPosition }];
        });
        const written = yield* writeCopied(tx, linked, channel.kind, wanted, channel.authors, {
          fillSkipped: false,
          placeOf: (ts) => {
            const sequence = historySequenceOf(range, ts);
            return sequence === undefined
              ? undefined
              : { sequence, topPosition: copy.topPosition, aboveBand: false };
          },
        });
        yield* recordSkipped(
          tx,
          linked,
          input.skipped.filter((ts) => historySequenceOf(range, ts) !== undefined),
        );
        // The lowest main-list sequence written since the last telling: a
        // step that does not tell keeps it for the one that does.
        const untold =
          copy.untoldLowest === null
            ? written.lowestMainSequence
            : written.lowestMainSequence === null
              ? copy.untoldLowest
              : Math.min(copy.untoldLowest, written.lowestMainSequence);
        const tell = input.done || (copy.tellDue && (written.copied > 0 || untold !== null));
        // Telling covers every change up to now: the channel's latest when
        // this step wrote nothing (a copy done after steps that did not tell).
        const change =
          !tell || written.change !== null ? written.change : yield* latestChangeNow(tx, linked);
        yield* tx
          .update(slackHistoryCopies)
          .set({
            walkTs: input.walkTs,
            walkDone: input.walkDone,
            threads: input.threads,
            state: input.done ? "done" : "copying",
            doneAt: input.done ? sql`now()` : null,
            copiedCount: sql`${slackHistoryCopies.copiedCount} + ${written.copied}`,
            version: sql`${slackHistoryCopies.version} + 1`,
            movedAt: sql`now()`,
            toldAt: tell ? sql`now()` : sql`${slackHistoryCopies.toldAt}`,
            untoldLowest: tell ? null : untold,
            waiting: null,
          })
          .where(eq(slackHistoryCopies.id, input.copyId))
          .pipe(Effect.mapError(toDatabaseError));
        const woken = yield* wakeHeld(
          tx,
          linked,
          input.done
            ? "all"
            : {
                messages: [...written.writtenTses, ...input.skipped],
                walkTs: input.walkTs,
                walkDone: input.walkDone,
                threads: input.threads.map((thread) => thread.ts),
              },
        );
        const outcome: SlackHistoryStepOutcome = {
          kind: "saved",
          place: placeOf(linked, channel.visibility),
          aboveBandSequence: written.aboveBandSequence,
          aboveBandPosition: written.aboveBandPosition,
          copied: written.copied,
          change,
          lowestMainSequence: tell ? untold : null,
          woken,
          tell,
          done: input.done,
          filesQueued: written.filesQueued,
        };
        return outcome;
      }),
    );
  }).pipe(Effect.withSpan("saveSlackHistoryStep"));

/**
 * The map rows of messages Zeke does not carry (nothing to show): no
 * message, a `skipped_at` with the reason `empty`, unless the map knows
 * the `ts` already (step 15). One statement at most.
 */
const recordSkipped = (tx: Transaction, linked: LinkedChannel, tses: ReadonlyArray<string>) =>
  tses.length === 0
    ? Effect.void
    : tx
        .insert(slackMessages)
        .values(
          tses.map((slackTs) => ({
            workspaceId: linked.workspaceId,
            slackChannelId: linked.slackChannelId,
            channelId: linked.channelId,
            slackTs,
            messageId: null,
            origin: "slack" as const,
            skippedAt: sql`now()`,
            skipReason: "empty" as const,
          })),
        )
        .onConflictDoNothing()
        .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/** The channel's latest change now, inside the step's transaction. One statement. */
const latestChangeNow = (tx: Transaction, linked: LinkedChannel) =>
  tx
    .execute<{ readonly change: string | number | null }>(
      sql`select ${latestChangeOf(linked.workspaceId, linked.channelId)} as change`,
      "objects",
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) =>
        row?.change === null || row?.change === undefined ? null : Number(row.change),
      ),
    );

/**
 * Where a copied message goes: at the sequence its `ts` names in a band,
 * below that copy's `topPosition`, or at the channel's next sequence
 * (`next`).
 */
interface CopiedPlace {
  readonly message: SlackHistoryMessage;
  readonly sequence: number | "next";
  readonly topPosition: number | null;
}

/** Where a parent a step did not read goes (`writeCopied`'s `placeOf`). */
interface ParentPlace {
  readonly sequence: number | "next";
  readonly topPosition: number | null;
  readonly aboveBand: boolean;
}

/**
 * A message older than the channel's cutoff, written only to hold a kept
 * reply: a tombstone with no body (no text, author, files, reactions or
 * previews), as the sweep would have left it.
 */
const bodiless = (message: SlackHistoryMessage): SlackHistoryMessage => ({
  ...message,
  text: "",
  author: null,
  deleted: true,
  alsoInChannel: false,
  openInSlackUrl: null,
  hasReplies: true,
  reactions: [],
  files: [],
  linkPreviews: null,
});

/**
 * The bodiless tombstone ({@link bodiless}) of a parent Zeke never read,
 * at the Slack `ts` `threadTs`. Its `client_message_id` is random: the map
 * row written with it is what keeps the `ts` from being written twice.
 */
const bodilessParentOf = (threadTs: string, aboveBand: boolean): SlackHistoryMessage =>
  bodiless({
    ts: threadTs,
    threadTs: null,
    alsoInChannel: false,
    text: "",
    author: null,
    deleted: true,
    openInSlackUrl: null,
    clientMessageId: crypto.randomUUID(),
    versionTs: threadTs,
    aboveBand,
    hasReplies: true,
    reactions: [],
    files: [],
    linkPreviews: null,
  });

/** A message a step writes, at the sequence it takes. */
interface FreshRow {
  readonly message: SlackHistoryMessage;
  readonly sequence: number;
  /**
   * Whether it takes the channel's next sequence (above every band), and
   * so the next of Zeke's positions; else it is a band's row.
   */
  readonly next: boolean;
  /**
   * A band's row's copy's top position, read only when `next` is false
   * (and never null then: every copy that writes has one). Always null
   * for a row at the next sequence.
   */
  readonly topPosition: number | null;
}

/**
 * The writes of a step's messages; see {@link saveSlackHistoryStep}. Each
 * takes its position (`messagePositions.ts`): one in a band an even one
 * below its copy's `top_position`, by its `ts`; one at the channel's next
 * sequence the next of Zeke's own, in sequence order. Two statements more
 * at most.
 */
const writeCopied = (
  tx: Transaction,
  linked: LinkedChannel,
  kind: ChannelKind,
  read: ReadonlyArray<CopiedPlace>,
  authors: ReadonlyMap<string, string | null>,
  options: {
    /**
     * Whether a `ts` the map holds as skipped is written (the pickup of
     * messages a Worker from before files skipped); a history step leaves
     * them.
     */
    readonly fillSkipped: boolean;
    /**
     * Where a parent the step did not read would go, for a bodiless
     * tombstone of a kept reply's parent older than the cutoff
     * ({@link bodilessParentOf}); `undefined` where it cannot go.
     */
    readonly placeOf: (ts: string) => ParentPlace | undefined;
    /**
     * Parents to write as bodiless tombstones though no reply is read with
     * them: the live reply's parent ({@link saveSlackExpiredParent}).
     */
    readonly keptThreads?: ReadonlyArray<string>;
  },
) =>
  Effect.gen(function* () {
    const none = {
      copied: 0,
      change: null,
      lowestMainSequence: null,
      aboveBandSequence: null,
      aboveBandPosition: null,
      writtenTses: [] as ReadonlyArray<string>,
      filesQueued: [] as ReadonlyArray<string>,
    };
    if (read.length === 0 && (options.keptThreads ?? []).length === 0) {
      return none;
    }
    // Never a message "Keep messages" deletes (`messageRetention.ts`): one
    // older than the channel's cutoff is left in Slack, so the sweep never
    // deletes what was just copied. Each message goes by its own age, as
    // the sweep deletes it: a kept reply of an older parent is written,
    // under a parent with no body (see below).
    const floor = yield* retentionFloorMicros(tx, linked);
    const isKept = (ts: string) => isKeptAtSlackTs(floor, ts);
    const keptThreads = new Set([
      ...(options.keptThreads ?? []),
      ...read.flatMap(({ message }) =>
        message.threadTs !== null && isKept(message.ts) ? [message.threadTs] : [],
      ),
    ]);
    const fromRead = read.flatMap((entry): ReadonlyArray<CopiedPlace> => {
      if (isKept(entry.message.ts)) {
        return [entry];
      }
      // An older parent read with a kept reply: written with no body.
      return entry.message.threadTs === null && keptThreads.has(entry.message.ts)
        ? [{ ...entry, message: bodiless(entry.message) }]
        : [];
    });
    if (fromRead.length === 0 && keptThreads.size === 0) {
      return none;
    }
    const scope = scopeOf(linked);
    const tses = new Set<string>(keptThreads);
    for (const { message } of fromRead) {
      tses.add(message.ts);
      if (message.threadTs !== null) {
        tses.add(message.threadTs);
      }
    }
    const mappedRows = yield* mappedIn(tx, linked, [...tses]);
    const mapped = new Map(
      mappedRows
        .filter((row) => !(options.fillSkipped && row.skipped))
        .map((row) => [row.slackTs, row.messageId]),
    );
    // A `ts` the map knows only as deleted (a live delete came first).
    const deletedFirst = new Set(
      mappedRows.filter((row) => row.messageId === null && !row.skipped).map((row) => row.slackTs),
    );
    // A kept reply's parent that is older than the cutoff, not read here,
    // and that Zeke does not hold (never stored, or known only as deleted
    // first): a tombstone with no body at the parent's place, ahead of the
    // replies (the channel's next sequences go in this order), so the
    // reply is kept under "This message was deleted." and later events of
    // the parent find it deleted. A parent the map holds as skipped keeps
    // its replies settled, as live does, except for the pickup, which
    // writes over skipped rows.
    const readTops = new Set(
      fromRead.filter(({ message }) => message.threadTs === null).map(({ message }) => message.ts),
    );
    const parentsWithNoBody = [...keptThreads].flatMap((threadTs): ReadonlyArray<CopiedPlace> => {
      if (
        readTops.has(threadTs) ||
        isKept(threadTs) ||
        (mapped.has(threadTs) && !deletedFirst.has(threadTs))
      ) {
        return [];
      }
      const place = options.placeOf(threadTs);
      return place === undefined
        ? []
        : [
            {
              message: bodilessParentOf(threadTs, place.aboveBand),
              sequence: place.sequence,
              topPosition: place.topPosition,
            },
          ];
    });
    const wanted = [...parentsWithNoBody, ...fromRead];
    if (wanted.length === 0) {
      return none;
    }
    const fresh: Array<FreshRow> = [];
    let aboveBandSequence: number | null = null;
    const waiting = wanted.filter(
      ({ message }) =>
        !mapped.has(message.ts) ||
        // A parent deleted while the copy ran keeps its place for its replies,
        // as a parent deleted before the link: a tombstone with them.
        (deletedFirst.has(message.ts) && message.threadTs === null && message.hasReplies),
    );
    // A reply above the band takes a sequence only once its parent is
    // known to be in Zeke, so no sequence is handed out for a reply the
    // parent filter below would drop.
    const parentsHere = new Set(
      waiting.filter(({ message }) => message.threadTs === null).map(({ message }) => message.ts),
    );
    const hasParent = (message: SlackHistoryMessage) =>
      message.threadTs !== null &&
      ((mapped.get(message.threadTs) ?? null) !== null || parentsHere.has(message.threadTs));
    for (const entry of waiting) {
      const message = deletedFirst.has(entry.message.ts)
        ? { ...entry.message, deleted: true }
        : entry.message;
      if (entry.sequence === "next" && message.threadTs !== null && !hasParent(message)) {
        continue;
      }
      if (entry.sequence === "next") {
        aboveBandSequence = (aboveBandSequence ?? (yield* readLatestSequence(tx, scope))) + 1;
        fresh.push({ message, sequence: aboveBandSequence, topPosition: null, next: true });
      } else {
        fresh.push({
          message,
          sequence: entry.sequence,
          topPosition: entry.topPosition,
          next: false,
        });
      }
    }
    if (fresh.length === 0) {
      return none;
    }
    const positions = yield* copiedRowPositions(tx, scope, fresh);
    const positionOf = (ts: string) => {
      const position = positions.get(ts);
      if (position === undefined) {
        // `copiedRowPositions` gives every row of `fresh` one.
        throw new Error("A copied message has no position.");
      }
      return position;
    };
    const [latest] = yield* tx
      .execute<{ readonly change: string | number }>(
        sql`select ${latestChangeOf(linked.workspaceId, linked.channelId)} as change`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    let change = Number(latest?.change ?? 0);
    const rowOf = (
      { message, sequence }: (typeof fresh)[number],
      parentMessageId: string | null,
      mentions: StoredMentions | null,
    ) => {
      change += 1;
      return {
        workspaceId: linked.workspaceId,
        channelId: linked.channelId,
        sequence,
        position: positionOf(message.ts),
        authorUserId:
          message.author === null ? null : (authors.get(message.author.slackPersonId) ?? null),
        clientMessageId: message.clientMessageId,
        text: message.deleted ? "" : message.text,
        kind: "text" as const,
        parentMessageId,
        alsoInChannel: parentMessageId !== null && message.alsoInChannel,
        mentions,
        slackAuthorId: message.author?.slackPersonId ?? null,
        createdAt: dateOfTs(message.ts),
        change,
        deletedAt: message.deleted ? sql`now()` : null,
        // A reply after the boundary sits among live messages, above the band.
        slackHistory: !message.aboveBand,
        copiedFromSlack: true,
        linkPreviews: message.deleted ? null : message.linkPreviews,
      };
    };
    // Every message's mentions from one statement for the whole step (one
    // more for the people only in Slack its texts name).
    const noClaims = mentionClaimsOf("");
    const resolved = yield* resolveMentionsOfMany(
      tx,
      scope,
      fresh.map(({ message }) => (message.deleted ? noClaims : mentionClaimsOf(message.text))),
      kind,
      slackWriterPeople,
    );
    const mentionsByTs = new Map(fresh.map(({ message }, index) => [message.ts, resolved[index]]));
    const mentionsOf = (message: SlackHistoryMessage) =>
      message.deleted ? null : (mentionsByTs.get(message.ts) ?? null);

    // The main list first: a reply needs its parent's id.
    const mainRows = [];
    for (const entry of fresh.filter(({ message }) => message.threadTs === null)) {
      mainRows.push(rowOf(entry, null, mentionsOf(entry.message)));
    }
    const inserted = new Map<string, { readonly id: string; readonly sequence: number }>();
    if (mainRows.length > 0) {
      const rows = yield* tx
        .insert(messages)
        .values(mainRows)
        .returning({ id: messages.id, sequence: messages.sequence })
        .pipe(Effect.mapError(toDatabaseError));
      const bySequence = new Map(rows.map((row) => [row.sequence, row.id]));
      for (const { message, sequence } of fresh) {
        const id = bySequence.get(sequence);
        if (id !== undefined && message.threadTs === null) {
          inserted.set(message.ts, { id, sequence });
        }
      }
    }
    const parentIdOf = (threadTs: string) =>
      inserted.get(threadTs)?.id ?? mapped.get(threadTs) ?? undefined;
    const replies = fresh
      .filter(
        ({ message }) =>
          message.threadTs !== null && !message.deleted && parentIdOf(message.threadTs) != null,
      )
      .toSorted((left, right) => left.sequence - right.sequence);
    const replyRows = [];
    for (const entry of replies) {
      const parentId = parentIdOf(entry.message.threadTs ?? "");
      if (parentId === undefined || parentId === null) {
        continue;
      }
      replyRows.push(rowOf(entry, parentId, mentionsOf(entry.message)));
    }
    const repliesWritten: Array<{
      readonly id: string;
      readonly sequence: number;
      readonly parentId: string;
      readonly createdAt: Date;
      readonly authorUserId: string | null;
    }> = [];
    if (replyRows.length > 0) {
      const rows = yield* tx
        .insert(messages)
        .values(replyRows)
        .returning({
          id: messages.id,
          sequence: messages.sequence,
          parentId: messages.parentMessageId,
          createdAt: messages.createdAt,
          authorUserId: messages.authorUserId,
        })
        .pipe(Effect.mapError(toDatabaseError));
      const bySequence = new Map(rows.map((row) => [row.sequence, row]));
      for (const { message, sequence } of replies) {
        const row = bySequence.get(sequence);
        if (row !== undefined && row.parentId !== null) {
          inserted.set(message.ts, { id: row.id, sequence });
          repliesWritten.push({ ...row, parentId: row.parentId });
        }
      }
    }
    if (inserted.size === 0) {
      return none;
    }
    const writtenMessages = fresh.filter(({ message }) => inserted.has(message.ts));
    yield* (
      tx
        .insert(slackMessages)
        .values(
          writtenMessages.map(({ message }) => ({
            workspaceId: linked.workspaceId,
            slackChannelId: linked.slackChannelId,
            channelId: linked.channelId,
            slackTs: message.ts,
            messageId: inserted.get(message.ts)?.id ?? null,
            origin: "slack" as const,
            openInSlackUrl:
              message.openInSlackUrl !== null && message.openInSlackUrl.startsWith("https://")
                ? message.openInSlackUrl
                : null,
            versionTs: isSlackTs(message.versionTs) ? message.versionTs : null,
          })),
        )
        // A parent the map knew only as deleted now has its tombstone, and
        // a message it held as skipped (the pickup) its message.
        .onConflictDoUpdate({
          target: [
            slackMessages.workspaceId,
            slackMessages.slackChannelId,
            slackMessages.channelId,
            slackMessages.slackTs,
          ],
          set: { messageId: sql`excluded.message_id`, skippedAt: null, skipReason: null },
          setWhere: sql`${slackMessages.messageId} is null`,
        })
        .pipe(Effect.mapError(toDatabaseError))
    );
    yield* writeReactions(tx, linked, writtenMessages, inserted, authors);
    const filesQueued = yield* insertSlackFiles(
      tx,
      linked,
      writtenMessages.flatMap(({ message }) => {
        const messageId = inserted.get(message.ts)?.id;
        return messageId === undefined || message.deleted || message.files.length === 0
          ? []
          : [{ messageId, files: message.files }];
      }),
    );
    const summaries = yield* countCopiedReplies(tx, linked, repliesWritten, () => {
      change += 1;
      return change;
    });
    const lowestMainSequence = writtenMessages.reduce<number | null>(
      (lowest, { message, sequence }) =>
        message.threadTs === null || message.alsoInChannel
          ? lowest === null
            ? sequence
            : Math.min(lowest, sequence)
          : lowest,
      null,
    );
    return {
      copied: inserted.size,
      change: summaries > 0 || inserted.size > 0 ? change : null,
      lowestMainSequence,
      // The highest sequence written above the band, for the rooms' notice.
      aboveBandSequence: writtenMessages.reduce<number | null>(
        (highest, { message, sequence }) =>
          message.aboveBand && (highest === null || sequence > highest) ? sequence : highest,
        null,
      ),
      // Its position, the channel's largest (Zeke's next), when it has one.
      aboveBandPosition: writtenMessages.reduce<number | null>((highest, { message }) => {
        const position = message.aboveBand ? positions.get(message.ts) : undefined;
        return position !== undefined && (highest === null || position > highest)
          ? position
          : highest;
      }, null),
      writtenTses: writtenMessages.map(({ message }) => message.ts),
      filesQueued,
    };
  });

/**
 * The positions of a step's rows, by `ts` (`messagePositions.ts`): the
 * rows at the channel's next sequence the next of Zeke's own, in their
 * sequence order; the band's rows even ones below their copy's top
 * position, all in one pass, so two copies' rows never meet. A band's row
 * whose copy has no top position cannot be: a copy that found no room
 * writes nothing, every other takes one when it is made, and the
 * migration gave each earlier copy its own.
 */
const copiedRowPositions = (
  tx: Transaction,
  scope: { readonly workspaceId: string; readonly channelId: string },
  fresh: ReadonlyArray<FreshRow>,
) =>
  Effect.gen(function* () {
    const positions = new Map<string, number>();
    const next = fresh.filter((entry) => entry.next).toSorted((a, b) => a.sequence - b.sequence);
    const live = yield* nextLivePositions(tx, scope, next.length);
    next.forEach((entry, index) => {
      const position = live[index];
      if (position !== undefined) {
        positions.set(entry.message.ts, position);
      }
    });
    // In sequence order, so rows held at the same slot keep it (`evenPositions`).
    const band = fresh
      .filter((entry) => !entry.next)
      .toSorted((left, right) => left.sequence - right.sequence);
    const wanted: Array<bigint> = [];
    for (const entry of band) {
      if (entry.topPosition === null) {
        return yield* Effect.die(new Error("A history copy has no top position."));
      }
      wanted.push(copiedPositionWanted(entry.topPosition, entry.message.ts));
    }
    const even = yield* evenPositions(tx, scope, wanted);
    band.forEach((entry, index) => {
      const position = even[index];
      if (position !== undefined) {
        positions.set(entry.message.ts, position);
      }
    });
    return positions;
  });

/**
 * The reactions of the messages a step wrote: every one a `slack_reactions`
 * row keyed by its Slack person, counting as the member matched and
 * active at the write (`authors`, `user_id`; none for someone only in
 * Slack), as live reactions are (`setSlackReaction`), at most
 * `maxReactionsPerMessage` emoji per message. One statement per
 * {@link reactionRowsPerInsert} rows.
 */
const writeReactions = (
  tx: Transaction,
  linked: LinkedChannel,
  written: ReadonlyArray<{ readonly message: SlackHistoryMessage }>,
  inserted: ReadonlyMap<string, { readonly id: string }>,
  authors: ReadonlyMap<string, string | null>,
) =>
  Effect.gen(function* () {
    const rows = new Map<string, typeof slackReactions.$inferInsert>();
    for (const { message } of written) {
      const messageId = inserted.get(message.ts)?.id;
      if (messageId === undefined || message.deleted) {
        continue;
      }
      const emoji = new Set<string>();
      for (const reaction of message.reactions) {
        if (!emoji.has(reaction.emoji) && emoji.size >= maxReactionsPerMessage) {
          continue;
        }
        emoji.add(reaction.emoji);
        const { slackPersonId } = reaction.reactor;
        rows.set(`${messageId} ${reaction.emoji} ${slackPersonId}`, {
          workspaceId: linked.workspaceId,
          channelId: linked.channelId,
          messageId,
          emoji: reaction.emoji,
          slackPersonId,
          userId: authors.get(slackPersonId) ?? null,
          removed: false,
          // No event applied yet: a later event of the reaction applies.
          eventTs: null,
        });
      }
    }
    // In pieces: a page of messages with many reactions would pass
    // Postgres' 65,535 parameters in one statement.
    const all = [...rows.values()];
    for (let start = 0; start < all.length; start += reactionRowsPerInsert) {
      yield* tx
        .insert(slackReactions)
        .values(all.slice(start, start + reactionRowsPerInsert))
        .onConflictDoNothing()
        .pipe(Effect.mapError(toDatabaseError));
    }
  });

/** How many reaction rows one insert takes: nine parameters each, far under Postgres' limit. */
export const reactionRowsPerInsert = 2000;

/**
 * The summaries of the threads a step wrote replies to, in one statement:
 * each parent counts its new replies, takes the last one when it is later
 * than the one it names (a live reply can be there already), keeps its
 * recent repliers (members only, the newest first), and is stamped with a
 * change of its own (`nextChange`), so apps holding it read its new
 * summary. Writes no `thread_reads` row: a copied thread is nobody's to
 * follow. Answers how many parents it counted on.
 */
const countCopiedReplies = (
  tx: Transaction,
  linked: LinkedChannel,
  replies: ReadonlyArray<{
    readonly sequence: number;
    readonly parentId: string;
    readonly createdAt: Date;
    readonly authorUserId: string | null;
  }>,
  nextChange: () => number,
) =>
  Effect.gen(function* () {
    if (replies.length === 0) {
      return 0;
    }
    const byParent = new Map<string, Array<(typeof replies)[number]>>();
    for (const reply of replies) {
      byParent.set(reply.parentId, [...(byParent.get(reply.parentId) ?? []), reply]);
    }
    const values = [...byParent].map(([parentId, ofParent]) => {
      const newest = ofParent.toSorted((left, right) => right.sequence - left.sequence);
      const last = newest[0];
      const repliers = [
        ...new Set(
          newest.flatMap((reply) => (reply.authorUserId === null ? [] : [reply.authorUserId])),
        ),
      ].slice(0, maxRecentRepliers);
      return sql`(${parentId}::uuid, ${ofParent.length}::int, ${last?.sequence ?? 0}::bigint,
        ${last?.createdAt ?? new Date(0)}::timestamptz, ${sql`array[${sql.join(
          repliers.map((id) => sql`${id}`),
          sql`, `,
        )}]::text[]`}, ${nextChange()}::bigint)`;
    });
    const limit = sql.raw(String(maxRecentRepliers));
    yield* tx
      .execute(
        sql`update ${messages} as parent
          set reply_count = parent.reply_count + copied.count,
            last_reply_sequence = greatest(coalesce(parent.last_reply_sequence, 0), copied.last_sequence),
            last_reply_at = case
              when parent.last_reply_sequence is null or copied.last_sequence > parent.last_reply_sequence
              then copied.last_at else parent.last_reply_at end,
            recent_replier_ids = (
              select coalesce(array_agg(replier order by first_at), '{}'::text[])
              from (
                select replier, min(position) as first_at
                from unnest(case
                  when parent.last_reply_sequence is null or copied.last_sequence > parent.last_reply_sequence
                  then copied.repliers || parent.recent_replier_ids
                  else parent.recent_replier_ids || copied.repliers end)
                  with ordinality as listed(replier, position)
                group by replier
                order by min(position)
                limit ${limit}
              ) as kept
            ),
            change = copied.change
          from (values ${sql.join(values, sql`, `)})
            as copied(id, count, last_sequence, last_at, repliers, change)
          where parent.workspace_id = ${linked.workspaceId}::uuid
            and parent.channel_id = ${linked.channelId}::uuid
            and parent.id = copied.id`,
      )
      .pipe(Effect.mapError(toDatabaseError));
    return byParent.size;
  });

/** How long a copy may stay without a step saved before the hourly sweep sends it again. */
const stuckAfterMinutes = 10;

/**
 * The copies still to do that have not moved for a while (a queue message
 * lost to a deploy, a copy waiting for someone who can read the channel,
 * or for Slack's pause), whose link is active: the hourly sweep sends
 * them to the history queue again. At most `limit`, oldest first, through
 * `slack_history_copies_due_idx`. `onlyWorkspaceIds` keeps it to those
 * workspaces (tests share one Postgres).
 */
export const listStuckSlackHistoryCopies = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ id: slackHistoryCopies.id })
      .from(slackHistoryCopies)
      .innerJoin(
        slackLinks,
        and(eq(slackLinks.id, slackHistoryCopies.linkId), eq(slackLinks.status, "active")),
      )
      .where(
        and(
          inArray(slackHistoryCopies.state, ["queued", "copying"]),
          lt(slackHistoryCopies.movedAt, sql`now() - make_interval(mins => ${stuckAfterMinutes})`),
          input.onlyWorkspaceIds === undefined
            ? undefined
            : inArray(
                slackHistoryCopies.workspaceId,
                input.onlyWorkspaceIds.filter((id) => uuidShape.test(id)),
              ),
        ),
      )
      .orderBy(asc(slackHistoryCopies.movedAt))
      .limit(input.limit)
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.id);
  }).pipe(Effect.withSpan("listStuckSlackHistoryCopies"));

/**
 * The messages of files alone a Worker from before files skipped
 * (`slack_messages` rows with a `skipped_at` and no `skip_reason`), of
 * links that are active, by link, oldest looked at first, at most `limit`
 * of them: the hourly sweep reads each again from Slack and writes it
 * ({@link saveSlackPickedUp}), with its thread; never one older than its
 * channel's "Keep messages" (`keptAtSlackTs`), which stays unread until the
 * channel keeps it. Through
 * `slack_messages_pickup_idx` and the active links' unique index; then one
 * `findLinkedChannelOfLink` per link. `onlyWorkspaceIds` keeps it to those
 * workspaces (tests share one Postgres).
 */
export const listSlackMessagesToPickUp = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<
  ReadonlyArray<{ readonly linked: LinkedChannel; readonly tses: ReadonlyArray<string> }>,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const only =
      input.onlyWorkspaceIds === undefined
        ? sql`true`
        : input.onlyWorkspaceIds.filter((id) => uuidShape.test(id)).length === 0
          ? sql`false`
          : sql`skipped.workspace_id in (${sql.join(
              input.onlyWorkspaceIds
                .filter((id) => uuidShape.test(id))
                .map((id) => sql`${id}::uuid`),
              sql`, `,
            )})`;
    const rows = yield* drizzle
      .execute<{ readonly link_id: string; readonly slack_ts: string }>(
        sql`select link.id as link_id, skipped.slack_ts
          from ${slackMessages} as skipped
          join ${slackLinks} as link
            on link.workspace_id = skipped.workspace_id
              and link.slack_channel_id = skipped.slack_channel_id
              and link.channel_id = skipped.channel_id
              and link.status = 'active'
          where skipped.skipped_at is not null and skipped.skip_reason is null
            and skipped.message_id is null and skipped.deleted_at is null
            and ${only}
            and ${keptAtSlackTs(sql`skipped.slack_ts`, sql`skipped.channel_id`)}
          order by skipped.skipped_at
          limit ${input.limit}`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    const byLink = new Map<string, Array<string>>();
    for (const row of rows) {
      byLink.set(row.link_id, [...(byLink.get(row.link_id) ?? []), row.slack_ts]);
    }
    const found: Array<{ readonly linked: LinkedChannel; readonly tses: ReadonlyArray<string> }> =
      [];
    for (const [linkId, tses] of byLink) {
      const linked = yield* findLinkedChannelOfLink(linkId);
      if (typeof linked !== "string") {
        found.push({ linked, tses });
      }
    }
    return found;
  }).pipe(Effect.withSpan("listSlackMessagesToPickUp"));

/** What {@link saveSlackPickedUp} did. */
export type SlackPickupOutcome =
  | {
      readonly kind: "saved";
      readonly place: SlackWritePlace;
      readonly copied: number;
      /** The channel's latest change after it, or `null` when it wrote nothing. */
      readonly change: number | null;
      /** The lowest main-list sequence it wrote, for the rooms' notice; `null` for none. */
      readonly lowestMainSequence: number | null;
      /** The highest sequence it wrote above every band (at the channel's end), or `null`. */
      readonly aboveBandSequence: number | null;
      /** The position of that highest one, or `null`. */
      readonly aboveBandPosition: number | null;
      /** The messages it wrote that have Slack files to copy. */
      readonly filesQueued: ReadonlyArray<string>;
    }
  | { readonly kind: "unlinked" }
  | { readonly kind: "changed" };

/**
 * Writes the messages the pickup read again (see
 * {@link listSlackMessagesToPickUp}), with the replies of their threads,
 * as the history copy writes messages (`writeCopied`): copied messages,
 * which count and notify for nobody, each at the sequence its `ts` names
 * in a band of one of the link's history copies, or else (a live message
 * a Worker from before files skipped) at the channel's next sequence, in
 * `ts` order, with its `created_at` its `ts`'s time. A `ts` the map holds
 * as skipped is written on its row; one Slack no longer shows anything
 * for (`empty`: no text and no file) is marked so and never picked up
 * again; `tried`, every `ts` read whose row is still skipped after it,
 * moves to the back of the pickup (`skipped_at` now), so one Slack will
 * not answer never holds the others up. One transaction under the link's
 * locks, as a history step's.
 */
export const saveSlackPickedUp = (
  linked: LinkedChannel,
  input: {
    readonly messages: ReadonlyArray<SlackHistoryMessage>;
    readonly empty: ReadonlyArray<string>;
    readonly tried: ReadonlyArray<string>;
  },
): Effect.Effect<SlackPickupOutcome, DatabaseError, Database> =>
  Effect.gen(function* () {
    const people = input.messages.flatMap((message) => [
      ...(message.author === null ? [] : [message.author.slackPersonId]),
      ...message.reactions.map((reaction) => reaction.reactor.slackPersonId),
    ]);
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const channel = yield* lockLinkedWithAuthors(tx, linked, null, people).pipe(
          changedIfLinkMoved,
        );
        if (channel === "changed") {
          return { kind: "changed" } as const;
        }
        if (channel === undefined) {
          return { kind: "unlinked" } as const;
        }
        const placeOfPickedUp = yield* placesOfLink(tx, linked);
        // Parents first, then replies, each in `ts` order: the channel's
        // next sequences are handed out in that order.
        const ordered = input.messages.toSorted((left, right) =>
          (left.threadTs === null) !== (right.threadTs === null)
            ? left.threadTs === null
              ? -1
              : 1
            : isSlackTsAfter(left.ts, right.ts)
              ? 1
              : isSlackTsAfter(right.ts, left.ts)
                ? -1
                : 0,
        );
        const wanted = ordered.map((message): CopiedPlace => {
          const { aboveBand, ...place } = placeOfPickedUp(message.ts);
          return { message: { ...message, aboveBand }, ...place };
        });
        const written = yield* writeCopied(tx, linked, channel.kind, wanted, channel.authors, {
          fillSkipped: true,
          placeOf: placeOfPickedUp,
        });
        const keyOf = (tses: ReadonlyArray<string>) =>
          and(
            eq(slackMessages.workspaceId, linked.workspaceId),
            eq(slackMessages.slackChannelId, linked.slackChannelId),
            eq(slackMessages.channelId, linked.channelId),
            inArray(slackMessages.slackTs, [...tses]),
            sql`${slackMessages.messageId} is null`,
            sql`${slackMessages.skippedAt} is not null`,
            sql`${slackMessages.skipReason} is null`,
          );
        const empty = input.empty.filter(isSlackTs);
        if (empty.length > 0) {
          yield* tx
            .update(slackMessages)
            .set({ skipReason: "empty" })
            .where(keyOf(empty))
            .pipe(Effect.mapError(toDatabaseError));
        }
        const tried = input.tried.filter(isSlackTs);
        if (tried.length > 0) {
          yield* tx
            .update(slackMessages)
            .set({ skippedAt: sql`now()` })
            .where(keyOf(tried))
            .pipe(Effect.mapError(toDatabaseError));
        }
        const outcome: SlackPickupOutcome = {
          kind: "saved",
          place: placeOf(linked, channel.visibility),
          copied: written.copied,
          change: written.change,
          lowestMainSequence: written.lowestMainSequence,
          aboveBandSequence: written.aboveBandSequence,
          aboveBandPosition: written.aboveBandPosition,
          filesQueued: written.filesQueued,
        };
        return outcome;
      }),
    );
  }).pipe(Effect.withSpan("saveSlackPickedUp"));

/**
 * Where a message of the linked channel goes by its Slack `ts`, as the
 * pickup places one (see {@link saveSlackPickedUp}): at the sequence its
 * `ts` names in a band of one of the link's history copies, else at the
 * channel's next sequence. One statement, inside the caller's transaction.
 */
const placesOfLink = (tx: Transaction, linked: LinkedChannel) =>
  Effect.gen(function* () {
    const copies = yield* tx
      .select({
        top: slackHistoryCopies.top,
        topPosition: slackHistoryCopies.topPosition,
        boundaryTs: slackHistoryCopies.boundaryTs,
        fromTs: slackHistoryCopies.fromTs,
        oldestTs: slackHistoryCopies.oldestTs,
      })
      .from(slackHistoryCopies)
      .where(eq(slackHistoryCopies.linkId, linked.linkId))
      .pipe(Effect.mapError(toDatabaseError));
    return (ts: string): ParentPlace => {
      for (const copy of copies) {
        if (copy.boundaryTs === null || copy.oldestTs === null) {
          continue;
        }
        const sequence = historySequenceOf(
          { ...copy, boundaryTs: copy.boundaryTs, oldestTs: copy.oldestTs },
          ts,
        );
        if (sequence !== undefined) {
          return { sequence, topPosition: copy.topPosition, aboveBand: false };
        }
      }
      return { sequence: "next", topPosition: null, aboveBand: true };
    };
  });

/** What {@link saveSlackExpiredParent} did. */
export type SlackExpiredParentOutcome =
  { readonly kind: "saved" } | { readonly kind: "unlinked" } | { readonly kind: "changed" };

/**
 * For a live reply kept by its own age whose parent Zeke does not hold
 * and is older than the channel's "Keep messages" cutoff
 * (`parent-expired` from `sendSlackMessage`): writes the parent `threadTs`
 * as a tombstone with no body (no text, author, files, reactions or
 * previews, as the sweep would have left it) at its Slack `ts`'s place,
 * as the pickup places a message ({@link placesOfLink}), and maps it, so
 * the reply goes under "This message was deleted." and the parent's later
 * events find it deleted. Nothing is read from Slack. It stays hidden
 * until the reply is counted on it, which shows it and tells the apps.
 * One transaction under the link's locks, as a history step's; a parent
 * the map holds meanwhile (or one kept now) writes nothing.
 */
export const saveSlackExpiredParent = (
  linked: LinkedChannel,
  threadTs: string,
): Effect.Effect<SlackExpiredParentOutcome, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!isSlackTs(threadTs)) {
      return { kind: "saved" } as const;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const channel = yield* lockLinkedWithAuthors(tx, linked, null, []).pipe(changedIfLinkMoved);
        if (channel === "changed") {
          return { kind: "changed" } as const;
        }
        if (channel === undefined) {
          return { kind: "unlinked" } as const;
        }
        yield* writeCopied(tx, linked, channel.kind, [], channel.authors, {
          fillSkipped: false,
          placeOf: yield* placesOfLink(tx, linked),
          keptThreads: [threadTs],
        });
        return { kind: "saved" } as const;
      }),
    );
  }).pipe(Effect.withSpan("saveSlackExpiredParent"));
