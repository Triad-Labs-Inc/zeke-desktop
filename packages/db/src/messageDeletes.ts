import { maxRecentRepliers } from "@zeke/shared/threadSummaries";
import { canDeleteMessage } from "@zeke/shared/workspacePermissions";
import { and, eq, inArray, sql } from "drizzle-orm";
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
  type ChannelScope,
  lockChannel,
  type NoChannelAccess,
} from "./channels.ts";
import { latestChangeOf } from "./latestSequence.ts";
import { type FileObjects, startRemovingFilesOf } from "./messageFiles.ts";
import { type ChannelMessage, selectMessages, toChannelMessages } from "./messageRows.ts";
import {
  isNotDeleted,
  messageMentions,
  messageReactions,
  messages,
  slackReactions,
} from "./schema.ts";
import { replierKeyOf } from "./threads.ts";
import { type NotAWorkspaceMember, uuidShape } from "./workspaces.ts";
import {
  checkSlackChange,
  isSlackAuthor,
  queueSlackJob,
  type SlackAccountNeeded,
  type SlackBotPostOff,
  slackSyncOf,
} from "./slackOutbound.ts";

/**
 * Deleting a message. The row stays, as a tombstone: the channel's latest
 * sequence is its largest one and a send takes the next, so removing the
 * newest row would hand its sequence out again, and the change number the
 * delete takes (see `change` on `messages` in `schema.ts`) is how an app
 * catching up learns of it (`listMessagesChangedAfter`).
 *
 * What goes with a deleted message, in {@link deleteMessage}'s
 * transaction (add here any rows a later change ties to a message):
 *
 * - its text (`text` becomes empty), what it mentions (`mentions`) and
 *   when it was edited (`edited_at`), with the id of the edit request
 *   that set the text (`edit_id`), so nothing of the old text remains
 *   in the row; a reply's excerpt of it is read from the parent's text
 *   when read, never stored, so it goes too;
 * - its `message_mentions` rows, so the mention counts that counted it
 *   drop with no rule of their own;
 * - its reactions (`message_reactions` rows), so a tombstone shown for its
 *   thread carries none, and nobody can react to it again
 *   (`messageReactions.ts` refuses a deleted message);
 * - for a reply, its place in the parent's thread summary
 *   (`reply_count`, the last reply, the recent repliers);
 * - its files (`message_files`): marked `removing`, so no download serves
 *   them from now on, and answered (`removedFiles`) for the server to
 *   delete their bytes and then their rows after the commit
 *   (`messageFiles.ts`); the sweep finishes a removal that did not. Its
 *   `file_count` becomes 0, and so does a copied message's count of files
 *   not carried over (`files_not_copied`).
 * - its link previews (`link_previews`, `linkPreviews.ts`); the
 *   workspace's rows of the pages it linked stay, read by its other
 *   messages.
 *
 * What stays: its id, sequence, `client_message_id` (so a retry of its
 * send finds it and saves nothing again), its author (read by nobody:
 * every read answers no author for a deleted message, `messageRows.ts`;
 * kept for the thread's followers and that retry), its thread summary and
 * replies when it has any, and everyone's `thread_reads` rows.
 *
 * A tombstone with no reply, and every deleted reply, is hidden: in no
 * page, never unread, never a mention, never a thread to open or reply in
 * (`isShownRow` in `schema.ts`). A deleted message that still has
 * replies shows as "This message was deleted." until its last reply goes,
 * which hides it too.
 *
 * A copy of a conversation's history that Add people made earlier
 * (`historyCopy.ts`) is a message of its own, in its own conversation:
 * deleting the original leaves the copy, which is deleted there, by its
 * own delete.
 *
 * Nothing here logs, or puts in an error, the text of a message.
 */

/**
 * The message to delete is not a message of this channel: an unknown id,
 * an id that is not a uuid, another channel's or another workspace's
 * message, or one already deleted. One error for all of them, so nobody
 * learns of a message they may not see, and a retry after a lost answer
 * reads as gone.
 */
export class DeletedMessageNotFound extends Schema.TaggedError<
  DeletedMessageNotFound,
  { readonly brand: unique symbol }
>()("DeletedMessageNotFound", {}) {}

/**
 * The person may not delete this message: `canDeleteMessage` refuses
 * (`not-allowed`: someone else's message, for anyone but an owner or admin
 * in a channel), it is a conversation's history line, which nobody
 * deletes (`not-text`), it came from a linked Slack channel and the
 * person's own connected Slack account is not its Slack author
 * (`from-slack`, also once the channel is no longer synced), or it is
 * someone else's in a channel synced with Slack (`synced`: an owner or
 * admin deletes it in Slack, with Slack's own rights; Zeke never deletes
 * with another person's token).
 */
export class MessageNotDeletable extends Schema.TaggedError<
  MessageNotDeletable,
  { readonly brand: unique symbol }
>()("MessageNotDeletable", {
  reason: Schema.Literals(["not-allowed", "not-text", "from-slack", "synced"]),
}) {}

/** What {@link deleteMessage} answers. */
export interface DeletedMessage {
  /**
   * The rows the delete changed, in ascending order of `change`, as the
   * changed messages read them: the tombstone, then for a reply its parent
   * with its new summary.
   */
  readonly messages: ReadonlyArray<ChannelMessage>;
  /** The channel's latest change: the last the delete took. */
  readonly change: number;
  /**
   * Whether someone's unread or mention count may have dropped: the
   * message showed in the main list, or counted as a mention.
   */
  readonly countsChanged: boolean;
  /** Whether it counted as a mention for anyone (rows were deleted). */
  readonly mentionsRemoved: boolean;
  /** The deleted message's sequence. */
  readonly sequence: number;
  /** Its files, now `removing`: what the server deletes from the store. */
  readonly removedFiles: ReadonlyArray<FileObjects>;
  /**
   * In a channel synced with Slack, the job that deletes it there as its
   * author (`slackOutbound.ts`); missing when nothing goes to Slack.
   */
  readonly slackJobId?: string;
}

/**
 * Deletes message `messageId` in the channel `access` names, in one
 * transaction, and answers the rows it changed.
 *
 * The transaction starts with `lockChannel`, as a send and an edit do: the
 * deleter's member row, then the channel row. A deleter no longer in the
 * workspace fails with {@link NotAWorkspaceMember}, one who can no longer
 * see the channel with {@link NoChannelAccess}. Then, in this order:
 *
 * 1. a message that is not a message of this channel, or that is already
 *    deleted, fails with {@link DeletedMessageNotFound};
 * 2. a history line fails with {@link MessageNotDeletable} (`not-text`);
 * 3. `canDeleteMessage` decides, with the role the person has now and the
 *    channel's kind: its author always (even no longer in the channel, or
 *    in a one-to-one whose other person left: removing one's own words
 *    needs no right to post), and in a channel its owner and admins; else
 *    {@link MessageNotDeletable} (`not-allowed`);
 * 4. in a channel synced with Slack (`slackOutbound.ts`), only their own
 *    message (`synced` for an owner's or admin's delete of another's,
 *    checked first: no account would let them), the token that posted it
 *    (`checkSlackChange`: the bot's for a bot post, else the deleter's own
 *    connected Slack account, {@link SlackAccountNeeded}; a bot post
 *    while the bot is off, {@link SlackBotPostOff}), and for a
 *    message from Slack only when that account is its Slack
 *    author (`from-slack`, as once the channel is not synced). The delete
 *    then inserts its job to Slack, for a message in Slack.
 *
 * Then the row loses its text, mentions, `edited_at` and `edit_id` and gets
 * `deleted_at`, its `message_mentions` and `message_reactions` rows are
 * deleted (each one range of its primary key), and it takes the
 * channel's next change number, under the channel's lock as an edit does.
 * For a reply, its parent's summary is worked out again from the replies
 * left ({@link uncountReply}) and the parent takes the change number after
 * it, since apps hold the summary. So a reply's delete takes two numbers,
 * the parent's the later.
 */
export const deleteMessage = (
  access: ChannelAccess,
  input: {
    readonly messageId: string;
    /** `SLACK_BOT=on`: Zeke Sync posts and deletes for people without an account. */
    readonly slackBot?: boolean;
  },
): Effect.Effect<
  DeletedMessage,
  | NotAWorkspaceMember
  | NoChannelAccess
  | DeletedMessageNotFound
  | MessageNotDeletable
  | SlackAccountNeeded
  | SlackBotPostOff
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel } = yield* lockChannel(tx, access, []);
        if (!uuidShape.test(input.messageId)) {
          return yield* new DeletedMessageNotFound();
        }
        const [row] = yield* tx
          .select({
            id: messages.id,
            sequence: messages.sequence,
            kind: messages.kind,
            authorUserId: messages.authorUserId,
            parentMessageId: messages.parentMessageId,
            alsoInChannel: messages.alsoInChannel,
            fileCount: messages.fileCount,
            slackAuthorId: messages.slackAuthorId,
          })
          .from(messages)
          .where(
            and(
              eq(messages.workspaceId, access.workspaceId),
              eq(messages.channelId, access.channelId),
              eq(messages.id, input.messageId),
              isNotDeleted,
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (row === undefined) {
          return yield* new DeletedMessageNotFound();
        }
        if (row.kind !== "text") {
          return yield* new MessageNotDeletable({ reason: "not-text" });
        }
        const isAuthor = row.authorUserId === actor.userId;
        if (!canDeleteMessage({ isAuthor, role: actor.role, kind: channel.kind })) {
          return yield* new MessageNotDeletable({ reason: "not-allowed" });
        }
        const sync =
          channel.kind === "channel"
            ? yield* slackSyncOf(tx, access, { botOn: input.slackBot === true })
            : undefined;
        if (sync !== undefined && !isAuthor) {
          return yield* new MessageNotDeletable({ reason: "synced" });
        }
        const change =
          sync === undefined
            ? undefined
            : yield* checkSlackChange(tx, access, sync, {
                messageId: row.id,
                fromSlack: row.slackAuthorId !== null,
              });
        const deleteAs = change?.as ?? null;
        if (
          row.slackAuthorId !== null &&
          (deleteAs === null ||
            !(yield* isSlackAuthor(tx, access, row.slackAuthorId, deleteAs.slackUserId)))
        ) {
          return yield* new MessageNotDeletable({ reason: "from-slack" });
        }
        const deletesInSlack = sync !== undefined && deleteAs !== null && change?.inSlack === true;
        // Only a message sent with files has any to remove: no statement for the rest.
        const removedFiles =
          row.fileCount > 0 ? yield* startRemovingFilesOf(tx, access, row.id) : [];
        const deleted = yield* tombstoneMessage(tx, access, row);
        if (!deletesInSlack) {
          return { ...deleted, removedFiles };
        }
        const slackJobId = yield* queueSlackJob(tx, access, sync, {
          messageId: row.id,
          as: deleteAs,
          kind: "delete",
        });
        return { ...deleted, removedFiles, slackJobId };
      }),
    );
  }).pipe(Effect.withSpan("deleteMessage"));

/**
 * Takes a reply just deleted out of its parent's thread summary, in one
 * statement, and answers the parent's new change number (the channel's
 * latest change plus 1). Call it only in the delete's transaction, after
 * it locked the channel and marked the reply deleted: every send and
 * delete takes that lock, so the summary stays exact, as `countReply`
 * keeps it.
 *
 * - `reply_count` drops by one: it counts the replies not deleted.
 * - The last reply becomes the newest reply left, read from the end of
 *   `messages_thread_idx`, walking past deleted replies; none when it was
 *   the last.
 * - The recent repliers are worked out again only when the reply's author
 *   is among them: anyone else's reply was older than the newest of each
 *   person named, so the list cannot change. Then they are the first
 *   {@link maxRecentRepliers} different authors of the replies left,
 *   newest first (the rule `countReply` keeps and the backfill migration
 *   used, which leaves out replies whose account was deleted), found by a
 *   walk down the same index that jumps past each person found, at most
 *   one step per replier. Each step passes over the replies of the people
 *   already found, so a long thread between two people walks all of it,
 *   once, and only on such a delete.
 */
const uncountReply = (
  tx: Transaction,
  access: ChannelScope,
  input: { readonly parentMessageId: string; readonly replyId: string },
) =>
  tx
    .execute<{ readonly change: string | number }>(
      sql`with last_reply as (
        select reply.created_at, reply.sequence from ${messages} as reply
        where reply.parent_message_id = ${input.parentMessageId}::uuid
          and reply.channel_id = ${access.channelId}::uuid
          and reply.deleted_at is null
        order by reply.sequence desc
        limit 1
      )
      update ${messages} as parent
      set reply_count = parent.reply_count - 1,
        last_reply_at = (select created_at from last_reply),
        last_reply_sequence = (select sequence from last_reply),
        recent_replier_ids = case
          when parent.reply_count = 1 then '{}'::text[]
          when (select ${replierKeyOf(sql`deleted_reply`)} from ${messages} as deleted_reply
            where deleted_reply.id = ${input.replyId}::uuid) = any(parent.recent_replier_ids)
            then ${recentRepliersLeft(input.parentMessageId, access.channelId)}
          else parent.recent_replier_ids
        end,
        change = ${latestChangeOf(access.workspaceId, access.channelId)} + 1
      where parent.workspace_id = ${access.workspaceId}::uuid
        and parent.channel_id = ${access.channelId}::uuid
        and parent.id = ${input.parentMessageId}::uuid
      returning parent.change`,
      "objects",
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.flatMap(([parent]) =>
        // The composite foreign key keeps a reply's parent in its channel.
        parent === undefined
          ? Effect.die(new Error("A deleted reply's parent was not found."))
          : Effect.succeed(Number(parent.change)),
      ),
    );

/**
 * The recent repliers of a thread from the replies it has left: a
 * recursive walk down `messages_thread_idx`, each step the newest reply
 * below the last one found whose author is not found yet.
 */
const recentRepliersLeft = (parentMessageId: string, channelId: string) => sql`(
  with recursive walk (found, ids, below) as (
    select 0, '{}'::text[], 9223372036854775807::bigint
    union all
    select walk.found + 1, walk.ids || next.replier, next.sequence
    from walk
    cross join lateral (
      select ${replierKeyOf(sql`reply`)} as replier, reply.sequence from ${messages} as reply
      where reply.parent_message_id = ${parentMessageId}::uuid
        and reply.channel_id = ${channelId}::uuid
        and reply.deleted_at is null
        and ${replierKeyOf(sql`reply`)} is not null
        and ${replierKeyOf(sql`reply`)} <> all(walk.ids)
        and reply.sequence < walk.below
      order by reply.sequence desc
      limit 1
    ) as next
    where walk.found < ${sql.raw(String(maxRecentRepliers))}
  )
  select ids from walk order by found desc limit 1
)`;

/** The row a delete reads under the lock, for {@link tombstoneMessage}. */
export interface MessageToDelete {
  readonly id: string;
  readonly sequence: number;
  readonly authorUserId: string | null;
  readonly parentMessageId: string | null;
  readonly alsoInChannel: boolean;
}

/**
 * The writes of a delete, inside its transaction after its locks and
 * checks (and, for {@link deleteMessage}, after its files are marked
 * `removing`): the message's mention rows go, its reactions go (members'
 * and Slack people's, in one statement), the row becomes a tombstone with
 * the channel's next change, and a reply is taken out of its parent's
 * summary ({@link uncountReply}). Answers what {@link DeletedMessage} says,
 * without files. {@link deleteMessage} and the Slack writer
 * (`slackMessages.ts`) both delete through it.
 */
export const tombstoneMessage = (tx: Transaction, scope: ChannelScope, row: MessageToDelete) =>
  Effect.gen(function* () {
    const mentionRows = yield* tx
      .delete(messageMentions)
      .where(
        and(
          eq(messageMentions.messageId, row.id),
          eq(messageMentions.channelId, scope.channelId),
          eq(messageMentions.workspaceId, scope.workspaceId),
        ),
      )
      .returning({ userId: messageMentions.userId })
      .pipe(Effect.mapError(toDatabaseError));
    yield* tx
      .execute(
        sql`with slack_people_reactions as (
          delete from ${slackReactions} where message_id = ${row.id}::uuid
        )
        delete from ${messageReactions} where message_id = ${row.id}::uuid`,
      )
      .pipe(Effect.mapError(toDatabaseError));
    const deleted = yield* tx
      .update(messages)
      .set({
        text: "",
        mentions: null,
        editedAt: null,
        editId: null,
        // Its files are `removing` now: a count left above 0 on a deleted
        // row is what the sweep looks for (`file_count` in `schema.ts`).
        fileCount: 0,
        filesNotCopied: 0,
        linkPreviews: null,
        deletedAt: sql`now()`,
        change: sql`${latestChangeOf(scope.workspaceId, scope.channelId)} + 1`,
      })
      .where(
        and(
          eq(messages.workspaceId, scope.workspaceId),
          eq(messages.channelId, scope.channelId),
          eq(messages.id, row.id),
        ),
      )
      .returning({ change: messages.change })
      .pipe(Effect.mapError(toDatabaseError));
    let change = deleted[0]?.change ?? null;
    if (deleted.length !== 1 || change === null) {
      // The row was read under the channel's lock, and nothing removes a row.
      return yield* Effect.die(new Error("A deleted message vanished inside its delete."));
    }
    if (row.parentMessageId !== null) {
      change = yield* uncountReply(tx, scope, {
        parentMessageId: row.parentMessageId,
        replyId: row.id,
      });
    }
    const changedIds = row.parentMessageId === null ? [row.id] : [row.id, row.parentMessageId];
    const changed = yield* selectMessages(tx, scope, inArray(messages.id, changedIds), {
      order: "ascending",
      limit: changedIds.length,
      by: "change",
    }).pipe(Effect.mapError(toDatabaseError));
    const mentionsRemoved = mentionRows.length > 0;
    return {
      messages: yield* toChannelMessages(tx, scope, changed),
      change,
      countsChanged: row.parentMessageId === null || row.alsoInChannel || mentionsRemoved,
      mentionsRemoved,
      sequence: row.sequence,
    };
  });
