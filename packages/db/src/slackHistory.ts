import { mentionClaimsOf } from "@zeke/shared/mentionClaims";
import { maxReactionsPerMessage } from "@zeke/shared/reactionEmoji";
import { maxRecentRepliers } from "@zeke/shared/threadSummaries";
import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { historySequenceOf, isTsAfterTs, tsMicros } from "./historyBand.ts";
import { latestChangeOf } from "./latestSequence.ts";
import { resolveMentions } from "./mentions.ts";
import {
  messageReactions,
  messages,
  slackHistoryCopies,
  slackLinks,
  slackMessages,
  slackPeople,
  slackReactions,
  type ChannelKind,
  type StoredMentions,
  workspaceMembers,
} from "./schema.ts";
import { findLinkedChannelOfLink, type LinkedChannel } from "./slackLinks.ts";
import {
  lockLinked,
  mappedIn,
  placeOf,
  scopeOf,
  type SlackAuthorRef,
  type SlackWritePlace,
} from "./slackMessages.ts";
import { isSlackIdShape } from "./slackChannels.ts";
import { activeMember, uuidShape } from "./workspaces.ts";

/**
 * The copy of a linked Slack channel's history into its Zeke channel
 * (`slack_history_copies`). The link reserved the copy's sequences
 * (`historyBand.ts`); the server's history queue runs it a step at a time
 * (`apps/server/src/slack/slackHistory.ts`), and each step saves here, in
 * one transaction:
 *
 * 1. The server finds the copy and its link ({@link findSlackHistoryCopy}),
 *    only while the link is active for a connected workspace.
 * 2. It reads one page of Slack's main list before `walk_ts` (newest
 *    first), the replies of its threads, or the replies still to copy of
 *    threads copied before (`threads`), within a bound, and reads them
 *    into Zeke's Markdown.
 * 3. {@link saveSlackHistoryStep} writes what the map does not know yet,
 *    each message at the sequence its `ts` names, with its map row, its
 *    reactions, and its thread's summary, stamped with the channel's next
 *    changes, and moves the copy on (`walk_ts`, `threads`, `version`). A
 *    step saves only over the version it read, so a queue message
 *    delivered twice saves nothing twice; the next step goes on from what
 *    was saved, so a copy stopped anywhere (a restart, a deploy, a lost
 *    message) goes on where it was.
 *
 * What a copied message is: a message from Slack as the live layer writes
 * it (`slackMessages.ts`: the matched member as author, the Slack person
 * always, `client_message_id` from the Slack channel and `ts`), with
 * `slack_history` set and its `created_at` the `ts`'s own time. Its
 * mentions show (`messages.mentions`) but count for nobody: no
 * `message_mentions` row, no notification, and no `thread_reads` row, so
 * a copied thread is never "New". The live layer skips every `ts` at or
 * before the link's boundary, so the two never write the same message;
 * the map's key is the backstop, and a `ts` the map knows (a message
 * deleted before Zeke saw it, or a copy already saved) is skipped.
 *
 * Lock order: the channel row and the link row (`lockLinked`), then the
 * copy row, then `slack_messages`, as every Slack write.
 *
 * Exception to design decision 1: the steps act for nobody, on the id of
 * our own copy row that our own queue message carried, through a
 * {@link LinkedChannel} built only from an active link of a connected
 * workspace (`findLinkedChannelOfLink`). Nothing here logs.
 */

/** A thread whose replies a copy still has to read: its parent's `ts`, and the last reply copied. */
export interface SlackHistoryThread {
  readonly ts: string;
  readonly after: string | null;
}

/** A copy as a step reads it. */
export interface SlackHistoryCopy {
  readonly id: string;
  readonly top: number;
  readonly boundaryTs: string;
  readonly fromTs: string | null;
  readonly oldestTs: string;
  readonly walkTs: string | null;
  readonly threads: ReadonlyArray<SlackHistoryThread>;
  readonly version: number;
}

const isThread = (value: unknown): value is SlackHistoryThread =>
  typeof value === "object" &&
  value !== null &&
  "ts" in value &&
  typeof value.ts === "string" &&
  "after" in value &&
  (value.after === null || typeof value.after === "string");

/**
 * The copy `copyId` still to do, with its link's {@link LinkedChannel}, or
 * `undefined` when it is done, failed, gone, or its link is no longer
 * active for a connected workspace. Two statements by primary keys.
 */
export const findSlackHistoryCopy = (
  copyId: string,
): Effect.Effect<
  { readonly copy: SlackHistoryCopy; readonly linked: LinkedChannel } | undefined,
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
        threads: slackHistoryCopies.threads,
        version: slackHistoryCopies.version,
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
    if (linked === undefined) {
      return undefined;
    }
    const { linkId: _linkId, threads, ...copy } = row;
    return {
      copy: { ...copy, threads: Array.isArray(threads) ? threads.filter(isThread) : [] },
      linked,
    };
  }).pipe(Effect.withSpan("findSlackHistoryCopy"));

/**
 * The Slack people `ids` name in the linked channel's workspace, with
 * the active member matched to each: one statement through
 * `slack_people`'s unique indexes, for a whole page of messages.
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
  /** Its standard emoji reactions, by who reacted. */
  readonly reactions: ReadonlyArray<{ readonly emoji: string; readonly reactor: SlackAuthorRef }>;
}

/** What {@link saveSlackHistoryStep} did. */
export type SlackHistoryStepOutcome =
  | {
      readonly kind: "saved";
      readonly place: SlackWritePlace;
      /** How many messages it wrote. */
      readonly copied: number;
      /** The channel's latest change after it, or `null` when it wrote nothing. */
      readonly change: number | null;
      /** The lowest sequence of a main-list message it wrote, or `null` for none. */
      readonly lowestMainSequence: number | null;
      /** The `ts` of each message it wrote that can be a thread's parent. */
      readonly parentTses: ReadonlyArray<string>;
      /** Whether to tell the rooms now: at most once a minute, and when the copy is done. */
      readonly tell: boolean;
      readonly done: boolean;
    }
  /** Another step saved first (a queue message delivered twice), or the copy ended. */
  | { readonly kind: "stale" }
  | { readonly kind: "unlinked" };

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
 * Statements: the channel and the link (two), the copy, the map's rows
 * for the step's `ts`es and parents, the latest change, one to resolve the
 * mentions of each text that has some, the main list's insert, the
 * replies' insert, the map's insert, at most two for reactions, one for
 * the threads' summaries, and the copy's update: about twelve, whatever
 * the number of messages, which the server bounds.
 */
export const saveSlackHistoryStep = (
  linked: LinkedChannel,
  input: {
    readonly copyId: string;
    readonly version: number;
    readonly messages: ReadonlyArray<SlackHistoryMessage>;
    readonly walkTs: string | null;
    readonly threads: ReadonlyArray<SlackHistoryThread>;
    readonly done: boolean;
  },
): Effect.Effect<SlackHistoryStepOutcome, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const channel = yield* lockLinked(tx, linked, null);
        if (channel === undefined) {
          return { kind: "unlinked" } as const;
        }
        const [copy] = yield* tx
          .select({
            top: slackHistoryCopies.top,
            boundaryTs: slackHistoryCopies.boundaryTs,
            fromTs: slackHistoryCopies.fromTs,
            oldestTs: slackHistoryCopies.oldestTs,
            state: slackHistoryCopies.state,
            version: slackHistoryCopies.version,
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
          copy.state === "failed"
        ) {
          return { kind: "stale" } as const;
        }
        const wanted = input.messages.flatMap((message) => {
          const sequence = historySequenceOf(copy, message.ts);
          return sequence === undefined ? [] : [{ message, sequence }];
        });
        const written = yield* writeCopied(tx, linked, channel.kind, wanted);
        const [moved] = yield* tx
          .update(slackHistoryCopies)
          .set({
            walkTs: input.walkTs,
            threads: input.threads,
            state: input.done ? "done" : "copying",
            doneAt: input.done ? sql`now()` : null,
            copiedCount: sql`${slackHistoryCopies.copiedCount} + ${written.copied}`,
            version: sql`${slackHistoryCopies.version} + 1`,
            movedAt: sql`now()`,
            toldAt: sql`case when ${input.done} or (${written.copied > 0} and (
                ${slackHistoryCopies.toldAt} is null
                or ${slackHistoryCopies.toldAt} < now() - make_interval(secs => ${tellEverySeconds})))
              then now() else ${slackHistoryCopies.toldAt} end`,
          })
          .where(eq(slackHistoryCopies.id, input.copyId))
          .returning({ tell: sql<boolean>`${slackHistoryCopies.toldAt} = now()` })
          .pipe(Effect.mapError(toDatabaseError));
        const outcome: SlackHistoryStepOutcome = {
          kind: "saved",
          place: placeOf(linked, channel.visibility),
          copied: written.copied,
          change: written.change,
          lowestMainSequence: written.lowestMainSequence,
          parentTses: written.parentTses,
          tell: moved?.tell === true,
          done: input.done,
        };
        return outcome;
      }),
    );
  }).pipe(Effect.withSpan("saveSlackHistoryStep"));

/** The writes of a step's messages; see {@link saveSlackHistoryStep}. */
const writeCopied = (
  tx: Transaction,
  linked: LinkedChannel,
  kind: ChannelKind,
  wanted: ReadonlyArray<{ readonly message: SlackHistoryMessage; readonly sequence: number }>,
) =>
  Effect.gen(function* () {
    const none = {
      copied: 0,
      change: null,
      lowestMainSequence: null,
      parentTses: [] as ReadonlyArray<string>,
    };
    if (wanted.length === 0) {
      return none;
    }
    const scope = scopeOf(linked);
    const tses = new Set<string>();
    for (const { message } of wanted) {
      tses.add(message.ts);
      if (message.threadTs !== null) {
        tses.add(message.threadTs);
      }
    }
    const mapped = new Map(
      (yield* mappedIn(tx, linked, [...tses])).map((row) => [row.slackTs, row.messageId]),
    );
    const fresh = wanted.filter(({ message }) => !mapped.has(message.ts));
    if (fresh.length === 0) {
      return none;
    }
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
        authorUserId: message.author?.matchedUserId ?? null,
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
        slackHistory: true,
      };
    };
    const mentionsOf = (message: SlackHistoryMessage) =>
      message.deleted
        ? Effect.succeed(null)
        : resolveMentions(tx, scope, mentionClaimsOf(message.text), kind);

    // The main list first: a reply needs its parent's id.
    const mainRows = [];
    for (const entry of fresh.filter(({ message }) => message.threadTs === null)) {
      mainRows.push(rowOf(entry, null, yield* mentionsOf(entry.message)));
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
      replyRows.push(rowOf(entry, parentId, yield* mentionsOf(entry.message)));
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
    yield* tx
      .insert(slackMessages)
      .values(
        writtenMessages.map(({ message }) => ({
          workspaceId: linked.workspaceId,
          slackChannelId: linked.slackChannelId,
          slackTs: message.ts,
          messageId: inserted.get(message.ts)?.id ?? null,
          origin: "slack" as const,
          openInSlackUrl:
            message.openInSlackUrl !== null && message.openInSlackUrl.startsWith("https://")
              ? message.openInSlackUrl
              : null,
        })),
      )
      .pipe(Effect.mapError(toDatabaseError));
    yield* writeReactions(tx, linked, writtenMessages, inserted);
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
      parentTses: writtenMessages
        .filter(({ message }) => message.threadTs === null)
        .map(({ message }) => message.ts),
    };
  });

/**
 * The reactions of the messages a step wrote: a matched member's as their
 * own `message_reactions` row, someone only in Slack's as a
 * `slack_reactions` row, at most `maxReactionsPerMessage` emoji per
 * message. Two statements at most.
 */
const writeReactions = (
  tx: Transaction,
  linked: LinkedChannel,
  written: ReadonlyArray<{ readonly message: SlackHistoryMessage }>,
  inserted: ReadonlyMap<string, { readonly id: string }>,
) =>
  Effect.gen(function* () {
    const memberRows = new Map<string, typeof messageReactions.$inferInsert>();
    const slackRows = new Map<string, typeof slackReactions.$inferInsert>();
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
        const base = {
          workspaceId: linked.workspaceId,
          channelId: linked.channelId,
          messageId,
          emoji: reaction.emoji,
        };
        const { matchedUserId, slackPersonId } = reaction.reactor;
        if (matchedUserId === null) {
          slackRows.set(`${messageId} ${reaction.emoji} ${slackPersonId}`, {
            ...base,
            slackPersonId,
          });
        } else {
          memberRows.set(`${messageId} ${reaction.emoji} ${matchedUserId}`, {
            ...base,
            userId: matchedUserId,
          });
        }
      }
    }
    if (memberRows.size > 0) {
      yield* tx
        .insert(messageReactions)
        .values([...memberRows.values()])
        .onConflictDoNothing()
        .pipe(Effect.mapError(toDatabaseError));
    }
    if (slackRows.size > 0) {
      yield* tx
        .insert(slackReactions)
        .values([...slackRows.values()])
        .onConflictDoNothing()
        .pipe(Effect.mapError(toDatabaseError));
    }
  });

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
        ...new Set(newest.flatMap((reply) => (reply.authorUserId === null ? [] : [reply.authorUserId]))),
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
 * `slack_history_copies_due_idx`.
 */
export const listStuckSlackHistoryCopies = (input: {
  readonly limit: number;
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
          lt(
            slackHistoryCopies.movedAt,
            sql`now() - make_interval(mins => ${stuckAfterMinutes})`,
          ),
        ),
      )
      .orderBy(asc(slackHistoryCopies.movedAt))
      .limit(input.limit)
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.id);
  }).pipe(Effect.withSpan("listStuckSlackHistoryCopies"));

/** Whether `ts` is one the copy still reads: after where it stops. Used by the server's steps. */
export const isAfterCopyStart = (
  copy: Pick<SlackHistoryCopy, "fromTs" | "oldestTs">,
  ts: string,
) => isTsAfterTs(ts, copy.oldestTs) && (copy.fromTs === null || isTsAfterTs(ts, copy.fromTs));
