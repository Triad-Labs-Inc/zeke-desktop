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
  type SlackPost,
  slackPostOf,
  type SlackSync,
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
 * deletes (`not-text`), or it came from a linked Slack channel and the
 * person's own connected Slack account is not its Slack author
 * (`from-slack`, also once the channel is no longer synced).
 *
 * An owner's or admin's delete of someone else's message in a channel
 * synced with Slack ({@link ModeratorSlackDelete}) has its own reasons:
 * nobody can delete it in Slack for them (`synced`: Zeke never removes a
 * message from Zeke alone while it is in Slack), it may be in Slack but
 * Zeke does not know where yet (`slack-pending`: its post is not answered,
 * or a post whose call may have gone failed), or its post of files was
 * never found in Slack (`slack-lost`).
 */
export class MessageNotDeletable extends Schema.TaggedError<
  MessageNotDeletable,
  { readonly brand: unique symbol }
>()("MessageNotDeletable", {
  reason: Schema.Literals([
    "not-allowed",
    "not-text",
    "from-slack",
    "synced",
    "slack-pending",
    "slack-lost",
  ]),
}) {}

/** What {@link deleteMessage} answers: deleted, or {@link DeleteInSlackFirst}. */
export type MessageDeleteOutcome = DeletedMessage | DeleteInSlackFirst;

/**
 * An owner's or admin's delete of someone else's message in a channel
 * synced with Slack that must be done in Slack first: nothing was written.
 * The server deletes it there as `plan` says, then asks
 * {@link deleteMessage} again with `deletedInSlack: plan`.
 */
export interface DeleteInSlackFirst {
  readonly kind: "inSlackFirst";
  readonly plan: ModeratorSlackDelete;
}

/** A message {@link deleteMessage} deleted. */
export interface DeletedMessage {
  readonly kind: "deleted";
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
  /**
   * A delete already deleted in Slack (`deletedInSlack`) found the message
   * deleted already: Slack's own `message_deleted` came first. `messages`
   * are the rows as they stand, nothing was written, and nobody needs
   * telling again.
   */
  readonly alreadyDeleted?: true;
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
 * 4. in a channel synced with Slack (`slackOutbound.ts`), an owner's or
 *    admin's delete of another's message answers {@link DeleteInSlackFirst}
 *    while it is in Slack ({@link moderatorStepOf}: never deleted in Zeke
 *    alone), and asked again with `deletedInSlack` is done in Zeke with no
 *    job. Their own message goes with the token that posted it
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
 * left ({@link uncountReplies}) and the parent takes the change number after
 * it, since apps hold the summary. So a reply's delete takes two numbers,
 * the parent's the later.
 */
export const deleteMessage = (
  access: ChannelAccess,
  input: {
    readonly messageId: string;
    /** `SLACK_BOT=on`: Zeke Sync posts and deletes for people without an account. */
    readonly slackBot?: boolean;
    /**
     * The server deleted it in Slack already, in this request, as the plan
     * of an earlier {@link DeleteInSlackFirst} said. Server-only: it is
     * deleted in Zeke with no job while Slack still holds it at that place
     * or it is not in Slack, and one found deleted already is answered as
     * done ({@link DeletedMessage.alreadyDeleted}). Anything else answers
     * {@link DeleteInSlackFirst} or refuses again, never deleting in Zeke
     * alone.
     */
    readonly deletedInSlack?: ModeratorSlackDelete;
  },
): Effect.Effect<
  MessageDeleteOutcome,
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
          if (input.deletedInSlack !== undefined) {
            const already = yield* alreadyDeletedOf(tx, access, input.messageId);
            if (already !== undefined) {
              return already;
            }
          }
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
        if (!isAuthor && sync !== undefined) {
          const post = yield* slackPostOf(tx, access, row.id);
          const done = input.deletedInSlack;
          // Deleted in Slack in this request, where Slack still holds it.
          const deletedThere =
            done !== undefined && post.place !== undefined && samePlace(done, post.place);
          if (!deletedThere) {
            const step = moderatorStepOf(post, sync);
            if (step.kind === "refused") {
              return yield* new MessageNotDeletable({ reason: step.reason });
            }
            if (step.kind !== "zeke-only") {
              return { kind: "inSlackFirst", plan: step } as const;
            }
          }
        }
        // A moderator's delete not in Slack, or deleted there already in
        // this request (the channel may have stopped being synced since):
        // Zeke follows, with no job.
        if (!isAuthor && (sync !== undefined || input.deletedInSlack !== undefined)) {
          const removedFiles =
            row.fileCount > 0 ? yield* startRemovingFilesOf(tx, access, row.id) : [];
          const deleted = yield* tombstoneMessage(tx, access, row);
          return { kind: "deleted", ...deleted, removedFiles } as const;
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
          return { kind: "deleted", ...deleted, removedFiles } as const;
        }
        const slackJobId = yield* queueSlackJob(tx, access, sync, {
          messageId: row.id,
          as: deleteAs,
          kind: "delete",
        });
        return { kind: "deleted", ...deleted, removedFiles, slackJobId } as const;
      }),
    );
  }).pipe(Effect.withSpan("deleteMessage"));

/**
 * Where an owner's or admin's delete of someone else's message in a
 * channel synced with Slack goes in Slack (issue #121), and who makes it:
 * the Zeke Sync bot for its own post (`bot`), else the moderator's own
 * connected account (`person`), whose token the server reads itself
 * (`Slack.withAccountToken`); Slack decides whether that account may.
 */
export type ModeratorSlackDelete = {
  readonly kind: "bot" | "person";
  readonly slackChannelId: string;
  readonly slackTs: string;
};

/**
 * How an owner's or admin's delete of someone else's message in a channel
 * synced with Slack goes, from where it stands in Slack ({@link SlackPost},
 * read under the channel's lock) and the channel's sync. Zeke never
 * removes a message from Zeke alone while it may be in Slack, and a
 * refusal from Slack must come before Zeke deletes anything, so the server
 * deletes it in Slack first, in the request, then in Zeke with no job:
 *
 * - mapped: the bot deletes its own post while it is on and ready, else
 *   the moderator's own account ({@link ModeratorSlackDelete}); with
 *   neither, `synced` (Zeke points to Slack);
 * - not mapped but posted: `slack-pending` while Zeke waits for Slack's
 *   answer, `slack-lost` for a post of files Slack never named;
 * - not posted: `slack-pending` when a post whose call may have gone
 *   failed, else `zeke-only` (it never reached Slack).
 */
const moderatorStepOf = (
  post: SlackPost,
  sync: SlackSync,
):
  | ModeratorSlackDelete
  | { readonly kind: "zeke-only" }
  | { readonly kind: "refused"; readonly reason: "synced" | "slack-pending" | "slack-lost" } => {
  if (post.place !== undefined) {
    if (post.poster === "bot" && sync.bot !== null && sync.bot.ready) {
      return { kind: "bot", ...post.place };
    }
    return sync.slackUserId === null
      ? { kind: "refused", reason: "synced" }
      : { kind: "person", ...post.place };
  }
  if (post.poster !== undefined) {
    return { kind: "refused", reason: post.shareLost ? "slack-lost" : "slack-pending" };
  }
  return post.mayHaveGone ? { kind: "refused", reason: "slack-pending" } : { kind: "zeke-only" };
};

/** Whether a plan done in Slack names the message where the map holds it now. */
const samePlace = (
  done: ModeratorSlackDelete,
  place: { readonly slackChannelId: string; readonly slackTs: string },
) => done.slackChannelId === place.slackChannelId && done.slackTs === place.slackTs;

/**
 * A delete already done in Slack (`deletedInSlack`) whose message Slack's
 * own `message_deleted` deleted first: the rows as they stand (the
 * tombstone, and for a reply its parent), so the app drops it as for a
 * delete of its own. `undefined` when no deleted message of this channel
 * has that id.
 */
const alreadyDeletedOf = (tx: Transaction, access: ChannelScope, messageId: string) =>
  Effect.gen(function* () {
    const [row] = yield* tx
      .select({
        id: messages.id,
        sequence: messages.sequence,
        parentMessageId: messages.parentMessageId,
      })
      .from(messages)
      .where(
        and(
          eq(messages.workspaceId, access.workspaceId),
          eq(messages.channelId, access.channelId),
          eq(messages.id, messageId),
          sql`${messages.deletedAt} is not null`,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return undefined;
    }
    const ids = row.parentMessageId === null ? [row.id] : [row.id, row.parentMessageId];
    const rows = yield* selectMessages(tx, access, inArray(messages.id, ids), {
      order: "ascending",
      limit: ids.length,
      by: "change",
    }).pipe(Effect.mapError(toDatabaseError));
    const shown = yield* toChannelMessages(tx, access, rows);
    const answer: DeletedMessage = {
      kind: "deleted",
      messages: shown,
      change: Math.max(0, ...shown.map((message) => message.change ?? 0)),
      countsChanged: false,
      mentionsRemoved: false,
      sequence: row.sequence,
      removedFiles: [],
      alreadyDeleted: true,
    };
    return answer;
  });

/**
 * Takes replies just deleted out of their parent's thread summary, in one
 * statement, and answers the parent's new change number (the channel's
 * latest change plus 1). Call it only in a delete's transaction, after it
 * locked the channel and marked the replies deleted: every send and
 * delete takes that lock, so the summary stays exact, as `countReply`
 * keeps it. A delete takes out one reply; the retention sweep
 * (`messageRetention.ts`) every reply of the parent in its batch.
 *
 * - `reply_count` drops by how many: it counts the replies not deleted.
 * - The last reply becomes the newest reply left, read from the end of
 *   `messages_thread_idx`, walking past deleted replies; none when the
 *   last went.
 * - The recent repliers are worked out again only when the author of a
 *   reply that went is among them: anyone else's reply was older than the
 *   newest of each person named, so the list cannot change. Then they are
 *   the first {@link maxRecentRepliers} different authors of the replies
 *   left, newest first (the rule `countReply` keeps and the backfill
 *   migration used, which leaves out replies whose account was deleted),
 *   found by a walk down the same index that jumps past each person found,
 *   at most one step per replier. Each step passes over the replies of the
 *   people already found, so a long thread between two people walks all of
 *   it, once, and only on such a delete.
 */
const uncountReplies = (
  tx: Transaction,
  access: ChannelScope,
  input: { readonly parentMessageId: string; readonly replyIds: ReadonlyArray<string> },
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
      set reply_count = parent.reply_count - ${input.replyIds.length},
        last_reply_at = (select created_at from last_reply),
        last_reply_sequence = (select sequence from last_reply),
        recent_replier_ids = case
          when parent.reply_count = ${input.replyIds.length} then '{}'::text[]
          when exists (select 1 from ${messages} as deleted_reply
            where deleted_reply.id = any(${uuidArray(input.replyIds)})
              and ${replierKeyOf(sql`deleted_reply`)} = any(parent.recent_replier_ids))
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

/** `ids` as an SQL `uuid[]`: ids read from our own rows. */
const uuidArray = (ids: ReadonlyArray<string>) =>
  ids.length === 0
    ? sql`'{}'::uuid[]`
    : sql`array[${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )}]::uuid[]`;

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

/** What {@link tombstoneRows} did. */
export interface TombstonedRows {
  /** The channel's latest change: the last the writes took. */
  readonly change: number;
  /** Whether someone's unread or mention count may have dropped (see {@link DeletedMessage}). */
  readonly countsChanged: boolean;
  /** Whether any of them counted as a mention for anyone (rows were deleted). */
  readonly mentionsRemoved: boolean;
  /**
   * The largest sequence among the rows that may have been in a count (a
   * main-list row, or one that counted as a mention), `null` for none: an
   * app whose read position is at or past it had none of them unread.
   */
  readonly countedSequence: number | null;
}

/**
 * The writes of a delete, for `rows` of one channel, inside its
 * transaction after its locks and checks (and after their files are
 * marked `removing`): their mention rows go, their reactions go (members'
 * and Slack people's, in one statement), each row becomes a tombstone with
 * the channel's next change (in order of sequence, one number each, in
 * one statement), and each parent of a reply among them is taken out of
 * its summary once for all of its replies there ({@link uncountReplies}),
 * taking the change after. A constant number of statements however many
 * rows, plus one per parent: {@link tombstoneMessage} deletes one row
 * through it, the retention sweep (`messageRetention.ts`) a batch.
 */
export const tombstoneRows = (
  tx: Transaction,
  scope: ChannelScope,
  rows: ReadonlyArray<MessageToDelete>,
): Effect.Effect<TombstonedRows, DatabaseError> =>
  Effect.gen(function* () {
    const ids = rows.map((row) => row.id);
    const mentionRows = yield* tx
      .delete(messageMentions)
      .where(
        and(
          inArray(messageMentions.messageId, ids),
          eq(messageMentions.channelId, scope.channelId),
          eq(messageMentions.workspaceId, scope.workspaceId),
        ),
      )
      .returning({ messageId: messageMentions.messageId })
      .pipe(Effect.mapError(toDatabaseError));
    yield* tx
      .execute(
        sql`with slack_people_reactions as (
          delete from ${slackReactions} where message_id = any(${uuidArray(ids)})
        )
        delete from ${messageReactions} where message_id = any(${uuidArray(ids)})`,
      )
      .pipe(Effect.mapError(toDatabaseError));
    // Their files are `removing` now: a count left above 0 on a deleted
    // row is what the sweep looks for (`file_count` in `schema.ts`).
    const deleted = yield* tx
      .execute<{ readonly change: string | number }>(
        sql`with base as (
            select ${latestChangeOf(scope.workspaceId, scope.channelId)} as change
          ),
          numbered as (
            select id, row_number() over (order by sequence) as step from ${messages}
            where workspace_id = ${scope.workspaceId}::uuid
              and channel_id = ${scope.channelId}::uuid
              and id = any(${uuidArray(ids)})
          )
          update ${messages} as message
          set text = '', mentions = null, edited_at = null, edit_id = null,
            file_count = 0, files_not_copied = 0, link_previews = null,
            deleted_at = now(), change = base.change + numbered.step
          from base, numbered
          where message.workspace_id = ${scope.workspaceId}::uuid
            and message.channel_id = ${scope.channelId}::uuid
            and message.id = numbered.id
          returning message.change`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (deleted.length !== rows.length) {
      // The rows were read under the channel's lock, and nothing removes a row.
      return yield* Effect.die(new Error("A deleted message vanished inside its delete."));
    }
    let change = Math.max(...deleted.map((row) => Number(row.change)));
    const repliesByParent = new Map<string, Array<string>>();
    for (const row of rows) {
      if (row.parentMessageId !== null) {
        const replies = repliesByParent.get(row.parentMessageId) ?? [];
        replies.push(row.id);
        repliesByParent.set(row.parentMessageId, replies);
      }
    }
    for (const [parentMessageId, replyIds] of [...repliesByParent].toSorted(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      change = yield* uncountReplies(tx, scope, { parentMessageId, replyIds });
    }
    const mentioned = new Set(mentionRows.map((row) => row.messageId));
    const counted = rows.filter(
      (row) => row.parentMessageId === null || row.alsoInChannel || mentioned.has(row.id),
    );
    return {
      change,
      countsChanged: counted.length > 0,
      mentionsRemoved: mentioned.size > 0,
      countedSequence:
        counted.length === 0 ? null : Math.max(...counted.map((row) => row.sequence)),
    };
  });

/**
 * The writes of a delete of one message, inside its transaction after its
 * locks and checks (and, for {@link deleteMessage}, after its files are
 * marked `removing`): {@link tombstoneRows} for its row, then the rows it
 * changed read back. Answers what {@link DeletedMessage} says, without
 * files. {@link deleteMessage} and the Slack writer (`slackMessages.ts`)
 * both delete through it.
 */
export const tombstoneMessage = (tx: Transaction, scope: ChannelScope, row: MessageToDelete) =>
  Effect.gen(function* () {
    const done = yield* tombstoneRows(tx, scope, [row]);
    const changedIds = row.parentMessageId === null ? [row.id] : [row.id, row.parentMessageId];
    const changed = yield* selectMessages(tx, scope, inArray(messages.id, changedIds), {
      order: "ascending",
      limit: changedIds.length,
      by: "change",
    }).pipe(Effect.mapError(toDatabaseError));
    return {
      messages: yield* toChannelMessages(tx, scope, changed),
      change: done.change,
      countsChanged: done.countsChanged,
      mentionsRemoved: done.mentionsRemoved,
      sequence: row.sequence,
    };
  });
