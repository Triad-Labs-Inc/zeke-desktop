import { messagePageMaxLimit } from "@zeke/shared";
import { canPostInChannel, canReadChannel } from "@zeke/shared/workspacePermissions";
import { and, asc, desc, eq, gt, lt, type SQL, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { type ChannelAccess, lockChannel, NoChannelAccess } from "./channels.ts";
import { channelMembers, messages, users, workspaceMembers } from "./schema.ts";
import {
  activeMember,
  type NotAWorkspaceMember,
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
}

/** What {@link sendMessage} answers. */
export interface SentMessage {
  readonly message: ChannelMessage;
  /** The channel's latest sequence, read in the same transaction. */
  readonly latestSequence: number;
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
  readonly authorUserId: string | null;
  readonly authorName: string | null;
  readonly authorImage: string | null;
}

const toChannelMessage = (row: MessageRow): ChannelMessage => ({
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
});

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

/** The channel's latest sequence: 0 when it has no message. */
const readLatestSequence = (db: EffectPgDatabase | Transaction, access: ChannelAccess) =>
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
  rows: ReadonlyArray<MessageRow>,
  limit: number,
  order: "ascending" | "descending",
  latestSequence: number,
): ChannelMessagePage => {
  const pageRows = rows.slice(0, limit);
  const ascending = order === "ascending" ? pageRows : pageRows.toReversed();
  const pageMessages = ascending.map(toChannelMessage);
  const lastSequence = pageMessages.at(-1)?.sequence ?? 0;
  return {
    messages: pageMessages,
    latestSequence: Math.max(latestSequence, lastSequence),
    hasMore: rows.length > limit,
  };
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
  NotAWorkspaceMember | NoChannelAccess | WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.clientMessageId)) {
      return yield* Effect.die(new Error("A clientMessageId must be a uuid."));
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor } = yield* lockChannel(tx, access, []);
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
          return { message: toChannelMessage(saved), latestSequence };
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
        return { message: toChannelMessage(row), latestSequence: sequence };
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
    return toPage(rows, input.limit, "descending", latestSequence);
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
    return toPage(rows, input.limit, "ascending", latestSequence);
  }).pipe(Effect.withSpan("listMessagesAfter"));

/** A channel the member is in, with its latest sequence. */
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
 * lists: every role reads those (`canReadChannel`), and a public channel
 * the member only sees is left out, since the app keeps no copy of it.
 * Empty for a person whose member row is no longer active, as
 * `listChannelsOf` is. Each latest sequence is read from the
 * `(channel_id, sequence)` unique index, scoped by the workspace.
 */
export const listChannelSequences = (
  member: WorkspaceMember,
): Effect.Effect<ReadonlyArray<ChannelSequenceOfMember>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select({
        channelId: channelMembers.channelId,
        latestSequence: sql`coalesce((
          select max(${messages.sequence}) from ${messages}
          where ${messages.workspaceId} = ${channelMembers.workspaceId}
            and ${messages.channelId} = ${channelMembers.channelId}
        ), 0)`.mapWith(Number),
      })
      .from(channelMembers)
      .innerJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.workspaceId, channelMembers.workspaceId),
          eq(workspaceMembers.userId, channelMembers.userId),
        ),
      )
      .where(
        and(
          eq(channelMembers.workspaceId, member.workspaceId),
          eq(channelMembers.userId, member.userId),
          activeMember,
        ),
      )
      .orderBy(asc(channelMembers.channelId))
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("listChannelSequences"));
