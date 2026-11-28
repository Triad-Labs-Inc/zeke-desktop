import { messagePageMaxLimit } from "@zeke/shared";
import {
  canPostInChannel,
  canPostInConversation,
  canReadChannel,
} from "@zeke/shared/workspacePermissions";
import { and, asc, desc, eq, gt, inArray, lt, or, type SQL, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { type ChannelAccess, lockChannel, NoChannelAccess } from "./channels.ts";
import { isListedFor, latestSequenceOf } from "./conversationLists.ts";
import {
  channelMembers,
  channels,
  conversationPeople,
  type MessageKind,
  messages,
  type PeopleAddedEvent,
  users,
  workspaceMembers,
} from "./schema.ts";
import {
  activeMember,
  type NotAWorkspaceMember,
  peopleOfKey,
  uuidShape,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/**
 * Messages: sending one to a channel, reading a channel's messages a page
 * at a time, and the latest sequence of each channel a member is in.
 *
 * Every operation on one channel takes the `ChannelAccess` that only
 * `findChannelAccess` builds, never a bare channel id, and every statement
 * is scoped by the workspace id and the channel id it holds; the one that
 * reads several channels takes the `WorkspaceMember` that only
 * `findWorkspaceMember` builds. Who may read and who may post
 * is decided by `canReadChannel` and `canPostInChannel` in
 * `@zeke/shared/workspacePermissions`.
 *
 * Messages are only ever added. Nothing here edits or deletes one, and a
 * message stays when its author leaves the channel or the workspace: its
 * author's name comes from `users`, which they keep.
 *
 * A conversation is a channel row too (`conversations.ts`), so all of this
 * serves it unchanged. Its history lines (`people-added` entries, written
 * only by `addConversationPeople`) are read here like any message, with
 * the names of the people they name; a send always writes a `text` entry.
 *
 * Nothing here logs, or puts in an error, the text of a message. The text
 * reaches Postgres only as a bound parameter, and a failed query becomes a
 * `DatabaseError`, whose cause the server never logs.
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
}

/**
 * The person's one-to-one is with someone who is no longer an active
 * member of the workspace (`canPostInConversation`): new messages there are
 * refused. Reading it still works.
 */
export class ConversationPersonGone extends Schema.TaggedError<
  ConversationPersonGone,
  { readonly brand: unique symbol }
>()("ConversationPersonGone", {}) {}

/** What {@link sendMessage} answers. */
export interface SentMessage {
  readonly message: ChannelMessage;
  /** The channel's latest sequence, read in the same transaction. */
  readonly latestSequence: number;
  /**
   * For a conversation, everyone its people key names, the sender among
   * them: what the sender already sees in it, for the server to tell them
   * when their routing notes cannot be read. `null` for a channel.
   */
  readonly conversationPeopleIds: ReadonlyArray<string> | null;
}

/**
 * One page of a channel's messages, in ascending order of sequence. See
 * `MessagePage` in `@zeke/shared` for what `latestSequence` and `hasMore`
 * mean for each kind of page.
 */
export interface ChannelMessagePage {
  readonly messages: ReadonlyArray<ChannelMessage>;
  readonly latestSequence: number;
  readonly hasMore: boolean;
}

/** The columns every message read selects: the message, and its author from `users`. */
const messageColumns = {
  id: messages.id,
  channelId: messages.channelId,
  sequence: messages.sequence,
  clientMessageId: messages.clientMessageId,
  text: messages.text,
  createdAt: messages.createdAt,
  kind: messages.kind,
  event: messages.event,
  authorUserId: messages.authorUserId,
  authorName: users.name,
  authorImage: users.image,
};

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
 * `rows` as messages, each history line with the names its people's
 * accounts have now, read in one query. An account deleted since is simply
 * left out of the line.
 */
const toChannelMessages = (db: EffectPgDatabase | Transaction, rows: ReadonlyArray<MessageRow>) =>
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
      };
    });
  });

/** One row as a message; see {@link toChannelMessages}. */
const toChannelMessage = (db: EffectPgDatabase | Transaction, row: MessageRow) =>
  toChannelMessages(db, [row]).pipe(
    Effect.flatMap(([message]) =>
      message === undefined
        ? Effect.die(new Error("A message row was lost while reading it."))
        : Effect.succeed(message),
    ),
  );

/**
 * The messages of the channel `access` names that match `filter`, each with
 * its author. A left join, so a message whose author's account was deleted
 * is still read, with no author.
 */
const selectMessages = (
  db: EffectPgDatabase | Transaction,
  access: ChannelAccess,
  filter: SQL | undefined,
) =>
  db
    .select(messageColumns)
    .from(messages)
    .leftJoin(users, eq(users.id, messages.authorUserId))
    .where(
      and(
        eq(messages.workspaceId, access.workspaceId),
        eq(messages.channelId, access.channelId),
        filter,
      ),
    );

/**
 * The channel's latest sequence: 0 when it has no message. Inside a write
 * that holds the channel's lock it is also the number of its entries, since
 * sequences have no gaps. `conversations.ts` uses it too; `index.ts` does
 * not export it.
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
const checkPageRequest = (limit: number, sequence: number | undefined) =>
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
const checkCanRead = (access: ChannelAccess) =>
  canReadChannel({
    role: access.role,
    visibility: access.visibility,
    isInChannel: access.isInChannel,
  })
    ? Effect.void
    : Effect.fail(new NoChannelAccess());

/**
 * `rows` read one past `limit`, in the order the page was read, as the
 * page: at most `limit` messages in ascending order of sequence, and
 * whether the extra row was there. `latestSequence` is read after the
 * rows, outside a transaction, so it can only be later than them; taking
 * the larger of it and the page's last sequence keeps the promise that it
 * is never less, whatever happens to the channel in between.
 */
const toPage = (
  db: EffectPgDatabase,
  rows: ReadonlyArray<MessageRow>,
  limit: number,
  order: "ascending" | "descending",
  latestSequence: number,
) =>
  Effect.gen(function* () {
    const pageRows = rows.slice(0, limit);
    const ascending = order === "ascending" ? pageRows : pageRows.toReversed();
    const pageMessages = yield* toChannelMessages(db, ascending);
    const lastSequence = pageMessages.at(-1)?.sequence ?? 0;
    return {
      messages: pageMessages,
      latestSequence: Math.max(latestSequence, lastSequence),
      hasMore: rows.length > limit,
    } satisfies ChannelMessagePage;
  });

/**
 * The refusal of a one-to-one whose other person is no longer an active
 * member (`canPostInConversation`), read inside the send after its locks.
 * The people are the ones the conversation's key names (`peopleOfKey`), so
 * a one-to-one with an account deleted since (its `conversation_people`
 * row gone with it) is still a one-to-one whose other person is gone.
 *
 * The other person's member row is read without locking it, on purpose:
 * locking it would make every message in a one-to-one wait for every write
 * to that person anywhere in the workspace. The price is a race with their
 * removal that lets at most one message through, which is harmless: it is a
 * message in a conversation its sender could reach a moment before, and
 * the removed person can no longer read it.
 */
const checkConversationPerson = (
  tx: Transaction,
  access: ChannelAccess,
  peopleIds: ReadonlyArray<string>,
) => {
  if (peopleIds.length !== 2) {
    return Effect.void;
  }
  return tx
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, access.workspaceId),
        inArray(workspaceMembers.userId, [...peopleIds]),
        activeMember,
      ),
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.flatMap((activeRows) => {
        const active = new Set(activeRows.map((row) => row.userId));
        const people = peopleIds.map((userId) => ({ isInWorkspace: active.has(userId) }));
        return canPostInConversation({ people })
          ? Effect.void
          : Effect.fail(new ConversationPersonGone());
      }),
    );
};

/**
 * Saves a message in the channel `access` names, in one transaction, and
 * answers it with the channel's latest sequence.
 *
 * The transaction starts with `lockChannel`: the sender's member row, then
 * the channel row, in the lock order in `workspaces.ts`. A sender no longer
 * in the workspace fails with {@link NotAWorkspaceMember}, one who can no
 * longer see the channel with {@link NoChannelAccess}, and one who sees it
 * but is not in it (`canPostInChannel`) with {@link WorkspaceRoleNotAllowed}.
 * In a one-to-one whose other person left the workspace, a new message
 * fails with {@link ConversationPersonGone}; a retry of one saved before
 * is still answered. Every message sent is a `text` entry: history lines
 * are written only by `addConversationPeople`.
 *
 * A message this author already sent in this channel with the same
 * `clientMessageId` is answered as it was saved, and nothing is written:
 * the text of the retry is ignored.
 *
 * The sequence is the channel's largest one plus 1, read and written while
 * this transaction holds the channel row's lock. Every send to the channel
 * takes that lock, so sends take turns: each sees the one before it, and no
 * two get the same number. A Postgres sequence would not do: one sequence
 * is shared by every channel, and a rolled-back transaction leaves a gap in
 * it, while a channel's numbers must run 1, 2, 3 with none missing. A send
 * that fails rolls back before it commits a number, so it leaves no gap
 * either. The unique constraint on `(channel_id, sequence)` is the
 * backstop. Holding the lock also means a retry fired at the same moment
 * as the first send waits, then finds it.
 *
 * The text is saved as given. The server checks it first
 * (`messageText.ts`); the `clientMessageId` must be a uuid, which the
 * server also checks, so another shape is a defect here.
 */
export const sendMessage = (
  access: ChannelAccess,
  input: { readonly clientMessageId: string; readonly text: string },
): Effect.Effect<
  SentMessage,
  | NotAWorkspaceMember
  | NoChannelAccess
  | WorkspaceRoleNotAllowed
  | ConversationPersonGone
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.clientMessageId)) {
      return yield* Effect.die(new Error("A clientMessageId must be a uuid."));
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel } = yield* lockChannel(tx, access, []);
        if (channel.kind === "conversation" && channel.peopleKey === null) {
          // The `channels_kind_shape_check` constraint gives every conversation a key.
          return yield* Effect.die(new Error("A conversation has no people key."));
        }
        const conversationPeopleIds =
          channel.peopleKey === null ? null : peopleOfKey(channel.peopleKey);
        if (!canPostInChannel({ isInChannel: actor.isInChannel })) {
          // The tag every refused channel action uses. Here it means "not in
          // the channel", which the server answers as "Join this channel
          // before you post in it."
          return yield* new WorkspaceRoleNotAllowed();
        }
        const [saved] = yield* selectMessages(
          tx,
          access,
          and(
            eq(messages.authorUserId, actor.userId),
            eq(messages.clientMessageId, input.clientMessageId),
          ),
        ).pipe(Effect.mapError(toDatabaseError));
        const latestSequence = yield* readLatestSequence(tx, access);
        if (saved !== undefined) {
          return {
            message: yield* toChannelMessage(tx, saved),
            latestSequence,
            conversationPeopleIds,
          };
        }
        if (conversationPeopleIds !== null) {
          yield* checkConversationPerson(tx, access, conversationPeopleIds);
        }
        const sequence = latestSequence + 1;
        const [inserted] = yield* tx
          .insert(messages)
          .values({
            workspaceId: access.workspaceId,
            channelId: access.channelId,
            sequence,
            authorUserId: actor.userId,
            clientMessageId: input.clientMessageId,
            text: input.text,
            kind: "text",
          })
          .returning({ id: messages.id })
          .pipe(Effect.mapError(toDatabaseError));
        if (inserted === undefined) {
          // `insert ... returning` gives back the row it wrote.
          return yield* Effect.die(new Error("Saving a message returned no row."));
        }
        const [row] = yield* selectMessages(tx, access, eq(messages.id, inserted.id)).pipe(
          Effect.mapError(toDatabaseError),
        );
        if (row === undefined) {
          return yield* Effect.die(new Error("A message vanished inside its own transaction."));
        }
        return {
          message: yield* toChannelMessage(tx, row),
          latestSequence: sequence,
          conversationPeopleIds,
        };
      }),
    );
  }).pipe(Effect.withSpan("sendMessage"));

/**
 * The page of at most `limit` messages just before sequence `before`, or
 * the newest page when `before` is `undefined`, in ascending order.
 * `hasMore` says whether older messages exist before the page's first.
 *
 * Who may: `canReadChannel`, else {@link NoChannelAccess}. This is a read,
 * so it trusts `access` from this request, as `listChannelMembers` does.
 * `limit` must be 1 to `messagePageMaxLimit` (see `checkPageRequest`).
 */
export const listMessagesBefore = (
  access: ChannelAccess,
  input: { readonly before: number | undefined; readonly limit: number },
): Effect.Effect<ChannelMessagePage, NoChannelAccess | DatabaseError, Database> =>
  Effect.gen(function* () {
    yield* checkPageRequest(input.limit, input.before);
    yield* checkCanRead(access);
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* selectMessages(
      drizzle,
      access,
      input.before === undefined ? undefined : lt(messages.sequence, input.before),
    )
      .orderBy(desc(messages.sequence))
      .limit(input.limit + 1)
      .pipe(Effect.mapError(toDatabaseError));
    const latestSequence = yield* readLatestSequence(drizzle, access);
    return yield* toPage(drizzle, rows, input.limit, "descending", latestSequence);
  }).pipe(Effect.withSpan("listMessagesBefore"));

/**
 * The page of at most `limit` messages just after sequence `after`, in
 * ascending order. `hasMore` says whether more messages exist after the
 * page's last, so a caller catching up asks again from there until it is
 * false.
 *
 * Who may, and the limit: as {@link listMessagesBefore}.
 */
export const listMessagesAfter = (
  access: ChannelAccess,
  input: { readonly after: number; readonly limit: number },
): Effect.Effect<ChannelMessagePage, NoChannelAccess | DatabaseError, Database> =>
  Effect.gen(function* () {
    yield* checkPageRequest(input.limit, input.after);
    yield* checkCanRead(access);
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* selectMessages(drizzle, access, gt(messages.sequence, input.after))
      .orderBy(asc(messages.sequence))
      .limit(input.limit + 1)
      .pipe(Effect.mapError(toDatabaseError));
    const latestSequence = yield* readLatestSequence(drizzle, access);
    return yield* toPage(drizzle, rows, input.limit, "ascending", latestSequence);
  }).pipe(Effect.withSpan("listMessagesAfter"));

/** A channel the member is in, or a conversation in their list, with its latest sequence. */
export interface ChannelSequenceOfMember {
  readonly channelId: string;
  /** 0 when the channel has no message yet. */
  readonly latestSequence: number;
}

/**
 * The latest sequence of each channel the member is in, by channel id: one
 * query for what would otherwise be a page read per channel, for the
 * desktop app's catch-up after a reconnect.
 *
 * Only the channels the member is in, the same channels `listChannelsOf`
 * lists, and the conversations their list shows (`isListedFor`, the same
 * ones `listConversationsOf` lists): every role reads those
 * (`canReadChannel`), and a public channel the member only sees is left
 * out, since the app keeps no copy of it, as are their hidden
 * conversations. Empty for a person whose member row is no longer active,
 * as `listChannelsOf` is. Each latest sequence is read from the
 * `(channel_id, sequence)` unique index, scoped by the workspace.
 */
export const listChannelSequences = (
  member: WorkspaceMember,
): Effect.Effect<ReadonlyArray<ChannelSequenceOfMember>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* (
      drizzle
        .select({
          channelId: channelMembers.channelId,
          latestSequence: latestSequenceOf(channelMembers.workspaceId, channelMembers.channelId),
        })
        .from(channelMembers)
        .innerJoin(
          workspaceMembers,
          and(
            eq(workspaceMembers.workspaceId, channelMembers.workspaceId),
            eq(workspaceMembers.userId, channelMembers.userId),
          ),
        )
        .innerJoin(
          channels,
          and(
            eq(channels.id, channelMembers.channelId),
            eq(channels.workspaceId, channelMembers.workspaceId),
          ),
        )
        // Only a conversation has a row here.
        .leftJoin(
          conversationPeople,
          and(
            eq(conversationPeople.channelId, channelMembers.channelId),
            eq(conversationPeople.workspaceId, channelMembers.workspaceId),
            eq(conversationPeople.userId, channelMembers.userId),
          ),
        )
        .where(
          and(
            eq(channelMembers.workspaceId, member.workspaceId),
            eq(channelMembers.userId, member.userId),
            activeMember,
            or(
              eq(channels.kind, "channel"),
              and(eq(channels.kind, "conversation"), isListedFor(member.userId)),
            ),
          ),
        )
        .orderBy(asc(channelMembers.channelId))
        .pipe(Effect.mapError(toDatabaseError))
    );
  }).pipe(Effect.withSpan("listChannelSequences"));
