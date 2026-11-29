import { messagePageMaxLimit, threadExcerptLength } from "@zeke/shared";
import { canReadChannel } from "@zeke/shared/workspacePermissions";
import {
  and,
  asc,
  desc,
  eq,
  getColumns,
  inArray,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { alias } from "drizzle-orm/pg-core";
import { Effect, Schema } from "effect";
import { type Transaction, toDatabaseError } from "./Database.ts";
import { type ChannelAccess, NoChannelAccess } from "./channels.ts";
import {
  type MessageKind,
  messageMentions,
  messages,
  type PeopleAddedEvent,
  users,
} from "./schema.ts";

/**
 * Reading `messages` rows as messages: the columns every read selects, the
 * mapping of a row to a {@link ChannelMessage}, and the page reads. Shared
 * by `messages.ts` (sending, the channel's pages) and `threads.ts` (a
 * thread's pages), so a message reads the same whichever page holds it.
 * `index.ts` exports only the types.
 *
 * Every read here is scoped by the workspace id and the channel id of the
 * `ChannelAccess` it is given.
 */

/** Who wrote a message, with the name and picture their account has now. */
interface MessageAuthorDetails {
  readonly userId: string;
  readonly name: string;
  readonly image: string | null;
}

/** What a history line says, with the added people's current names. */
export interface ChannelMessageEvent {
  readonly kind: "people-added";
  /** The added people whose accounts still exist, in the order they were added. */
  readonly people: ReadonlyArray<{ readonly userId: string; readonly name: string }>;
  readonly sharedHistory: boolean;
}

/** A thread's state, stored on its parent (see `messages` in `schema.ts`). */
export interface ThreadSummaryDetails {
  /** 1 or more. */
  readonly replyCount: number;
  readonly lastReplyAt: Date;
  readonly lastReplySequence: number;
}

/** What marks a message as a reply in a thread. */
export interface MessageReplyDetails {
  readonly parentMessageId: string;
  readonly parentSequence: number;
  /** The first `threadExcerptLength` characters (code points) of the parent's text. */
  readonly parentExcerpt: string;
  /** Whether the parent's text is longer than its excerpt. */
  readonly parentExcerptCut: boolean;
  /** Whether the reply also shows in the channel's main list. */
  readonly alsoInChannel: boolean;
  /** The parent's thread summary when the reply was read. */
  readonly thread: ThreadSummaryDetails;
}

/**
 * What a message mentions (`messages.mentions`), with the people's current
 * names: an account deleted since is left out.
 */
export interface ChannelMessageMentions {
  readonly people: ReadonlyArray<{ readonly userId: string; readonly name: string }>;
  readonly channel: boolean;
  readonly here: boolean;
}

/** A message as the channel's history shows it. */
export interface ChannelMessage {
  readonly id: string;
  readonly channelId: string;
  /** Its place in the channel: 1, 2, 3 and on, with no gaps. */
  readonly sequence: number;
  readonly clientMessageId: string;
  /** `null` when the account that wrote it no longer exists. */
  readonly author: MessageAuthorDetails | null;
  /** The Markdown exactly as it was sent. */
  readonly text: string;
  /** When it was saved, by Postgres' clock. */
  readonly createdAt: Date;
  /** `null` for a written message; for a history line, what it says (`text` is empty). */
  readonly event: ChannelMessageEvent | null;
  /** `null` unless the message is a parent with replies. */
  readonly thread: ThreadSummaryDetails | null;
  /** `null` unless the message is a reply. */
  readonly reply: MessageReplyDetails | null;
  /** `null` when it mentions nobody. */
  readonly mentions: ChannelMessageMentions | null;
  /** Whether it counts as a mention for the person reading (a `message_mentions` row). */
  readonly mentionsReader: boolean;
}

/**
 * One page of messages, in ascending order of sequence. See `MessagePage`
 * and `ThreadPage` in `@zeke/shared` for what `latestSequence` and
 * `hasMore` mean for each kind of page.
 */
export interface ChannelMessagePage {
  readonly messages: ReadonlyArray<ChannelMessage>;
  readonly latestSequence: number;
  readonly hasMore: boolean;
}

/** A reply's parent, joined to the reply in every read. */
const parents = alias(messages, "parents");

/** The columns a read takes from the message's own row. */
const ownColumns = {
  id: messages.id,
  channelId: messages.channelId,
  sequence: messages.sequence,
  clientMessageId: messages.clientMessageId,
  text: messages.text,
  createdAt: messages.createdAt,
  kind: messages.kind,
  event: messages.event,
  authorUserId: messages.authorUserId,
  replyCount: messages.replyCount,
  lastReplyAt: messages.lastReplyAt,
  lastReplySequence: messages.lastReplySequence,
  parentMessageId: messages.parentMessageId,
  alsoInChannel: messages.alsoInChannel,
  mentions: messages.mentions,
};

/** The excerpt's length as SQL: a constant, so it is written into the statement. */
const excerptLength = sql.raw(String(threadExcerptLength));

interface MessageRow {
  readonly id: string;
  readonly channelId: string;
  readonly sequence: number;
  readonly clientMessageId: string;
  readonly text: string;
  readonly createdAt: Date;
  readonly kind: MessageKind;
  /** Unchecked here: {@link decodeEvent} reads it by `kind`. */
  readonly event: unknown;
  readonly authorUserId: string | null;
  readonly authorName: string | null;
  readonly authorImage: string | null;
  readonly replyCount: number;
  readonly lastReplyAt: Date | null;
  readonly lastReplySequence: number | null;
  readonly parentMessageId: string | null;
  readonly alsoInChannel: boolean;
  readonly parentSequence: number | null;
  readonly parentExcerpt: string | null;
  readonly parentExcerptCut: boolean | null;
  readonly parentReplyCount: number | null;
  readonly parentLastReplyAt: Date | null;
  readonly parentLastReplySequence: number | null;
  /** Unchecked here: {@link decodeMentions} reads it. */
  readonly mentions: unknown;
  /** The mentioned people with their names now, unchecked; `null` with no mention. */
  readonly mentionPeople: unknown;
  readonly mentionsReader: boolean;
}

/**
 * What a `people-added` row holds in `event`, checked when it is read: the
 * column's type is only what TypeScript is told, and a row that does not
 * match is a defect, never a line that names nobody.
 */
const PeopleAddedEventRow = Schema.Struct({
  addedUserIds: Schema.Array(Schema.String),
  sharedHistory: Schema.Boolean,
});

const decodePeopleAddedEvent = Schema.decodeUnknownSync(PeopleAddedEventRow);

/**
 * What a row mentions, from `mentions` and the people read with it, checked
 * as an event is: a row that does not match is a defect.
 */
const StoredMentionsRow = Schema.Struct({
  userIds: Schema.Array(Schema.String),
  channel: Schema.Boolean,
  here: Schema.Boolean,
});

const MentionPeopleRow = Schema.Array(
  Schema.Struct({ userId: Schema.String, name: Schema.String }),
);

const decodeStoredMentions = Schema.decodeUnknownSync(StoredMentionsRow);
const decodeMentionPeople = Schema.decodeUnknownSync(MentionPeopleRow);

/** The mentions of `row`, with the names read with it; `null` with none. */
const decodeMentions = (row: MessageRow): ChannelMessageMentions | null => {
  if (row.mentions === null) {
    return null;
  }
  const stored = decodeStoredMentions(row.mentions);
  return {
    people: decodeMentionPeople(row.mentionPeople ?? []),
    channel: stored.channel,
    here: stored.here,
  };
};

/** What a row says besides its text: `null` for a written message, by its `kind`. */
type DecodedEvent = PeopleAddedEvent | null;

/**
 * The event of `row`, decoded by its kind. Every kind has its case, so a
 * new one fails to compile here until it is read; a kind this code does
 * not know (a row a newer server wrote) is a defect, never an empty
 * message from a person.
 */
const decodeEvent = (row: MessageRow): DecodedEvent => {
  const kind = row.kind;
  switch (kind) {
    case "text":
      return null;
    case "people-added":
      return decodePeopleAddedEvent(row.event);
    default:
      return unknownKind(kind);
  }
};

/** The end of {@link decodeEvent}'s switch: `never` for every kind TypeScript knows. */
const unknownKind = (_kind: never): never => {
  throw new Error("A message row has a kind this server cannot read.");
};

/**
 * A thread summary from its three columns: `null` with no reply. The
 * `messages_thread_summary_check` constraint sets the other two exactly
 * when there is a reply, so a count without them is a defect.
 */
const toSummary = (
  replyCount: number,
  lastReplyAt: Date | null,
  lastReplySequence: number | null,
): ThreadSummaryDetails | null => {
  if (replyCount === 0) {
    return null;
  }
  if (lastReplyAt === null || lastReplySequence === null) {
    throw new Error("A thread summary is missing its last reply.");
  }
  return { replyCount, lastReplyAt, lastReplySequence };
};

/**
 * The reply mark of `row`, or `null` when it is not a reply. The parent
 * foreign key keeps the joined parent there, and a reply's own transaction
 * counted it on the parent, so a reply without a parent or a summary is a
 * defect.
 */
const toReply = (row: MessageRow): MessageReplyDetails | null => {
  if (row.parentMessageId === null) {
    return null;
  }
  const thread = toSummary(
    row.parentReplyCount ?? 0,
    row.parentLastReplyAt,
    row.parentLastReplySequence,
  );
  if (
    row.parentSequence === null ||
    row.parentExcerpt === null ||
    row.parentExcerptCut === null ||
    thread === null
  ) {
    throw new Error("A reply was read without its parent's thread.");
  }
  return {
    parentMessageId: row.parentMessageId,
    parentSequence: row.parentSequence,
    parentExcerpt: row.parentExcerpt,
    parentExcerptCut: row.parentExcerptCut,
    alsoInChannel: row.alsoInChannel,
    thread,
  };
};

/**
 * `rows` as messages, each history line with the names its people's
 * accounts have now, read in one query. An account deleted since is simply
 * left out of the line.
 */
export const toChannelMessages = (
  db: EffectPgDatabase | Transaction,
  rows: ReadonlyArray<MessageRow>,
) =>
  Effect.gen(function* () {
    const events = rows.map(decodeEvent);
    const namedUserIds = [...new Set(events.flatMap((event) => event?.addedUserIds ?? []))];
    const names = new Map<string, string>();
    if (namedUserIds.length > 0) {
      const found = yield* db
        .select({ id: users.id, name: users.name })
        .from(users)
        .where(inArray(users.id, namedUserIds))
        .pipe(Effect.mapError(toDatabaseError));
      for (const user of found) {
        names.set(user.id, user.name);
      }
    }
    return rows.map((row, index): ChannelMessage => {
      const event = events[index] ?? null;
      return {
        id: row.id,
        channelId: row.channelId,
        sequence: row.sequence,
        clientMessageId: row.clientMessageId,
        // The foreign key sets the author to null when their user is deleted, so
        // an author id always has its `users` row; the second check is for
        // TypeScript, since a left join can give a null name.
        author:
          row.authorUserId === null || row.authorName === null
            ? null
            : { userId: row.authorUserId, name: row.authorName, image: row.authorImage },
        text: row.text,
        createdAt: row.createdAt,
        event:
          event === null
            ? null
            : {
                kind: "people-added",
                people: event.addedUserIds.flatMap((userId) => {
                  const name = names.get(userId);
                  return name === undefined ? [] : [{ userId, name }];
                }),
                sharedHistory: event.sharedHistory,
              },
        thread: toSummary(row.replyCount, row.lastReplyAt, row.lastReplySequence),
        reply: toReply(row),
        mentions: decodeMentions(row),
        mentionsReader: row.mentionsReader,
      };
    });
  });

/** One row as a message; see {@link toChannelMessages}. */
export const toChannelMessage = (db: EffectPgDatabase | Transaction, row: MessageRow) =>
  toChannelMessages(db, [row]).pipe(
    Effect.flatMap(([message]) =>
      message === undefined
        ? Effect.die(new Error("A message row was lost while reading it."))
        : Effect.succeed(message),
    ),
  );

/** How a page bounds its rows: which way it reads, and how many rows at most. */
interface PageBound {
  readonly order: PageOrder;
  readonly limit: number;
}

const bySequence = (order: PageOrder, sequence: SQLWrapper) =>
  order === "ascending" ? asc(sequence) : desc(sequence);

/**
 * The messages of the channel `access` names that match `filter`, each with
 * its author and, for a reply, its parent: at most `bound.limit` of them,
 * in `bound.order` of sequence, when a bound is given.
 *
 * The rows are chosen from `messages` alone first, bounded there, and the
 * author and the parent are joined to those rows only: the limit applies
 * before the joins, so a page reads its rows through the index its filter
 * names (`messages_main_list_idx`, `messages_thread_idx`) whatever Postgres
 * guesses about the joins. Left joins, so a message whose author's account
 * was deleted is still read, with no author. `left()` and `char_length()`
 * count characters, so the excerpt never ends in half of one.
 *
 * Mentions are read in the same statement, for the page's rows only: the
 * people a row mentions with their current names (`users` by its primary
 * key, in the order they were mentioned; a deleted account drops out), and
 * whether the row counts as a mention for the person reading, `access`'s
 * (`message_mentions` by its primary key). No extra round trip per page,
 * and no query per message.
 */
export const selectMessages = (
  db: EffectPgDatabase | Transaction,
  access: ChannelAccess,
  filter: SQL | undefined,
  bound?: PageBound,
) => {
  const rows = db
    .select(ownColumns)
    .from(messages)
    .where(
      and(
        eq(messages.workspaceId, access.workspaceId),
        eq(messages.channelId, access.channelId),
        filter,
      ),
    )
    .$dynamic();
  const chosen =
    bound === undefined
      ? rows
      : rows.orderBy(bySequence(bound.order, messages.sequence)).limit(bound.limit);
  const page = chosen.as("page");
  const query = db
    .select({
      ...getColumns(page),
      authorName: users.name,
      authorImage: users.image,
      parentSequence: parents.sequence,
      parentExcerpt: sql<string | null>`left(${parents.text}, ${excerptLength})`,
      parentExcerptCut: sql<boolean | null>`char_length(${parents.text}) > ${excerptLength}`,
      parentReplyCount: parents.replyCount,
      parentLastReplyAt: parents.lastReplyAt,
      parentLastReplySequence: parents.lastReplySequence,
      mentionPeople: sql<unknown>`case when ${page.mentions} is null then null else (
        select coalesce(
          json_agg(json_build_object('userId', mentioned.id, 'name', mentioned.name)
            order by named.position),
          '[]'::json)
        from jsonb_array_elements_text(${page.mentions} -> 'userIds')
          with ordinality as named(user_id, position)
        join ${users} as mentioned on mentioned.id = named.user_id
      ) end`,
      mentionsReader: sql<boolean>`exists (
        select 1 from ${messageMentions}
        where ${messageMentions.messageId} = ${page.id}
          and ${messageMentions.userId} = ${access.userId}
      )`,
    })
    .from(page)
    .leftJoin(users, eq(users.id, page.authorUserId))
    .leftJoin(
      parents,
      and(eq(parents.id, page.parentMessageId), eq(parents.channelId, page.channelId)),
    )
    .$dynamic();
  // The order inside the bound does not survive the joins.
  return bound === undefined ? query : query.orderBy(bySequence(bound.order, page.sequence));
};

/**
 * The channel's latest sequence: 0 when it has no message. Inside a write
 * that holds the channel's lock it is also the number of its entries, since
 * sequences have no gaps.
 *
 * Every sequence up to it was committed when it is read: a send commits
 * before the next send to the channel can take the lock and a number. So a
 * page read afterwards with `sequence <= latest` holds every row it should
 * up to there, which is why the page reads read it first.
 */
export const readLatestSequence = (db: EffectPgDatabase | Transaction, access: ChannelAccess) =>
  Effect.gen(function* () {
    const [row] = yield* db
      .select({ latest: sql`coalesce(max(${messages.sequence}), 0)`.mapWith(Number) })
      .from(messages)
      .where(
        and(eq(messages.workspaceId, access.workspaceId), eq(messages.channelId, access.channelId)),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return row?.latest ?? 0;
  });

/**
 * The bound on a page, held here as well as in the server's query check,
 * since this package is the one access layer: no caller can make Postgres
 * return an unbounded page. The server refuses a bad `limit` with a 400
 * first, so reaching this is a bug, and it is a defect.
 */
export const checkPageRequest = (limit: number, sequence: number | undefined) =>
  Number.isSafeInteger(limit) &&
  limit >= 1 &&
  limit <= messagePageMaxLimit &&
  (sequence === undefined || Number.isSafeInteger(sequence))
    ? Effect.void
    : Effect.die(
        new Error(
          `A page of messages takes a whole-number limit of 1 to ${messagePageMaxLimit} and a whole-number sequence.`,
        ),
      );

/** Refuses a person `canReadChannel` does not allow, with the channel check's one error. */
export const checkCanRead = (access: ChannelAccess) =>
  canReadChannel({
    role: access.role,
    visibility: access.visibility,
    isInChannel: access.isInChannel,
  })
    ? Effect.void
    : Effect.fail(new NoChannelAccess());

/** Which way a page is read from its starting point. */
export type PageOrder = "ascending" | "descending";

/**
 * The query of a page: the rows matching `filter`, in `order` of sequence,
 * one past `limit` to tell whether there are more. Its own function so a
 * test can `EXPLAIN` exactly what {@link readPage} runs.
 */
export const pageQuery = (
  db: EffectPgDatabase | Transaction,
  access: ChannelAccess,
  input: { readonly filter: SQL | undefined; readonly order: PageOrder; readonly limit: number },
) => selectMessages(db, access, input.filter, { order: input.order, limit: input.limit + 1 });

/**
 * The page {@link pageQuery} reads: at most `limit` messages in ascending
 * order of sequence, and whether the extra row was there. `latestSequence`
 * is the caller's, read before the rows, and `filter` keeps every row at or
 * below it (see {@link readLatestSequence}).
 */
export const readPage = (
  db: EffectPgDatabase,
  access: ChannelAccess,
  input: {
    readonly filter: SQL | undefined;
    readonly order: PageOrder;
    readonly limit: number;
    readonly latestSequence: number;
  },
) =>
  Effect.gen(function* () {
    const rows = yield* pageQuery(db, access, input).pipe(Effect.mapError(toDatabaseError));
    const pageRows = rows.slice(0, input.limit);
    const ascending = input.order === "ascending" ? pageRows : pageRows.toReversed();
    return {
      messages: yield* toChannelMessages(db, ascending),
      latestSequence: input.latestSequence,
      hasMore: rows.length > input.limit,
    } satisfies ChannelMessagePage;
  });
