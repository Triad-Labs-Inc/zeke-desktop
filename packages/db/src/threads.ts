import { and, eq, lt, lte, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { alias } from "drizzle-orm/pg-core";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import type { ChannelAccess, NoChannelAccess } from "./channels.ts";
import {
  type ChannelMessage,
  checkCanRead,
  checkPageRequest,
  readLatestSequence,
  readPage,
  selectMessages,
  toChannelMessage,
} from "./messageRows.ts";
import { type MessageKind, messages } from "./schema.ts";
import { uuidShape } from "./workspaces.ts";

/**
 * Threads: a reply is a `messages` row whose `parent_message_id` names a
 * written message of the same channel that is not itself a reply, one
 * level deep (see `messages` in `schema.ts`). A reply is sent through
 * `sendMessage` in `messages.ts`, which calls {@link findReplyParent} and
 * {@link countReply} under the channel's lock; this module reads a
 * thread's pages. Whoever can read the channel can read its threads: there
 * is no second access rule.
 */

/**
 * The message named as a thread's parent is not a message of this channel:
 * an unknown id, an id that is not a uuid, or another channel's or another
 * workspace's message, which must be told apart from nothing. Reading a
 * thread fails the same for a reply or a history line, which have none.
 */
export class ParentMessageNotFound extends Schema.TaggedError<
  ParentMessageNotFound,
  { readonly brand: unique symbol }
>()("ParentMessageNotFound", {}) {}

/** The parent of a new reply is itself a reply, or a history line. */
export class ReplyNotAllowed extends Schema.TaggedError<
  ReplyNotAllowed,
  { readonly brand: unique symbol }
>()("ReplyNotAllowed", {}) {}

/** One page of a thread: its parent with its summary now, and replies in ascending order. */
export interface ThreadPageOfChannel {
  readonly parent: ChannelMessage;
  readonly replies: ReadonlyArray<ChannelMessage>;
  /** The channel's latest sequence, read before the replies. */
  readonly latestSequence: number;
  /** Whether older replies exist before the first of this page. */
  readonly hasMore: boolean;
}

/** Whether a row can have a thread: a written message that is not a reply. */
const canHaveThread = (row: { readonly kind: MessageKind; readonly parentMessageId: unknown }) =>
  row.kind === "text" && row.parentMessageId === null;

/**
 * The message `messageId` names in the channel `access` names, or
 * `undefined`. An id that is not a uuid names nothing, rather than making
 * Postgres fail on it.
 */
const findMessageRow = (
  db: EffectPgDatabase | Transaction,
  access: ChannelAccess,
  messageId: string,
) =>
  uuidShape.test(messageId)
    ? selectMessages(db, access, eq(messages.id, messageId)).pipe(
        Effect.mapError(toDatabaseError),
        Effect.map(([row]) => row),
      )
    : Effect.undefined;

/**
 * The parent a new reply names, read in the send's transaction after it
 * locked the channel: {@link ParentMessageNotFound} when it is not a
 * message of this channel, {@link ReplyNotAllowed} when it is a reply or a
 * history line. Answers its id.
 */
export const findReplyParent = (tx: Transaction, access: ChannelAccess, parentMessageId: string) =>
  Effect.gen(function* () {
    const row = yield* findMessageRow(tx, access, parentMessageId);
    if (row === undefined) {
      return yield* new ParentMessageNotFound();
    }
    if (!canHaveThread(row)) {
      return yield* new ReplyNotAllowed();
    }
    return row.id;
  });

/** The reply that {@link countReply} counts, as the update reads it. */
const countedReplies = alias(messages, "counted_replies");

/**
 * Counts the reply `replyId`, just inserted, on its parent: one more
 * reply, and the reply's own time and sequence as the last. Call it only
 * in the reply's transaction, after it locked the channel: every send to
 * the channel takes that lock, so replies to one parent take turns and the
 * count is exact. The time is copied in Postgres, not through JavaScript,
 * whose dates would cut its microseconds.
 */
export const countReply = (tx: Transaction, access: ChannelAccess, replyId: string) =>
  tx
    .update(messages)
    .set({
      replyCount: sql`${messages.replyCount} + 1`,
      lastReplyAt: sql`${countedReplies.createdAt}`,
      lastReplySequence: sql`${countedReplies.sequence}`,
    })
    .from(countedReplies)
    .where(
      and(
        eq(countedReplies.id, replyId),
        eq(messages.workspaceId, access.workspaceId),
        eq(messages.channelId, access.channelId),
        eq(messages.id, countedReplies.parentMessageId),
        eq(messages.channelId, countedReplies.channelId),
      ),
    )
    .returning({ id: messages.id })
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.flatMap((updated) =>
        // The send found the parent in this channel, under the same lock.
        updated.length === 1
          ? Effect.void
          : Effect.die(new Error("A reply's parent was not counted.")),
      ),
    );

/**
 * The rows of a thread's page: the replies to `parentMessageId` at or
 * below the channel's `latestSequence` and, for an older page, before
 * `before`. Served by `messages_thread_idx`.
 */
export const threadPageFilter = (input: {
  readonly parentMessageId: string;
  readonly before: number | undefined;
  readonly latestSequence: number;
}) =>
  and(
    eq(messages.parentMessageId, input.parentMessageId),
    lte(messages.sequence, input.latestSequence),
    input.before === undefined ? undefined : lt(messages.sequence, input.before),
  );

/**
 * The page of at most `limit` replies in the thread of `parentMessageId`
 * just before sequence `before`, or the newest replies when `before` is
 * `undefined`, in ascending order, with the parent.
 *
 * Who may: `canReadChannel`, else {@link NoChannelAccess}, so someone who
 * only views a public channel reads its threads. A parent that is not a
 * message of this channel, or that is a reply or a history line, fails
 * with the one {@link ParentMessageNotFound}. `limit` must be 1 to
 * `messagePageMaxLimit`.
 *
 * The parent is read before the latest sequence, so the latest sequence is
 * never less than the parent's; the replies are read last, up to it, so
 * the page holds every reply of the thread from its first reply up to the
 * latest sequence. The parent's summary may then be older than a reply on
 * the page, which carries the newer one: clients keep the summary with the
 * larger `lastReplySequence`.
 */
export const listThreadReplies = (
  access: ChannelAccess,
  input: {
    readonly parentMessageId: string;
    readonly before: number | undefined;
    readonly limit: number;
  },
): Effect.Effect<
  ThreadPageOfChannel,
  NoChannelAccess | ParentMessageNotFound | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    yield* checkPageRequest(input.limit, input.before);
    yield* checkCanRead(access);
    const drizzle = drizzleOf(yield* Database);
    const parentRow = yield* findMessageRow(drizzle, access, input.parentMessageId);
    if (parentRow === undefined || !canHaveThread(parentRow)) {
      return yield* new ParentMessageNotFound();
    }
    const latestSequence = yield* readLatestSequence(drizzle, access);
    const page = yield* readPage(drizzle, access, {
      filter: threadPageFilter({
        parentMessageId: parentRow.id,
        before: input.before,
        latestSequence,
      }),
      order: "descending",
      limit: input.limit,
      latestSequence,
    });
    return {
      parent: yield* toChannelMessage(drizzle, parentRow),
      replies: page.messages,
      latestSequence,
      hasMore: page.hasMore,
    };
  }).pipe(Effect.withSpan("listThreadReplies"));
