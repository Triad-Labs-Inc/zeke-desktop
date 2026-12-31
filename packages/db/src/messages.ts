import { mentionClaimsOf, mentionsNothing } from "@zeke/shared/mentionClaims";
import type { ChannelNotify } from "@zeke/shared/notifySettings";
import { messageChangesMaxLimit } from "@zeke/shared/Server";
import { canPostInChannel, canPostInConversation } from "@zeke/shared/workspacePermissions";
import { and, asc, eq, gt, inArray, lt, lte, sql } from "drizzle-orm";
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
import {
  type ChannelAccess,
  ChannelArchived,
  type ChannelScope,
  lockChannel,
  type NoChannelAccess,
} from "./channels.ts";
import {
  isListedMembershipFor,
  membershipChannel,
  membershipConversationPeople,
  membershipWorkspaceMember,
} from "./conversationLists.ts";
import { latestChangeOf, latestPositionOf, latestSequenceOf } from "./latestSequence.ts";
import { checkedLatestPosition, checkedPosition, livePositionNow } from "./messagePositions.ts";
import { endMessageDraft } from "./messageDrafts.ts";
import { attachFiles, type MessageFileNotFound, type MessageFileNotReady } from "./messageFiles.ts";
import { linkPreviewUrlsIn, storedLinkPreviewsOf } from "./linkPreviewRows.ts";
import {
  checkMentionClaims,
  mentionCountOf,
  type MentionRowsWritten,
  resolveMentions,
  slackPeopleRuleForZeke,
  type TooManyMentions,
  writeMentionRows,
} from "./mentions.ts";
import {
  type ChannelMessage,
  type ChannelMessagePage,
  checkCanRead,
  type PageBy,
  checkPageRequest,
  readLatestChange,
  readLatestPositions,
  readLatestPositionsByPosition,
  readLatestSequence,
  readLatestSequenceAndPosition,
  readPage,
  selectMessages,
  toChannelMessage,
  toChannelMessages,
} from "./messageRows.ts";
import {
  channelMembers,
  channels,
  conversationPeople,
  type DocSharedEvent,
  isChangedRow,
  isMainListRow,
  isShownInPositionsRow,
  isShownRow,
  messages,
  type StoredLinkPreview,
  type StoredMentions,
  workspaceMembers,
} from "./schema.ts";
import { unreadCountOf } from "./readPositions.ts";
import {
  checkSlackPost,
  queueSlackJob,
  type SlackAccountNeeded,
  slackSyncOf,
  type SlackTextTooLong,
} from "./slack/slackOutbound.ts";
import {
  countReply,
  findReplyParent,
  type ParentMessageNotFound,
  type ReplyNotAllowed,
} from "./threads.ts";
import {
  activeMember,
  type NotAWorkspaceMember,
  splitPeopleKey,
  uuidShape,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/**
 * Messages: sending one to a channel (a reply to a thread included),
 * reading a channel's messages a page at a time, and the latest sequence
 * of each channel a member is in. How a row reads as a message is in
 * `messageRows.ts`; a thread's own reads are in `threads.ts`.
 *
 * Every operation on one channel takes the `ChannelAccess` that only
 * `findChannelAccess` builds, never a bare channel id, and every statement
 * is scoped by the workspace id and the channel id it holds; the one that
 * reads several channels takes the `WorkspaceMember` that only
 * `findWorkspaceMember` builds. Who may read and who may post
 * is decided by `canReadChannel` and `canPostInChannel` in
 * `@zeke/shared/workspacePermissions`.
 *
 * Nothing here edits or deletes a message (an edit is `messageEdits.ts`,
 * a delete `messageDeletes.ts`), and a message stays when its author
 * leaves the channel or the workspace: its author's name comes from
 * `users`, which they keep. The pages carry the channel's latest change
 * beside its latest sequence, and {@link listMessagesChangedAfter} reads
 * the rows changed since a number.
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
  /**
   * Whether this call newly inserted the message row (`false` when an
   * idempotent retry returned an already-saved row for the same
   * `clientMessageId`).
   */
  readonly inserted: boolean;
  /** The channel's latest sequence, read in the same transaction. */
  readonly latestSequence: number;
  /**
   * The channel's largest position, read in the same transaction: the new
   * message's own for a message just saved.
   */
  readonly latestPosition: number;
  /**
   * For a conversation, everyone its people key names, the sender among
   * them: what the sender already sees in it, for the server to tell them
   * when their routing notes cannot be read. `null` for a channel.
   */
  readonly conversationPeopleIds: ReadonlyArray<string> | null;
  /**
   * Who the message counts as a mention for, from the rows this send
   * wrote (`writeMentionRows`): `null` when it wrote none, and for a retry
   * answered with the message saved before, which writes nothing.
   */
  readonly mentionRows: MentionRowsWritten | null;
  /** This send ended the draft it named: `false` for none, one of another box, and a retry. */
  readonly draftEnded: boolean;
  /**
   * In a channel synced with Slack, the job that posts it there as its
   * author (`slackOutbound.ts`), for the server to hand the live queue;
   * missing when nothing goes to Slack.
   */
  readonly slackJobId?: string;
}

/** The thread a message is sent to as a reply (see `threads.ts`). */
export interface ReplyTo {
  readonly parentMessageId: string;
  /** Whether the reply also shows in the channel's main list. */
  readonly alsoInChannel: boolean;
}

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
export const checkConversationPerson = (
  tx: Transaction,
  access: ChannelAccess,
  people: {
    readonly userIds: ReadonlyArray<string>;
    readonly slackPersonIds: ReadonlyArray<string>;
  },
) => {
  if (people.slackPersonIds.length > 0 || people.userIds.length !== 2) {
    return Effect.void;
  }
  return tx
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, access.workspaceId),
        inArray(workspaceMembers.userId, [...people.userIds]),
        activeMember,
      ),
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.flatMap((activeRows) => {
        const active = new Set(activeRows.map((row) => row.userId));
        const members = people.userIds.map((userId) => ({ isInWorkspace: active.has(userId) }));
        return canPostInConversation({ people: members })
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
 * the text, the parent and the flag of the retry are ignored. That comes
 * before every other check below, so a retry after a lost answer always
 * gets the saved message.
 *
 * With `reply`, the message is a reply in that message's thread, checked
 * after the one-to-one rule: a parent that is not a message of this
 * channel fails with {@link ParentMessageNotFound} (one error, whichever
 * channel or workspace it is in, or none), and a parent that is a reply or
 * a history line with {@link ReplyNotAllowed} (`findReplyParent`). The
 * reply is inserted and counted on its parent (`countReply`) in this same
 * transaction, under the channel's lock: the summary is stored on the
 * parent, not counted when read, so a page of the main list needs no
 * aggregate per parent, and its `last_reply_sequence` gives clients an
 * order to compare two summaries by. The same statement keeps the
 * summary's recent repliers, moves the sender's seen position in the
 * thread to their reply, and makes the people the reply names by name
 * follow the thread (`thread_reads`), so a reply costs no statement more
 * than it did; a main-list message runs none of it.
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
 * as the first send waits, then finds it. A reply takes the channel's
 * next number like any message.
 *
 * The text is saved as given. The server checks it first
 * (`messageText.ts`); the `clientMessageId` must be a uuid, which the
 * server also checks, so another shape is a defect here.
 *
 * Mentions (`mentions.ts`): the text's tokens are read first, with no
 * statement, and a text that names more than `maxMentionedPeople` people
 * fails with {@link TooManyMentions} before the transaction. A text with
 * tokens is resolved after the checks above and saved in the message's
 * `mentions`, and its `message_mentions` rows are written after the insert,
 * in this transaction. `onlineUserIds` are the people the workspace's room
 * says are online, read only for a text with `<!here>` (empty otherwise, or
 * when the room could not say).
 *
 * Files (`messageFiles.ts`): with `fileIds`, the insert sets the message's
 * `file_count` and one statement attaches the person's completed uploads
 * for this channel to it, in order (`attachFiles`), after the checks
 * above; one that is not theirs, not complete, sent already or not of
 * this channel fails the whole send with {@link MessageFileNotFound} or
 * {@link MessageFileNotReady}, and nothing is saved. A send without files
 * runs no statement more. A retry answers the message saved with its
 * files, and attaches nothing again. The text may then be empty: the
 * server checks that rule (`SendMessageRequest`).
 *
 * Slack (`slackOutbound.ts`): in a channel synced with Slack, a new
 * message needs someone to post it (`checkSlackPost`): the sender's own
 * connected Slack account, or with `slackBot` the Zeke Sync bot under
 * their Zeke name ({@link SlackAccountNeeded} with neither), and a text of
 * at most `slackTextMaxLength` characters written as Slack's
 * ({@link SlackTextTooLong}), checked after the one-to-one rule (a retry
 * is answered before), and its job to Slack is inserted after it, with
 * who it goes as: its text is posted, with its files. Every new
 * message gets its job, so whatever cannot go (a reply whose thread is
 * not in Slack) says
 * so to its author, never silently. A channel not synced costs one index
 * probe.
 *
 * Drafts (`messageDrafts.ts`): with `draftId`, that draft of the sender ends
 * in this transaction, so it is gone exactly when the message is there; a
 * retry ends it too. A draft of another box than the message's own is left
 * alone, and a send without one touches no draft.
 *
 * Agents: with `sentByAgent`, an agent sends it as the person, who stays its
 * author in every rule above. The name is saved beside the text and goes to
 * Slack as a line below it, which counts to Slack's length.
 */
export const sendMessage = (
  access: ChannelAccess,
  input: MessageToSend,
): Effect.Effect<SentMessage, SendMessageError, Database> =>
  sendMessageChecked(access, input, (_, locking) => locking);

/** What {@link sendMessage} is given. */
export interface MessageToSend {
  readonly clientMessageId: string;
  readonly text: string;
  readonly reply: ReplyTo | null;
  /** Read only for a text with `<!here>`; none when left out. */
  readonly onlineUserIds?: ReadonlyArray<string>;
  /** The person's completed uploads to send with it, in order; none when left out. */
  readonly fileIds?: ReadonlyArray<string>;
  /** `SLACK_BOT=on`: Zeke Sync may post for a sender without an account. */
  readonly slackBot?: boolean;
  /** The draft it was written as, a uuid; none when left out. */
  readonly draftId?: string | undefined;
  /** The agent that sends it as the person, by name; none when they do. */
  readonly sentByAgent?: string | undefined;
}

type ChannelLocking = ReturnType<typeof lockChannel>;
type LockedChannel = Effect.Success<ChannelLocking>;

type SendMessageError =
  | TooManyMentions
  | NotAWorkspaceMember
  | NoChannelAccess
  | ChannelArchived
  | WorkspaceRoleNotAllowed
  | ConversationPersonGone
  | ParentMessageNotFound
  | ReplyNotAllowed
  | MessageFileNotFound
  | MessageFileNotReady
  | SlackAccountNeeded
  | SlackTextTooLong
  | DatabaseError;

/**
 * {@link sendMessage} with a say in how it takes its locks, those of the
 * sender's member row and the channel: when `lock` fails, nothing is sent.
 * `index.ts` does not export it.
 *
 * Whoever stops waiting stops the send only while it waits for those locks.
 */
export const sendMessageChecked = <E>(
  access: ChannelAccess,
  input: MessageToSend,
  lock: (tx: Transaction, locking: ChannelLocking) => Effect.Effect<LockedChannel, E>,
): Effect.Effect<SentMessage, SendMessageError | E, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.clientMessageId)) {
      return yield* Effect.die(new Error("A clientMessageId must be a uuid."));
    }
    const claims = mentionClaimsOf(input.text);
    yield* checkMentionClaims(claims);
    const fileIds = input.fileIds ?? [];
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel } = yield* Effect.interruptible(
          lock(tx, lockChannel(tx, access, [])),
        );
        if (channel.kind === "conversation" && channel.peopleKey === null) {
          // The `channels_kind_shape_check` constraint gives every conversation a key.
          return yield* Effect.die(new Error("A conversation has no people key."));
        }
        const conversationKey =
          channel.peopleKey === null ? null : splitPeopleKey(channel.peopleKey);
        const conversationPeopleIds = conversationKey?.userIds ?? null;
        if (channel.isArchived) {
          return yield* new ChannelArchived();
        }
        if (!canPostInChannel({ isInChannel: actor.isInChannel, isArchived: channel.isArchived })) {
          // The tag every refused channel action uses. Here it means "not in
          // the channel", which the server answers as "Join this channel
          // before you post in it."
          return yield* new WorkspaceRoleNotAllowed();
        }
        // A deleted message is found too, so a retry never saves its text again.
        // Probe the unique index first so the >99.9% non-retry path skips the
        // heavyweight `selectMessages` query and its correlated subqueries.
        const [existing] = yield* tx
          .select({ id: messages.id })
          .from(messages)
          .where(
            and(
              eq(messages.workspaceId, access.workspaceId),
              eq(messages.channelId, access.channelId),
              eq(messages.authorUserId, actor.userId),
              eq(messages.clientMessageId, input.clientMessageId),
            ),
          )
          .limit(1)
          .pipe(Effect.mapError(toDatabaseError));
        if (existing !== undefined) {
          const [saved] = yield* selectMessages(tx, access, eq(messages.id, existing.id)).pipe(
            Effect.mapError(toDatabaseError),
          );
          if (saved !== undefined) {
            const latest = yield* readLatestSequenceAndPosition(tx, access);
            return {
              message: yield* toChannelMessage(tx, access, saved),
              inserted: false,
              latestSequence: latest.latestSequence,
              latestPosition: latest.latestPosition,
              conversationPeopleIds,
              mentionRows: null,
              // The send that saved the message ended its draft; this one may name another.
              draftEnded: false,
            };
          }
        }
        const latestSequence = yield* readLatestSequence(tx, access);
        const sync = yield* slackSyncOf(tx, access, { botOn: input.slackBot === true });
        if (conversationKey !== null && sync === undefined) {
          yield* checkConversationPerson(tx, access, conversationKey);
        }
        const sentByAgent = input.sentByAgent ?? null;
        const postAs =
          sync === undefined ? null : yield* checkSlackPost(sync, input.text, { sentByAgent });
        const parentMessageId =
          input.reply === null
            ? null
            : yield* findReplyParent(tx, access, input.reply.parentMessageId);
        const mentions = yield* resolveMentions(
          tx,
          access,
          claims,
          channel.kind,
          slackPeopleRuleForZeke({
            sync,
            role: actor.role,
            conversationSlackPersonIds: conversationKey?.slackPersonIds,
          }),
        );
        const linkPreviews = storedLinkPreviewsOf(linkPreviewUrlsIn(channel, input.text));
        const sequence = latestSequence + 1;
        const inserted = yield* insertMessage(tx, access, {
          sequence,
          clientMessageId: input.clientMessageId,
          text: input.text,
          parentMessageId,
          alsoInChannel: input.reply?.alsoInChannel ?? false,
          mentions,
          fileCount: fileIds.length,
          authorUserId: actor.userId,
          slackAuthorId: null,
          onlineUserIds: input.onlineUserIds ?? [],
          linkPreviews,
          sentByAgent,
        });
        if (fileIds.length > 0) {
          yield* attachFiles(tx, access, { messageId: inserted.messageId, fileIds });
        }
        // The draft it was written as is over, if that is of the box the message goes to.
        const draftEnded =
          input.draftId !== undefined &&
          (yield* endMessageDraft(tx, access, input.draftId, {
            channelId: access.channelId,
            parentMessageId,
          }));
        // The job decides when it runs what can go (`slackOutbound.ts` in
        // `apps/server`): a reply needs its thread in Slack; files go with
        // the text.
        const slackJobId =
          sync !== undefined && postAs !== null
            ? yield* queueSlackJob(tx, access, sync, {
                messageId: inserted.messageId,
                as: postAs,
                kind: "post",
              })
            : undefined;
        // For a plain channel message with no reply, files, mentions, or link
        // previews, build the message directly from `INSERT ... RETURNING` and
        // the locked actor row instead of running `selectMessages` under the
        // channel lock.
        const message: ChannelMessage =
          input.reply === null &&
          fileIds.length === 0 &&
          mentions === null &&
          linkPreviews === null &&
          channel.kind === "channel" &&
          actor.name !== null
            ? {
                id: inserted.messageId,
                channelId: access.channelId,
                sequence,
                position: inserted.position,
                clientMessageId: input.clientMessageId,
                author: { userId: actor.userId, name: actor.name, image: actor.image },
                slackAuthor: null,
                openInSlackUrl: null,
                fromSlack: false,
                slackHistory: false,
                copiedFromSlack: false,
                slackNotSent: false,
                slackNotSentReason: null,
                slackPending: false,
                onlyInZeke: false,
                slackFiles: [],
                text: input.text,
                createdAt: inserted.createdAt,
                event: null,
                thread: null,
                reply: null,
                mentions: null,
                mentionsReader: false,
                mentionChange: null,
                editedAt: null,
                change: null,
                deletedAt: null,
                reactions: [],
                files: [],
                filesNotCopied: 0,
                linkPreviews: [],
                linkPreviewsRemoved: false,
                // A message just sent is in no one's pins or saved items yet.
                pinned: null,
                isSaved: false,
                sentByAgent,
              }
            : yield* readMessage(tx, access, inserted.messageId);
        const sent: SentMessage = {
          message,
          inserted: true,
          latestSequence: sequence,
          // Taken under the channel's lock past the largest: the latest.
          latestPosition: inserted.position,
          conversationPeopleIds,
          mentionRows: inserted.mentionRows,
          draftEnded,
          ...(slackJobId === undefined ? {} : { slackJobId }),
        };
        return sent;
      }),
    );
  }).pipe(Effect.withSpan("sendMessage"));

/** What {@link insertMessage} writes. */
export interface MessageToInsert {
  /** The channel's next sequence, read under its lock. */
  readonly sequence: number;
  readonly clientMessageId: string;
  readonly text: string;
  /** The parent `findReplyParent` found, for a reply. */
  readonly parentMessageId: string | null;
  readonly alsoInChannel: boolean;
  /** What `resolveMentions` resolved the text to. */
  readonly mentions: StoredMentions | null;
  readonly fileCount: number;
  /** The member who wrote it; `null` for someone only in Slack. */
  readonly authorUserId: string | null;
  /** For a message from Slack, its Slack author (`slack_people`). */
  readonly slackAuthorId: string | null;
  /** Read only for a text with `<!here>`. */
  readonly onlineUserIds: ReadonlyArray<string>;
  /**
   * Its link previews (`linkPreviews.ts`): its text's links for a send,
   * Slack's unfurls for a message from Slack; `null` for none.
   */
  readonly linkPreviews: ReadonlyArray<StoredLinkPreview> | null;
  /** For a doc card (`docCards.ts`): the row is `doc-shared`, not `text`. */
  readonly docShared?: DocSharedEvent;
  /** The agent that sends it as its author, by name; none when left out. */
  readonly sentByAgent?: string | null;
}

/**
 * The writes of a new message, inside a send's transaction after its locks
 * and checks: the insert, its count on its parent for a reply
 * (`countReply`) and its `message_mentions` rows (`writeMentionRows`), each
 * skipped when it has nothing to do. Answers the row's id and who it counts
 * as a mention for (`null` for nobody). {@link sendMessage} and the Slack
 * writer (`slackMessages.ts`) both write through it, so a message from
 * Slack is the same row, counted and mentioned the same way.
 *
 * The insert also takes the next position of Zeke's rows
 * (`livePositionSql`, `messagePositions.ts`): one probe at the end of the
 * `(channel_id, position)` unique index inside the insert, no statement
 * more.
 */
export const insertMessage = (tx: Transaction, scope: ChannelScope, input: MessageToInsert) =>
  Effect.gen(function* () {
    const positionSql = yield* livePositionNow(scope);
    const [inserted] = yield* tx
      .insert(messages)
      .values({
        workspaceId: scope.workspaceId,
        channelId: scope.channelId,
        sequence: input.sequence,
        authorUserId: input.authorUserId,
        clientMessageId: input.clientMessageId,
        text: input.text,
        ...(input.docShared === undefined
          ? { kind: "text" as const }
          : { kind: "doc-shared" as const, event: input.docShared }),
        parentMessageId: input.parentMessageId,
        alsoInChannel: input.alsoInChannel,
        mentions: input.mentions,
        fileCount: input.fileCount,
        slackAuthorId: input.slackAuthorId,
        position: positionSql,
        linkPreviews: input.linkPreviews,
        sentByAgent: input.sentByAgent ?? null,
      })
      .returning({ id: messages.id, position: messages.position, createdAt: messages.createdAt })
      .pipe(Effect.mapError(toDatabaseError));
    if (inserted === undefined) {
      // `insert ... returning` gives back the row it wrote.
      return yield* Effect.die(new Error("Saving a message returned no row."));
    }
    const position = yield* checkedPosition(inserted.position);
    if (input.parentMessageId !== null) {
      // The people it names by name follow the thread from now on.
      yield* countReply(
        tx,
        scope,
        inserted.id,
        input.mentions?.userIds ?? [],
        input.authorUserId !== null,
      );
    }
    const mentionRows =
      input.mentions === null
        ? null
        : yield* writeMentionRows(tx, scope, {
            messageId: inserted.id,
            sequence: input.sequence,
            authorUserId: input.authorUserId,
            mentions: input.mentions,
            isPlainReply: input.parentMessageId !== null && !input.alsoInChannel,
            onlineUserIds: input.onlineUserIds,
          });
    return {
      messageId: inserted.id,
      position,
      createdAt: inserted.createdAt,
      mentionRows: mentionRows === null || mentionsNothing(mentionRows) ? null : mentionRows,
    };
  });

/**
 * A message just written, read back in its transaction: after the count,
 * so a reply carries its parent's new summary.
 */
export const readMessage = (tx: Transaction, scope: ChannelScope, messageId: string) =>
  Effect.gen(function* () {
    const [row] = yield* selectMessages(tx, scope, eq(messages.id, messageId)).pipe(
      Effect.mapError(toDatabaseError),
    );
    if (row === undefined) {
      return yield* Effect.die(new Error("A message vanished inside its own transaction."));
    }
    return yield* toChannelMessage(tx, scope, row);
  });

export type { PageBy } from "./messageRows.ts";

/**
 * The rows of a main-list page: every row but the plain replies
 * ({@link isMainListRow}, which lets `messages_main_list_idx`, or
 * `messages_main_list_position_idx` by position, serve it) and the hidden
 * tombstones ({@link isShownRow}; by position {@link isShownInPositionsRow},
 * which shows the link's line too), at or below the channel's latest
 * sequence (largest position) and, for an older page, before `before`.
 */
export const mainListPageFilter = (
  input:
    | {
        readonly by?: "sequence";
        readonly before: number | undefined;
        readonly latestSequence: number;
      }
    | {
        readonly by: "position";
        readonly before: number | undefined;
        readonly latestPosition: number;
      },
) => {
  const byPosition = input.by === "position";
  const column = byPosition ? messages.position : messages.sequence;
  const shown = byPosition ? isShownInPositionsRow : isShownRow;
  const bound = input.by === "position" ? input.latestPosition : input.latestSequence;
  return and(
    isMainListRow,
    shown,
    lte(column, bound),
    input.before === undefined ? undefined : lt(column, input.before),
  );
};

/**
 * The message the person sent to the channel with `clientMessageId`, or `null`: what a retry of
 * that send would answer, without sending. Never someone else's, though they chose the same id;
 * one deleted since is found too. Whoever may read the channel may ask, also once it is archived
 * or they may no longer post there. `clientMessageId` must be a uuid, which the server checks.
 */
export const findSentMessage = (
  access: ChannelAccess,
  clientMessageId: string,
): Effect.Effect<ChannelMessage | null, NoChannelAccess | DatabaseError, Database> =>
  Effect.gen(function* () {
    yield* checkCanRead(access);
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* selectMessages(
      drizzle,
      access,
      and(eq(messages.authorUserId, access.userId), eq(messages.clientMessageId, clientMessageId)),
    ).pipe(Effect.mapError(toDatabaseError));
    return row === undefined ? null : yield* toChannelMessage(drizzle, access, row);
  }).pipe(Effect.withSpan("findSentMessage"));

/**
 * The page of at most `limit` main-list messages just before sequence
 * `before`, or the newest page when `before` is `undefined`, in ascending
 * order. Plain replies are left out, so the sequences can have gaps, and a
 * page is short only at the start of the channel. `hasMore` says whether
 * older main-list messages exist before the page's first.
 *
 * The latest sequence is read first, then the rows up to it (see
 * `readLatestSequence`), so the newest page holds every main-list message
 * up to its `latestSequence`: the desktop app takes it as known up to
 * there.
 *
 * By position (`by: "position"`), `before` is a position and the order is
 * by position: the largest position is read first with the latest sequence
 * and change (one statement, `readLatestPositionsByPosition`), then the
 * rows up to it through `messages_main_list_position_idx`, and the page
 * answers it as `latestPosition`. The link's line shows there.
 *
 * Who may: `canReadChannel`, else {@link NoChannelAccess}. This is a read,
 * so it trusts `access` from this request, as `listChannelMembers` does.
 * `limit` must be 1 to `messagePageMaxLimit` (see `checkPageRequest`).
 */
export const listMessagesBefore = (
  access: ChannelAccess,
  input: { readonly before: number | undefined; readonly limit: number; readonly by?: PageBy },
): Effect.Effect<ChannelMessagePage, NoChannelAccess | DatabaseError, Database> =>
  Effect.gen(function* () {
    yield* checkPageRequest(input.limit, input.before);
    yield* checkCanRead(access);
    const drizzle = drizzleOf(yield* Database);
    if (input.by === "position") {
      const latest = yield* readLatestPositionsByPosition(drizzle, access);
      if (latest.latestSequence === 0) {
        return { messages: [], ...latest, hasMore: false };
      }
      return yield* readPage(drizzle, access, {
        filter: mainListPageFilter({
          by: "position",
          before: input.before,
          latestPosition: latest.latestPosition,
        }),
        order: "descending",
        limit: input.limit,
        by: "position",
        ...latest,
      });
    }
    const { latestSequence, latestChange } = yield* readLatestPositions(drizzle, access);
    if (latestSequence === 0) {
      return { messages: [], latestSequence, latestChange, hasMore: false };
    }
    return yield* readPage(drizzle, access, {
      filter: mainListPageFilter({ before: input.before, latestSequence }),
      order: "descending",
      limit: input.limit,
      latestSequence,
      latestChange,
    });
  }).pipe(Effect.withSpan("listMessagesBefore"));

/**
 * The rows of an `after` page: every row after `after`, replies included,
 * at or below the channel's latest sequence, but the hidden tombstones
 * ({@link isShownRow}). By position, the same by position, through
 * `messages_channel_id_position_key`, with the link's line
 * ({@link isShownInPositionsRow}).
 */
export const afterPageFilter = (
  input:
    | { readonly by?: "sequence"; readonly after: number; readonly latestSequence: number }
    | { readonly by: "position"; readonly after: number; readonly latestPosition: number },
) => {
  const byPosition = input.by === "position";
  const column = byPosition ? messages.position : messages.sequence;
  const shown = byPosition ? isShownInPositionsRow : isShownRow;
  const bound = input.by === "position" ? input.latestPosition : input.latestSequence;
  return and(gt(column, input.after), lte(column, bound), shown);
};

/**
 * The page of at most `limit` messages just after sequence `after`, in
 * ascending order: every message, replies included, each reply with its
 * parent's summary now. Only the hidden tombstones are left out
 * ({@link isShownRow}): their sequences are the page's only gaps. `hasMore` says
 * whether more messages exist after the page's last, so a caller catching
 * up asks again from there until it is false.
 *
 * By position (`by: "position"`), `after` is a position: the same page by
 * position, read as {@link listMessagesBefore} reads one.
 *
 * Who may, the limit and the latest sequence: as {@link listMessagesBefore}.
 */
export const listMessagesAfter = (
  access: ChannelAccess,
  input: { readonly after: number; readonly limit: number; readonly by?: PageBy },
): Effect.Effect<ChannelMessagePage, NoChannelAccess | DatabaseError, Database> =>
  Effect.gen(function* () {
    yield* checkPageRequest(input.limit, input.after);
    yield* checkCanRead(access);
    const drizzle = drizzleOf(yield* Database);
    if (input.by === "position") {
      const latest = yield* readLatestPositionsByPosition(drizzle, access);
      if (latest.latestPosition <= input.after) {
        return { messages: [], ...latest, hasMore: false };
      }
      return yield* readPage(drizzle, access, {
        filter: afterPageFilter({
          by: "position",
          after: input.after,
          latestPosition: latest.latestPosition,
        }),
        order: "ascending",
        limit: input.limit,
        by: "position",
        ...latest,
      });
    }
    const { latestSequence, latestChange } = yield* readLatestPositions(drizzle, access);
    if (latestSequence <= input.after) {
      return { messages: [], latestSequence, latestChange, hasMore: false };
    }
    return yield* readPage(drizzle, access, {
      filter: afterPageFilter({ after: input.after, latestSequence }),
      order: "ascending",
      limit: input.limit,
      latestSequence,
      latestChange,
    });
  }).pipe(Effect.withSpan("listMessagesAfter"));

/**
 * The rows of the changes after `changedAfter`, up to the channel's
 * `latestChange`: through `messages_channel_id_change_idx`, whose
 * condition {@link isChangedRow} repeats.
 */
export const changedAfterFilter = (input: {
  readonly changedAfter: number;
  readonly latestChange: number;
}) =>
  and(
    isChangedRow,
    gt(messages.change, input.changedAfter),
    lte(messages.change, input.latestChange),
  );

/** What {@link listMessagesChangedAfter} answers. */
export interface ChangedMessagesPage {
  /** The changed messages, in ascending order of their `change`. */
  readonly messages: ReadonlyArray<ChannelMessage>;
  /** The channel's latest change, read before the rows. */
  readonly latestChange: number;
  /** Whether more rows changed after the last one here, up to `latestChange`. */
  readonly hasMore: boolean;
}

/**
 * The messages of the channel changed after change number `changedAfter`
 * (edited or deleted since), in ascending order of their `change`, at most
 * `limit` of them: what an app asks to catch up with the changes to
 * messages it already holds. Replies included, and every tombstone, the
 * hidden ones too: it is how an app learns to drop one. A row changed
 * twice since is read once, as it is now, at its latest change.
 *
 * The channel's latest change is read first, then the rows up to it, so
 * when `hasMore` is false the app has every change up to `latestChange`
 * and asks from there next time. The rows are chosen from `messages`
 * alone through `messages_channel_id_change_idx`, bounded there, then
 * joined (`selectMessages`), as a page is.
 *
 * Who may: `canReadChannel`, else {@link NoChannelAccess}. `limit` must be
 * 1 to `messageChangesMaxLimit`, and `changedAfter` a whole number of 0 or
 * more; the server checks both first, so another value is a defect here.
 */
export const listMessagesChangedAfter = (
  access: ChannelAccess,
  input: { readonly changedAfter: number; readonly limit: number },
): Effect.Effect<ChangedMessagesPage, NoChannelAccess | DatabaseError, Database> =>
  Effect.gen(function* () {
    if (
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > messageChangesMaxLimit ||
      !Number.isSafeInteger(input.changedAfter) ||
      input.changedAfter < 0
    ) {
      return yield* Effect.die(
        new Error(
          `The changed messages take a whole-number limit of 1 to ${messageChangesMaxLimit} and a whole-number change of 0 or more.`,
        ),
      );
    }
    yield* checkCanRead(access);
    const drizzle = drizzleOf(yield* Database);
    const latestChange = yield* readLatestChange(drizzle, access);
    if (latestChange <= input.changedAfter) {
      return { messages: [], latestChange, hasMore: false };
    }
    const rows = yield* changedAfterQuery(drizzle, access, {
      changedAfter: input.changedAfter,
      latestChange,
      limit: input.limit,
    }).pipe(Effect.mapError(toDatabaseError));
    return {
      messages: yield* toChannelMessages(drizzle, access, rows.slice(0, input.limit)),
      latestChange,
      hasMore: rows.length > input.limit,
    };
  }).pipe(Effect.withSpan("listMessagesChangedAfter"));

/**
 * The query of {@link listMessagesChangedAfter}: one row past `limit`, to
 * tell whether there are more. Its own function so a test can `EXPLAIN` it.
 */
export const changedAfterQuery = (
  db: EffectPgDatabase | Transaction,
  access: ChannelAccess,
  input: { readonly changedAfter: number; readonly latestChange: number; readonly limit: number },
) =>
  selectMessages(db, access, changedAfterFilter(input), {
    order: "ascending",
    limit: input.limit + 1,
    by: "change",
  });

/**
 * A channel the member is in, or a conversation in their list, with its
 * latest sequence and how far they have read it.
 */
export interface ChannelSequenceOfMember {
  readonly channelId: string;
  /** 0 when the channel has no message yet. */
  readonly latestSequence: number;
  /** The member's read position (`readPositions.ts`). */
  readonly lastReadSequence: number;
  /** The messages unread for them, at most `unreadCountCap` (`unreadCountOf`). */
  readonly unreadCount: number;
  /** Their mentions past their read position, at most `unreadCountCap` (`mentionCountOf`). */
  readonly mentionCount: number;
  /** Their own notification setting for it (`notificationSettings.ts`). */
  readonly notifySetting: ChannelNotify;
  /** The channel's latest change to an existing message; 0 when none (`latestChangeOf`). */
  readonly latestChange: number;
  /** Asked by position only: the channel's largest position, 0 when none (`latestPositionOf`). */
  readonly latestPosition?: number;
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
 *
 * Each channel also carries its latest change (`latestChangeOf`, one row
 * from the end of `messages_channel_id_change_idx`), the member's read
 * position, its unread count and its mention count, worked out here in the same query
 * (`unreadCountOf`, served by `messages_unread_idx`, and
 * `mentionCountOf`, served by `message_mentions_count_idx`, both capped),
 * so no send ever writes read state.
 *
 * By position (`by: "position"`, the desktop app from 0.1.7), each channel
 * also carries its largest position (`latestPositionOf`, one row from the
 * end of `messages_channel_id_position_key`), checked to be one
 * JavaScript holds exactly; by sequence the query is exactly what it was.
 */
export const listChannelSequences = (
  member: WorkspaceMember,
  options: { readonly by?: PageBy } = {},
): Effect.Effect<ReadonlyArray<ChannelSequenceOfMember>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const byPosition = options.by === "position";
    const rows = yield* channelSequencesQuery(drizzle, member, { byPosition }).pipe(
      Effect.mapError(toDatabaseError),
    );
    const listed: Array<ChannelSequenceOfMember> = [];
    for (const { latestPosition, ...row } of rows) {
      listed.push(
        latestPosition === null
          ? row
          : { ...row, latestPosition: yield* checkedLatestPosition(latestPosition) },
      );
    }
    return listed;
  }).pipe(Effect.withSpan("listChannelSequences"));

/**
 * The query of {@link listChannelSequences}. Its own function so a test can
 * `EXPLAIN` exactly what it runs. `latestPosition` is read only by
 * position (as text, `latestPositionOf`), else a constant `null`.
 */
export const channelSequencesQuery = (
  db: EffectPgDatabase | Transaction,
  member: WorkspaceMember,
  options: { readonly byPosition?: boolean } = {},
) =>
  db
    .select({
      channelId: channelMembers.channelId,
      latestSequence: latestSequenceOf(channelMembers.workspaceId, channelMembers.channelId),
      lastReadSequence: channelMembers.lastReadSequence,
      unreadCount: unreadCountOf(channelMembers),
      mentionCount: mentionCountOf(channelMembers),
      notifySetting: channelMembers.notify,
      latestChange: latestChangeOf(channelMembers.workspaceId, channelMembers.channelId),
      latestPosition:
        options.byPosition === true
          ? latestPositionOf(channelMembers.workspaceId, channelMembers.channelId)
          : sql<string | null>`null::text`,
    })
    .from(channelMembers)
    .innerJoin(workspaceMembers, membershipWorkspaceMember)
    .innerJoin(channels, membershipChannel)
    .leftJoin(conversationPeople, membershipConversationPeople)
    .where(
      and(
        eq(channelMembers.workspaceId, member.workspaceId),
        eq(channelMembers.userId, member.userId),
        isListedMembershipFor(member.userId),
      ),
    )
    .orderBy(asc(channelMembers.channelId));
