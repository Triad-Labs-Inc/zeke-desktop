import { type MentionClaims, mentionClaimsOf, mentionsNothing } from "@zeke/shared/mentionClaims";
import { messageTextProblem } from "@zeke/shared/messageText";
import { canEditMessage } from "@zeke/shared/workspacePermissions";
import { and, eq, sql } from "drizzle-orm";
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
import { latestChangeOf } from "./latestSequence.ts";
import {
  checkMentionClaims,
  mentionRowsOfChange,
  type MentionRowsWritten,
  resolveMentions,
  slackPeopleRuleForZeke,
  type SlackPeopleRule,
  rewriteMentionRows,
  type TooManyMentions,
} from "./mentions.ts";
import {
  type ChannelMessage,
  type MessageRow,
  selectMessages,
  storedMentionsOf,
  toChannelMessage,
} from "./messageRows.ts";
import { checkConversationPerson, type ConversationPersonGone } from "./messages.ts";
import { type ChannelKind, isNotDeleted, messages, type StoredLinkPreview } from "./schema.ts";
import {
  editedLinkPreviews,
  linkPreviewUrlsIn,
  storedLinkPreviewsOfRow,
} from "./linkPreviewRows.ts";
import { followNamedInThread } from "./threads.ts";
import {
  type NotAWorkspaceMember,
  splitPeopleKey,
  uuidShape,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";
import {
  checkSlackChange,
  checkSlackLength,
  isSlackAuthor,
  queueSlackJob,
  type SlackAccountNeeded,
  type SlackBotPostOff,
  slackSyncOf,
  type SlackTextTooLong,
} from "./slack/slackOutbound.ts";

/**
 * Editing a message: its author replaces its text. Nothing keeps the
 * earlier text, and nothing else about the message changes: its sequence,
 * its place, its parent, its `clientMessageId` and its thread's summary
 * stay as they were. A reply is edited like any message.
 *
 * Every edit is a change to an existing message (see `change` on
 * `messages` in `schema.ts`): it takes the channel's next change number
 * under the channel row's lock, as a send takes the next sequence, and
 * stamps the row with it and with `edited_at`. Later kinds of change
 * (deleting, reactions) take their numbers the same way.
 *
 * Nothing here logs, or puts in an error, the text of a message.
 */

/**
 * The message to edit is not a message of this channel: an unknown id, an
 * id that is not a uuid, another channel's or another workspace's message.
 * One error for all of them, so nobody learns of a message they may not
 * see.
 */
export class EditedMessageNotFound extends Schema.TaggedError<
  EditedMessageNotFound,
  { readonly brand: unique symbol }
>()("EditedMessageNotFound", {}) {}

/**
 * The new text is empty, or only whitespace, and the message has no file:
 * a message may be files with no text, but never nothing at all.
 * Removing a message is a delete, not an edit.
 */
export class EditEmptiesMessage extends Schema.TaggedError<
  EditEmptiesMessage,
  { readonly brand: unique symbol }
>()("EditEmptiesMessage", {}) {}

/**
 * The person may not edit this message: someone else wrote it
 * (`not-author`, whatever the person's role), it is a conversation's
 * history line, which nobody writes (`not-text`), or it came from a
 * linked Slack channel and the person's own connected Slack account is
 * not its Slack author (`from-slack`, also once the channel is no longer
 * synced: Slack lets a token change only its own person's messages).
 */
export class MessageNotEditable extends Schema.TaggedError<
  MessageNotEditable,
  { readonly brand: unique symbol }
>()("MessageNotEditable", { reason: Schema.Literals(["not-author", "not-text", "from-slack"]) }) {}

/**
 * The id of the edit request that last changed the text of message
 * `messageId` (`edit_id`), or `null`. Read only for a same text, so a page
 * of messages never carries it.
 */
const editIdOf = (tx: Transaction, access: ChannelAccess, messageId: string) =>
  tx
    .select({ editId: messages.editId })
    .from(messages)
    .where(
      and(
        eq(messages.workspaceId, access.workspaceId),
        eq(messages.channelId, access.channelId),
        eq(messages.id, messageId),
      ),
    )
    .pipe(
      Effect.map((rows) => rows[0]?.editId ?? null),
      Effect.mapError(toDatabaseError),
    );

/** What {@link editMessage} answers. */
export interface EditedMessage {
  /** The message as it is now. */
  readonly message: ChannelMessage;
  /**
   * Whether anything was written: `false` for a text the same as the one
   * saved, which changes nothing and takes no change number (a retry of an
   * edit whose answer was lost, most often).
   */
  readonly changed: boolean;
  /**
   * Whether the room is to hear of the message's latest change: always
   * when something was written; for a text the same as the one saved,
   * only for that edit tried again, recognised by its `editId` (see
   * {@link editMessage}).
   */
  readonly tellsRoom: boolean;
  /**
   * Who the edit newly made the message count as a mention for (the rows
   * it added, see `rewriteMentionRows`): `null` when it added none. For the
   * edit tried again, who the message's latest change (its `change`) newly
   * made it count for, read back from its rows (`mentionRowsOfChange`), so
   * the room can be told that change again.
   */
  readonly mentionRows: MentionRowsWritten | null;
  /**
   * Whether the edit took away any mention row, so a mention count dropped.
   * Always `false` for a text the same as the one saved: a row taken away
   * leaves nothing to read back (the counts heal at the app's next check).
   */
  readonly mentionsRemoved: boolean;
  /**
   * In a channel synced with Slack, the job that edits it there as its
   * author (`slackOutbound.ts`); missing when nothing goes to Slack.
   */
  readonly slackJobId?: string;
}

/**
 * Replaces the text of message `messageId` in the channel `access` names
 * with `text`, in one transaction, and answers the message as saved.
 *
 * The transaction starts with `lockChannel`, as a send does: the editor's
 * member row, then the channel row. An editor no longer in the workspace
 * fails with {@link NotAWorkspaceMember}, one who can no longer see the
 * channel with {@link NoChannelAccess}. Then, in this order:
 *
 * 1. a message that is not a message of this channel, or that was deleted,
 *    fails with {@link EditedMessageNotFound};
 * 2. a history line fails with {@link MessageNotEditable} (`not-text`);
 * 3. someone else's message fails with {@link MessageNotEditable}
 *    (`not-author`), owners and admins included;
 * 3b. an empty text for a message with no file fails with
 *    {@link EditEmptiesMessage}: a message sent with files may lose its
 *    text, as it could be sent with none, and so may a copied one whose
 *    original had files (`files_not_copied`). An edit never changes files
 *    or that count;
 * 4. the author's own message that already holds exactly this text writes
 *    nothing and answers the message as it is (`changed: false`): a retry
 *    after a lost answer is answered, as a send's retry is, even when the
 *    author may no longer edit (they left the channel since). It comes
 *    after the checks above, so it tells nobody anything about a message
 *    they may not edit;
 * 5. `canEditMessage` decides, against the role and the channel just
 *    locked: the author's own message while they are no longer in the
 *    channel (someone who only views a public channel, or who left it)
 *    fails with {@link WorkspaceRoleNotAllowed}, as a send does;
 * 6. in a channel synced with Slack (`slackOutbound.ts`), the token that
 *    posted it (`checkSlackChange`: the bot's for a bot post, else the
 *    editor's own connected Slack account, {@link SlackAccountNeeded};
 *    a bot post while the bot is off, {@link SlackBotPostOff}) and
 *    at most `slackTextMaxLength` characters ({@link SlackTextTooLong});
 *    a message from Slack only when that account is its Slack author, and
 *    never once the channel is not synced ({@link MessageNotEditable},
 *    `from-slack`).
 *    The edit then inserts its job to Slack, for a message in Slack;
 * 7. in a one-to-one whose other person left the workspace, as for a new
 *    message, {@link ConversationPersonGone}.
 *
 * A same text tells the room again (`tellsRoom`) only when it is the edit
 * that last changed the text tried again: its `editId` is the one the row
 * keeps (`edit_id`, written with each change). Then the answer carries
 * who that change newly made the message count as a mention for
 * (`mentionRows`), so the route tells the room that change again: the
 * first notice of an edit whose answer was lost may have been lost too.
 * A same text with no id, or another id, tells nothing: each telling
 * makes every listening app ask for its counts again, and could notify
 * the person mentioned again after their app restarted, so a request
 * repeated at will must not cost that.
 *
 * Otherwise the row gets the new text, exactly as given
 * (the server checks it first, as for a send: `messageText.ts`), what it
 * now mentions, the request's `editId` (null without one), `edited_at`
 * now, and the channel's latest change plus 1
 * (`latestChangeOf`), read and written while this transaction holds the
 * channel's lock: every change takes that lock, so changes take turns and
 * no two get the same number; the unique partial index on
 * `(channel_id, change)` is the backstop. Two edits of one message take
 * turns too, and the later one's text is the one kept.
 *
 * Mentions (`mentions.ts`): the new text's tokens are read first, with no
 * statement (more than `maxMentionedPeople` people fails with
 * {@link TooManyMentions} before the transaction), resolved as at a send,
 * and saved in `mentions`, which says what it shows now. The
 * `message_mentions` rows change only where the edit changes who is
 * claimed (`rewriteMentionRows`). For a reply, the people it newly names
 * by name follow its thread (`followNamedInThread`), as the people a new
 * reply names do. `onlineUserIds` are who the room says is online, read
 * only for a text with `<!here>`.
 */
export const editMessage = (
  access: ChannelAccess,
  input: {
    readonly messageId: string;
    readonly text: string;
    /** The id the app gave this edit request, the same for its retries. */
    readonly editId?: string | undefined;
    /** Read only for a text with `<!here>`; none when left out. */
    readonly onlineUserIds?: ReadonlyArray<string>;
    /** `SLACK_BOT=on`: Zeke Sync posts and edits for people without an account. */
    readonly slackBot?: boolean;
  },
): Effect.Effect<
  EditedMessage,
  | TooManyMentions
  | NotAWorkspaceMember
  | NoChannelAccess
  | ChannelArchived
  | EditedMessageNotFound
  | MessageNotEditable
  | EditEmptiesMessage
  | WorkspaceRoleNotAllowed
  | ConversationPersonGone
  | SlackAccountNeeded
  | SlackBotPostOff
  | SlackTextTooLong
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const claims = mentionClaimsOf(input.text);
    yield* checkMentionClaims(claims);
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel } = yield* lockChannel(tx, access, []);
        if (!uuidShape.test(input.messageId)) {
          return yield* new EditedMessageNotFound();
        }
        const [row] = yield* selectMessages(
          tx,
          access,
          and(eq(messages.id, input.messageId), isNotDeleted),
        ).pipe(Effect.mapError(toDatabaseError));
        if (row === undefined) {
          return yield* new EditedMessageNotFound();
        }
        if (row.kind !== "text") {
          return yield* new MessageNotEditable({ reason: "not-text" });
        }
        const isAuthor = row.authorUserId === actor.userId;
        if (!isAuthor) {
          return yield* new MessageNotEditable({ reason: "not-author" });
        }
        const withFiles = row.fileCount > 0 || row.filesNotCopied > 0;
        if (messageTextProblem(input.text, { withFiles }) === "empty") {
          return yield* new EditEmptiesMessage();
        }
        if (row.text === input.text) {
          const retried =
            row.change !== null &&
            input.editId !== undefined &&
            (yield* editIdOf(tx, access, row.id)) === input.editId;
          const rows =
            !retried || row.change === null
              ? null
              : yield* mentionRowsOfChange(tx, access, {
                  messageId: row.id,
                  change: row.change,
                  stored: storedMentionsOf(row),
                });
          return {
            message: yield* toChannelMessage(tx, access, row),
            changed: false,
            tellsRoom: retried,
            mentionRows: rows === null || mentionsNothing(rows) ? null : rows,
            mentionsRemoved: false,
          };
        }
        if (channel.isArchived) {
          return yield* new ChannelArchived();
        }
        if (
          !canEditMessage({
            isAuthor,
            isInChannel: actor.isInChannel,
            isArchived: channel.isArchived,
          })
        ) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const sync = yield* slackSyncOf(tx, access, { botOn: input.slackBot === true });
        const change =
          sync === undefined
            ? undefined
            : yield* checkSlackChange(tx, access, sync, {
                messageId: row.id,
                fromSlack: row.slackAuthorId !== null,
              });
        if (change !== undefined && (!sync?.isDm || change.inSlack)) {
          yield* checkSlackLength(input.text, row.sentByAgent);
        }
        const editAs = change?.as ?? null;
        // A message from Slack changes only in Slack, as its own Slack
        // author: Zeke edits it there with their token, or not at all.
        if (
          row.slackAuthorId !== null &&
          (editAs === null ||
            !(yield* isSlackAuthor(tx, access, row.slackAuthorId, editAs.slackUserId)))
        ) {
          return yield* new MessageNotEditable({ reason: "from-slack" });
        }
        const conversationKey =
          channel.peopleKey === null ? null : splitPeopleKey(channel.peopleKey);
        if (conversationKey !== null && sync === undefined) {
          yield* checkConversationPerson(tx, access, conversationKey);
        }
        const edited = yield* rewriteMessage(tx, access, {
          row,
          kind: channel.kind,
          claims,
          text: input.text,
          editId: input.editId ?? null,
          authorUserId: actor.userId,
          onlineUserIds: input.onlineUserIds ?? [],
          slackPeople: slackPeopleRuleForZeke({
            sync,
            role: actor.role,
            conversationSlackPersonIds: conversationKey?.slackPersonIds,
            kept: storedMentionsOf(row),
          }),
          // A message from Slack keeps Slack's unfurls: Slack decides them.
          ...(row.slackAuthorId === null
            ? {
                linkPreviews: editedLinkPreviews(
                  storedLinkPreviewsOfRow(row.linkPreviews),
                  linkPreviewUrlsIn(channel, input.text),
                ),
              }
            : {}),
        });
        if (sync === undefined || editAs === null || change?.inSlack !== true) {
          return edited;
        }
        const slackJobId = yield* queueSlackJob(tx, access, sync, {
          messageId: row.id,
          as: editAs,
          kind: "edit",
        });
        return { ...edited, slackJobId };
      }),
    );
  }).pipe(Effect.withSpan("editMessage"));

/**
 * The writes of an edit that changes a message's text, inside its
 * transaction after its locks and checks: the new text and what it
 * mentions, the channel's next change, the `message_mentions` rows it
 * changes (`rewriteMentionRows`), and for a reply the people it newly
 * names following the thread (`followNamedInThread`); then the message
 * read back. {@link editMessage} and the Slack writer (`slackMessages.ts`)
 * both edit through it. `authorUserId` is the message's author, `null`
 * for someone only in Slack.
 */
export const rewriteMessage = (
  tx: Transaction,
  scope: ChannelScope,
  input: {
    readonly row: MessageRow;
    readonly kind: ChannelKind;
    readonly claims: MentionClaims;
    readonly text: string;
    readonly editId: string | null;
    readonly authorUserId: string | null;
    readonly onlineUserIds: ReadonlyArray<string>;
    /**
     * Who the text's tokens of someone only in Slack may name
     * (`SlackPeopleRule` in `mentions.ts`): `slackWriterPeople` for the Slack
     * writer, whose text came through Slack's converter, or a rule chosen by
     * `editMessage`.
     */
    readonly slackPeople: SlackPeopleRule;
    /**
     * The message's link previews after the edit (`linkPreviews.ts`):
     * `undefined` keeps them as they are.
     */
    readonly linkPreviews?: ReadonlyArray<StoredLinkPreview> | null;
  },
) =>
  Effect.gen(function* () {
    const { row } = input;
    const before = storedMentionsOf(row);
    const after = yield* resolveMentions(tx, scope, input.claims, input.kind, input.slackPeople);
    const updated = yield* tx
      .update(messages)
      .set({
        text: input.text,
        mentions: after,
        editId: input.editId,
        editedAt: sql`now()`,
        change: sql`${latestChangeOf(scope.workspaceId, scope.channelId)} + 1`,
        ...(input.linkPreviews === undefined ? {} : { linkPreviews: input.linkPreviews }),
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
    const change = updated.length === 1 ? updated[0]?.change : undefined;
    if (change === undefined || change === null) {
      // The row was read under the channel's lock, and nothing deletes a row.
      return yield* Effect.die(new Error("An edited message vanished inside its edit."));
    }
    const isPlainReply = row.parentMessageId !== null && !row.alsoInChannel;
    const rows = yield* rewriteMentionRows(tx, scope, {
      messageId: row.id,
      sequence: row.sequence,
      authorUserId: input.authorUserId,
      change,
      before,
      after,
      isPlainReply,
      onlineUserIds: input.onlineUserIds,
    });
    if (row.parentMessageId !== null && after !== null) {
      const namedBefore = new Set(before?.userIds ?? []);
      yield* followNamedInThread(tx, scope, {
        parentMessageId: row.parentMessageId,
        authorUserId: input.authorUserId,
        namedUserIds: after.userIds.filter((userId) => !namedBefore.has(userId)),
      });
    }
    const [saved] = yield* selectMessages(tx, scope, eq(messages.id, row.id)).pipe(
      Effect.mapError(toDatabaseError),
    );
    if (saved === undefined) {
      return yield* Effect.die(new Error("An edited message vanished inside its edit."));
    }
    return {
      message: yield* toChannelMessage(tx, scope, saved),
      changed: true,
      tellsRoom: true,
      mentionRows: mentionsNothing(rows.added) ? null : rows.added,
      mentionsRemoved: rows.removed,
    } satisfies EditedMessage;
  });
