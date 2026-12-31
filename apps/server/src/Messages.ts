import {
  type AgentChannel,
  type AgentMayNot,
  type AgentWorkspace,
  type AgentWorkspaceNotAllowed,
  type ChangedMessagesPage,
  type ChannelAccess,
  type ChannelMessage,
  type ChannelMessagePage,
  type ChannelSequenceOfMember,
  type ConnectedAgentsTurnedOff,
  Database,
  deleteMessage,
  type EditedMessage,
  type FollowedThreadPage,
  type FollowedThreadsQuery,
  type PageBy,
  editMessage,
  findSentMessage,
  listFollowedThreads,
  listChannelSequences,
  listMessagesAfter,
  listMessagesBefore,
  listMessagesChangedAfter,
  listThreadReplies,
  type ChannelUnreadPosition,
  markChannelRead,
  markChannelUnread,
  markThreadRead,
  type MessageDeleteOutcome,
  type ModeratorSlackDelete,
  type NoAgentConnection,
  type LinkPreviewsSet,
  type ReactionSet,
  type ReplyTo,
  setLinkPreviewRemoved,
  retrySlackJobs,
  setReaction,
  setThreadFollow,
  type SlackJobsRetried,
  type ThreadSeen,
  sendMessage,
  sendMessageAsAgent,
  type SentMessage,
  type ThreadPageOfChannel,
  type WorkspaceMember,
} from "@zeke/db";
import {
  ChannelArchived,
  type ChannelNotFound,
  ConversationPersonGone,
  deleteRefusals,
  editRefusals,
  emptyTextMessage,
  type FileNotFound,
  FileNotReady,
  InvalidWorkspaceRequest,
  archivedChannelRefusal,
  linkPreviewRefusals,
  MessageNotFound,
  reactionRefusals,
  ReplyNotAllowed,
  SlackAccountNeeded,
  slackAccountNeededRefusal,
  slackBotPostOffRefusal,
  slackPostedAsYouRefusal,
  SlackTextTooLong,
  slackMessageRefusal,
  slackModeratorDeleteRefusals,
  slackTextTooLongMessage,
  TooManyReactions,
  tooManyMentionsMessage,
  WorkspaceActionNotAllowed,
  type WorkspacesUnavailable,
  CustomEmojiNotFound,
  customEmojiSentences,
} from "@zeke/shared/Server";
import { maxReactionsPerMessage } from "@zeke/shared/reactionEmoji";
import { Context, Effect } from "effect";
import { channelFailures, channelNotFound, type ChannelWriteFailure } from "./Channels.ts";
import { fileNotFound } from "./MessageFiles.ts";
import { databaseFailures, queryTimeout, runOn, workspacesUnavailable } from "./Workspaces.ts";

/**
 * The answer to someone who sees a public channel but is not in it, when
 * they post: the one refusal a send has besides the channel check's.
 */
const joinChannelFirst = new WorkspaceActionNotAllowed({
  message: "Join this channel before you post in it.",
});

/**
 * The answer to a send, edit, reaction, link preview change, or Slack retry
 * in an archived channel, which is read-only (`ChannelArchived`, read under
 * the channel's lock). Uses its own tag so desktop classifiers distinguish it
 * from `WorkspaceActionNotAllowed` ("Join this channel").
 */
const channelArchived = new ChannelArchived({ message: archivedChannelRefusal });

/**
 * The answer to a message in a one-to-one whose other person is no longer
 * in the workspace. It says only what the conversation itself shows: that
 * person is listed as no longer in the workspace.
 */
const personGone = new ConversationPersonGone({
  message: "This person is no longer in the workspace.",
});

/**
 * The one answer for a thread's parent that is not a message of this
 * channel, when replying, reading the thread, or editing or deleting a
 * message: an unknown id, an id that is not a uuid, another channel's or
 * another workspace's message, a deleted message (one whose thread is gone,
 * when replying or reading), and, when reading, a reply or a history line. Every such answer is this
 * value, so the bodies are identical byte for byte, and nobody learns of a
 * message in a channel they may not see.
 */
const messageNotFound = new MessageNotFound({
  message: "This message is not in this channel, or it has no thread.",
});

/**
 * The answer to marking read a channel the person is not in (they only see
 * it because it is public, or they left it): only someone in a channel has
 * a read position there.
 */
const joinChannelToMarkRead = new WorkspaceActionNotAllowed({
  message: "Join this channel before you mark it read.",
});

/** The answer to marking unread a channel the person is not in, as for marking it read. */
const joinChannelToMarkUnread = new WorkspaceActionNotAllowed({
  message: "Join this channel before you mark it unread.",
});

/**
 * The answer to marking unread from a message that is not one of this
 * channel's messages that can be unread (`UnreadMessageNotFound`).
 */
const unreadMessageNotFound = new MessageNotFound({
  message: "This message is not in this channel.",
});

/**
 * The answer to a message that names more people than a message may
 * mention: the routes' usual invalid-request refusal, with a fixed message
 * that never repeats the text.
 */
const tooManyMentions = new InvalidWorkspaceRequest({ message: tooManyMentionsMessage });

/**
 * The answers to editing a message one may not edit: someone else's
 * (whatever one's role), or a history line. The tag every refused action
 * uses, with a sentence of its own.
 */
const notYourMessage = new WorkspaceActionNotAllowed({ message: editRefusals.notAuthor });
const notEditable = new WorkspaceActionNotAllowed({ message: editRefusals.notText });

/**
 * The answer to editing, deleting or reacting to a message that came from
 * Slack, whoever asks: until Zeke sends changes to Slack, they happen there.
 */
const fromSlack = new WorkspaceActionNotAllowed({ message: slackMessageRefusal });

/**
 * The answer to a write in a channel synced with Slack by someone whose
 * own Slack account is not connected: what they write goes to Slack as
 * them, so they connect it first.
 */
const slackAccountNeeded = new SlackAccountNeeded({ message: slackAccountNeededRefusal });

/**
 * The answer to an edit or a delete of a message posted to Slack as its
 * author, by that author once their account is gone (only where Zeke Sync
 * posts for people without one): only their own token may change it.
 */
const slackPostedAsYou = new SlackAccountNeeded({ message: slackPostedAsYouRefusal });

/**
 * The answer to an edit or a delete of a message posted through Zeke Sync
 * while the bot is off: only the bot may change it in Slack.
 */
const slackBotPostOff = new WorkspaceActionNotAllowed({ message: slackBotPostOffRefusal });

/** The answer to `SlackAccountNeeded`, with its words. */
const accountNeeded = (refusal: { readonly postedAsYou: boolean }) =>
  Effect.fail(refusal.postedAsYou ? slackPostedAsYou : slackAccountNeeded);

/**
 * The answers to an owner's or admin's delete of another's message in a
 * channel synced with Slack that was not done (issue #121): one value per
 * sentence of `slackModeratorDeleteRefusals`, for this service and the
 * delete in Slack (`slack/slackModeratorDeletes.ts`).
 */
export const moderatorDeleteRefusals = {
  refused: new WorkspaceActionNotAllowed({ message: slackModeratorDeleteRefusals.refused }),
  botRefused: new WorkspaceActionNotAllowed({ message: slackModeratorDeleteRefusals.botRefused }),
  noAccount: new WorkspaceActionNotAllowed({ message: slackModeratorDeleteRefusals.noAccount }),
  onItsWay: new WorkspaceActionNotAllowed({ message: slackModeratorDeleteRefusals.onItsWay }),
  lost: new WorkspaceActionNotAllowed({ message: slackModeratorDeleteRefusals.lost }),
  unreachable: new WorkspaceActionNotAllowed({
    message: slackModeratorDeleteRefusals.unreachable,
  }),
} as const;

/** The answer to a message or an edit longer than Slack takes, in a channel synced with Slack. */
const slackTextTooLong = new SlackTextTooLong({ message: slackTextTooLongMessage });

/** The refusals every write in a channel synced with Slack may answer. */
const slackWriteFailures = {
  SlackAccountNeeded: accountNeeded,
  SlackTextTooLong: () => Effect.fail(slackTextTooLong),
} as const;

/**
 * The answers to deleting a message one may not delete: someone else's
 * (for anyone but an owner or admin in a channel), or a history line.
 */
const notYoursToDelete = new WorkspaceActionNotAllowed({ message: deleteRefusals.notAllowed });
const notDeletable = new WorkspaceActionNotAllowed({ message: deleteRefusals.notText });

/** The refusals of a delete, by `MessageNotDeletable`'s reason. */
const deleteRefusalOf = {
  "not-allowed": notYoursToDelete,
  "not-text": notDeletable,
  "from-slack": fromSlack,
  synced: moderatorDeleteRefusals.noAccount,
  "slack-pending": moderatorDeleteRefusals.onItsWay,
  "slack-lost": moderatorDeleteRefusals.lost,
} as const;

/** The answer to reacting to a history line. */
const notReactable = new WorkspaceActionNotAllowed({ message: reactionRefusals.notText });

/** The answer to a new emoji on a message that already carries the most different ones. */
const tooManyReactions = new TooManyReactions({
  message: `A message can carry at most ${maxReactionsPerMessage} different reactions.`,
});

/** The answer to a send naming the sender's own upload not yet complete. */
const fileStillUploading = new FileNotReady({
  message: "A file is still uploading. Send the message once it is complete.",
});

/** The answer to an edit that empties a message with no file. */
const editEmptiesMessage = new InvalidWorkspaceRequest({ message: emptyTextMessage });

/** The answer to a reply whose parent is itself a reply, or a history line. */
const cannotReply = new ReplyNotAllowed({
  message: "You cannot reply to this message.",
});

/** The answers to a send that is refused. */
const sendFailures = {
  ...channelFailures,
  ChannelArchived: () => Effect.fail(channelArchived),
  WorkspaceRoleNotAllowed: () => Effect.fail(joinChannelFirst),
  ConversationPersonGone: () => Effect.fail(personGone),
  ParentMessageNotFound: () => Effect.fail(messageNotFound),
  ReplyNotAllowed: () => Effect.fail(cannotReply),
  TooManyMentions: () => Effect.fail(tooManyMentions),
  MessageFileNotFound: () => Effect.fail(fileNotFound),
  MessageFileNotReady: () => Effect.fail(fileStillUploading),
  ...slackWriteFailures,
} as const;

type SendFailure =
  | ChannelWriteFailure
  | ChannelArchived
  | ConversationPersonGone
  | MessageNotFound
  | ReplyNotAllowed
  | InvalidWorkspaceRequest
  | FileNotFound
  | FileNotReady
  | SlackAccountNeeded
  | SlackTextTooLong;

export type AgentSendFailure =
  | SendFailure
  | NoAgentConnection
  | AgentMayNot
  | AgentWorkspaceNotAllowed
  | ConnectedAgentsTurnedOff;

/** What a connected agent sends: no files, no draft. */
export interface AgentMessageToSend {
  readonly clientMessageId: string;
  readonly text: string;
  readonly reply: ReplyTo | null;
  readonly onlineUserIds: ReadonlyArray<string>;
  readonly sentByAgent: string;
}

/**
 * Messages in a channel. The routes in `messageRoutes.ts` use this service
 * after `Channels.accessTo`; `Server.ts` picks the implementation, and
 * tests provide their own.
 *
 * Nothing here logs the text of a message: a failed query is logged only by
 * its category (`databaseFailures`), never with its cause.
 */
export class Messages extends Context.Service<
  Messages,
  {
    /**
     * Saves a message, a reply with `reply`, or answers the one this person
     * already sent in this channel with the same `clientMessageId`. Someone
     * who sees the channel but is not in it gets 403
     * `WorkspaceActionNotAllowed`, and a message in a one-to-one whose
     * other person left the workspace 403 `ConversationPersonGone`. A reply
     * whose parent is not a message of this channel gets 404
     * {@link messageNotFound}, and one whose parent is a reply or a history
     * line 403 `ReplyNotAllowed`, both after the "join first" check. A text
     * that names more people than a message may mention gets 400
     * `InvalidWorkspaceRequest` before anything is read. `onlineUserIds`
     * are who the room says is online, for `<!here>`. A file id that is
     * not the sender's own complete upload for this channel gets 404
     * `fileNotFound`, one still uploading 409 `FileNotReady`, and
     * nothing is sent.
     */
    readonly send: (
      access: ChannelAccess,
      input: {
        readonly clientMessageId: string;
        readonly text: string;
        readonly reply: ReplyTo | null;
        readonly onlineUserIds: ReadonlyArray<string>;
        /** The sender's complete uploads for this channel, sent with it in order. */
        readonly fileIds: ReadonlyArray<string>;
        /** The sender's draft that ends with it, if any. */
        readonly draftId: string | undefined;
        /** The agent that sends it as the person, by name. */
        readonly sentByAgent?: string | undefined;
      },
    ) => Effect.Effect<SentMessage, SendFailure>;

    /**
     * `send` for a connected agent, as its person, with the same answers.
     * What else it can fail with is what the agent may not do any more
     * (`sendMessageAsAgent` in `@zeke/db`).
     */
    readonly sendAsAgent: (
      workspace: AgentWorkspace,
      channel: AgentChannel,
      input: AgentMessageToSend,
    ) => Effect.Effect<SentMessage, AgentSendFailure>;

    /**
     * Replaces the text of message `messageId`, for its author only. A
     * message that is not a message of this channel gets 404
     * {@link messageNotFound}, the same body as a reply's missing parent;
     * someone else's message or a history line 403
     * `WorkspaceActionNotAllowed`, owners and admins included; the author
     * no longer in the channel 403 `WorkspaceActionNotAllowed` (join
     * first), and in a one-to-one whose other person left 403
     * `ConversationPersonGone`, as a send. A text that names more people
     * than a message may mention gets 400 `InvalidWorkspaceRequest` before
     * anything is read. `onlineUserIds` are who the room says is online,
     * for `<!here>`. An empty text for a message with no file gets 400
     * `InvalidWorkspaceRequest`; a message with files may lose its text.
     */
    readonly edit: (
      access: ChannelAccess,
      input: {
        readonly messageId: string;
        readonly text: string;
        /** The id the app gave the edit request, the same for its retries. */
        readonly editId: string | undefined;
        readonly onlineUserIds: ReadonlyArray<string>;
      },
    ) => Effect.Effect<
      EditedMessage,
      | ChannelWriteFailure
      | ChannelArchived
      | ConversationPersonGone
      | MessageNotFound
      | InvalidWorkspaceRequest
      | SlackAccountNeeded
      | SlackTextTooLong
    >;

    /**
     * Deletes message `messageId`: its author, and in a channel an owner
     * or admin. A message that is not a message of this channel, or that
     * is already deleted, gets 404 {@link messageNotFound}; one the person
     * may not delete, or a history line, 403 `WorkspaceActionNotAllowed`
     * with one of `deleteRefusals`' sentences, and a moderator's delete in
     * a channel synced with Slack that cannot go there now one of
     * {@link moderatorDeleteRefusals}. A moderator's delete that must go
     * to Slack first answers `inSlackFirst` with its plan, having written
     * nothing: the route deletes it in Slack, then asks again with
     * `deletedInSlack` (`deleteMessage` in `@zeke/db`).
     */
    readonly remove: (
      access: ChannelAccess,
      input: {
        readonly messageId: string;
        readonly deletedInSlack?: ModeratorSlackDelete;
      },
    ) => Effect.Effect<
      MessageDeleteOutcome,
      ChannelWriteFailure | MessageNotFound | SlackAccountNeeded
    >;

    /**
     * The author's "Remove preview" of the link `url` of message
     * `messageId`, or with `url: null` "Show previews" (`linkPreviews.ts`
     * in `@zeke/db`). A message that is not a message of this channel, or
     * deleted, gets 404 {@link messageNotFound}; a history line, someone
     * else's message (owners and admins too) or a message from Slack 403
     * `WorkspaceActionNotAllowed` with one of `linkPreviewRefusals`; an
     * author who may no longer post there the send's "join first".
     */
    readonly setLinkPreviewRemoved: (
      access: ChannelAccess,
      input: { readonly messageId: string; readonly url: string | null },
    ) => Effect.Effect<LinkPreviewsSet, ChannelWriteFailure | ChannelArchived | MessageNotFound>;

    /**
     * Adds (`on`) or takes back the person's reaction `emoji` (already
     * canonical: the route checks it) on message `messageId`, for whoever
     * may post there. A message that is not a message of this channel, or
     * that was deleted, gets 404 {@link messageNotFound}; a history line
     * 403 `WorkspaceActionNotAllowed`; someone who may not post the send's
     * own refusals (join first, `ConversationPersonGone`); a new emoji past
     * `maxReactionsPerMessage` 409 `TooManyReactions`.
     */
    readonly react: (
      access: ChannelAccess,
      input: { readonly messageId: string; readonly emoji: string; readonly on: boolean },
    ) => Effect.Effect<
      ReactionSet,
      | ChannelWriteFailure
      | ChannelArchived
      | ConversationPersonGone
      | MessageNotFound
      | TooManyReactions
      | CustomEmojiNotFound
      | SlackAccountNeeded
    >;

    /**
     * Try again, for what the person wrote here that did not reach Slack
     * (their failed jobs of message `messageId`, `retrySlackJobs`): queued
     * again as their Slack user now. Only in a channel synced with Slack,
     * with their own account connected (403 `SlackAccountNeeded`
     * otherwise); nothing failed answers no ids.
     */
    readonly retrySlack: (
      access: ChannelAccess,
      input: { readonly messageId: string },
    ) => Effect.Effect<
      SlackJobsRetried,
      ChannelWriteFailure | ChannelArchived | SlackAccountNeeded
    >;

    /** The messages changed after change `changedAfter`, at most `limit`. */
    readonly listChangedAfter: (
      access: ChannelAccess,
      input: { readonly changedAfter: number; readonly limit: number },
    ) => Effect.Effect<ChangedMessagesPage, ChannelNotFound | WorkspacesUnavailable>;

    /**
     * The page just before sequence `before`, or the newest page; by
     * position (`by: "position"`), `before` is a position.
     */
    readonly listBefore: (
      access: ChannelAccess,
      input: { readonly before: number | undefined; readonly limit: number; readonly by?: PageBy },
    ) => Effect.Effect<ChannelMessagePage, ChannelNotFound | WorkspacesUnavailable>;

    /** The page just after sequence `after`; by position, after a position. */
    readonly listAfter: (
      access: ChannelAccess,
      input: { readonly after: number; readonly limit: number; readonly by?: PageBy },
    ) => Effect.Effect<ChannelMessagePage, ChannelNotFound | WorkspacesUnavailable>;

    /**
     * A page of the thread of `parentMessageId`: the replies just before
     * sequence `before`, or the newest. 404 {@link messageNotFound} when the
     * parent is not a message of this channel that can have a thread.
     */
    readonly listThread: (
      access: ChannelAccess,
      input: {
        readonly parentMessageId: string;
        readonly before: number | undefined;
        readonly limit: number;
        /** By position, the page also answers the channel's largest position. */
        readonly by?: PageBy;
      },
    ) => Effect.Effect<
      ThreadPageOfChannel,
      ChannelNotFound | MessageNotFound | WorkspacesUnavailable
    >;

    /** The person's own message in the channel with `clientMessageId`, or `null` for none. */
    readonly findSent: (
      access: ChannelAccess,
      clientMessageId: string,
    ) => Effect.Effect<ChannelMessage | null, ChannelNotFound | WorkspacesUnavailable>;

    /**
     * The latest sequence of each channel the member is in and each
     * conversation in their list; by position, with each one's largest
     * position.
     */
    readonly listSequences: (
      member: WorkspaceMember,
      options?: { readonly by?: PageBy },
    ) => Effect.Effect<ReadonlyArray<ChannelSequenceOfMember>, WorkspacesUnavailable>;

    /**
     * Moves the person's read position in the channel forward to
     * `sequence`, never past the channel's latest sequence, and answers the
     * position stored, whether it moved, and whether the channel may need
     * a read mark in Slack for the person (`markChannelRead` in
     * `@zeke/db`). Someone not in the channel gets 403
     * `WorkspaceActionNotAllowed`.
     */
    readonly markRead: (
      access: ChannelAccess,
      sequence: number,
    ) => Effect.Effect<
      {
        readonly lastReadSequence: number;
        readonly moved: boolean;
        readonly slackReadMark: boolean;
      },
      WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;

    /**
     * Moves the person's read position in the channel to just before
     * message `messageId`, which the statement finds in the channel, and
     * answers the position stored with the counts from it
     * (`markChannelUnread` in `@zeke/db`). Someone not in the channel gets
     * 403 `WorkspaceActionNotAllowed`; a message that is not one of the
     * channel's that can be unread, 404 `MessageNotFound`.
     */
    readonly markUnread: (
      access: ChannelAccess,
      messageId: string,
    ) => Effect.Effect<
      ChannelUnreadPosition,
      WorkspaceActionNotAllowed | MessageNotFound | WorkspacesUnavailable
    >;

    /**
     * Moves the person's seen position in the thread of `parentMessageId`
     * forward to `sequence`, never past the thread's last reply sequence,
     * and answers the position stored, with the parent's id as stored, for
     * someone who follows the thread; for anyone else nothing is written
     * (`following: false`). Whoever can read the channel may ask. 404
     * {@link messageNotFound} when the parent is not a message of this
     * channel that can have a thread.
     */
    readonly markThreadRead: (
      access: ChannelAccess,
      input: { readonly parentMessageId: string; readonly sequence: number },
    ) => Effect.Effect<ThreadSeen, ChannelNotFound | MessageNotFound | WorkspacesUnavailable>;

    /**
     * Follows or unfollows the thread of `parentMessageId` for the person
     * and answers what is stored, with the parent's id as stored
     * (`setThreadFollow` in `@zeke/db`). Whoever can read the channel may
     * ask. 404 {@link messageNotFound} when the parent is not a message of
     * this channel that can have a thread.
     */
    readonly setThreadFollow: (
      access: ChannelAccess,
      input: { readonly parentMessageId: string; readonly following: boolean },
    ) => Effect.Effect<ThreadSeen, ChannelNotFound | MessageNotFound | WorkspacesUnavailable>;

    /**
     * A page of the threads the person follows across the workspace, newest
     * last reply first (`listFollowedThreads` in `@zeke/db`), only of the
     * channels and conversations they may read now.
     */
    readonly listFollowedThreads: (
      member: WorkspaceMember,
      input: FollowedThreadsQuery,
    ) => Effect.Effect<FollowedThreadPage, WorkspacesUnavailable>;
  }
>()("@zeke/server/Messages") {
  /**
   * For a server without a database. Every call answers 503 with the
   * workspaces' answer, as `Channels.unavailable` does; the routes never get
   * this far on such a server, since `Workspaces.memberOf` answers first.
   */
  static readonly unavailable = Messages.of({
    send: () => Effect.fail(workspacesUnavailable),
    sendAsAgent: () => Effect.fail(workspacesUnavailable),
    edit: () => Effect.fail(workspacesUnavailable),
    remove: () => Effect.fail(workspacesUnavailable),
    react: () => Effect.fail(workspacesUnavailable),
    setLinkPreviewRemoved: () => Effect.fail(workspacesUnavailable),
    retrySlack: () => Effect.fail(workspacesUnavailable),
    listChangedAfter: () => Effect.fail(workspacesUnavailable),
    listBefore: () => Effect.fail(workspacesUnavailable),
    listAfter: () => Effect.fail(workspacesUnavailable),
    listThread: () => Effect.fail(workspacesUnavailable),
    findSent: () => Effect.fail(workspacesUnavailable),
    listSequences: () => Effect.fail(workspacesUnavailable),
    markRead: () => Effect.fail(workspacesUnavailable),
    markUnread: () => Effect.fail(workspacesUnavailable),
    markThreadRead: () => Effect.fail(workspacesUnavailable),
    setThreadFollow: () => Effect.fail(workspacesUnavailable),
    listFollowedThreads: () => Effect.fail(workspacesUnavailable),
  });

  /**
   * For a server with a database. `slackBot`: `SLACK_BOT=on`, so Zeke Sync
   * posts for people without a connected Slack account in synced
   * channels; off (the default), every write is as before the bot.
   */
  static readonly fromDatabase = (
    database: Database["Service"],
    settings: { readonly slackBot?: boolean } = {},
  ) => {
    const run = runOn(database);
    const slackBot = settings.slackBot === true;
    const readFailures = {
      ...databaseFailures,
      NoChannelAccess: () => Effect.fail(channelNotFound),
    };

    return Messages.of({
      send: (access, input) =>
        run(sendMessage(access, { ...input, slackBot })).pipe(Effect.catchTags(sendFailures)),

      sendAsAgent: (workspace, channel, input) =>
        // Without `run`, whose timeout would end it while the message is saved.
        sendMessageAsAgent(workspace, channel, {
          ...input,
          slackBot,
          waitAtMost: queryTimeout,
        }).pipe(Effect.provideService(Database, database), Effect.catchTags(sendFailures)),

      edit: (access, input) =>
        run(editMessage(access, { ...input, slackBot })).pipe(
          Effect.catchTags({
            ...channelFailures,
            ChannelArchived: () => Effect.fail(channelArchived),
            WorkspaceRoleNotAllowed: () => Effect.fail(joinChannelFirst),
            ConversationPersonGone: () => Effect.fail(personGone),
            EditedMessageNotFound: () => Effect.fail(messageNotFound),
            MessageNotEditable: (refusal) =>
              Effect.fail(
                refusal.reason === "not-author"
                  ? notYourMessage
                  : refusal.reason === "from-slack"
                    ? fromSlack
                    : notEditable,
              ),
            EditEmptiesMessage: () => Effect.fail(editEmptiesMessage),
            SlackBotPostOff: () => Effect.fail(slackBotPostOff),
            TooManyMentions: () => Effect.fail(tooManyMentions),
            ...slackWriteFailures,
          }),
        ),

      remove: (access, input) =>
        run(deleteMessage(access, { ...input, slackBot })).pipe(
          Effect.catchTags({
            ...databaseFailures,
            NotAWorkspaceMember: channelFailures.NotAWorkspaceMember,
            NoChannelAccess: channelFailures.NoChannelAccess,
            DeletedMessageNotFound: () => Effect.fail(messageNotFound),
            MessageNotDeletable: (refusal) => Effect.fail(deleteRefusalOf[refusal.reason]),
            SlackAccountNeeded: accountNeeded,
            SlackBotPostOff: () => Effect.fail(slackBotPostOff),
          }),
        ),

      react: (access, input) =>
        run(setReaction(access, { ...input, slackBot })).pipe(
          Effect.catchTags({
            ...channelFailures,
            ChannelArchived: () => Effect.fail(channelArchived),
            WorkspaceRoleNotAllowed: () => Effect.fail(joinChannelFirst),
            ConversationPersonGone: () => Effect.fail(personGone),
            ReactedMessageNotFound: () => Effect.fail(messageNotFound),
            MessageNotReactable: () => Effect.fail(notReactable),
            ReactionLimitReached: () => Effect.fail(tooManyReactions),
            ReactionEmojiUnknown: () =>
              Effect.fail(new CustomEmojiNotFound({ message: customEmojiSentences.notFound })),
            SlackAccountNeeded: () => Effect.fail(slackAccountNeeded),
          }),
        ),

      setLinkPreviewRemoved: (access, input) =>
        run(setLinkPreviewRemoved(access, input)).pipe(
          Effect.catchTags({
            ...channelFailures,
            ChannelArchived: () => Effect.fail(channelArchived),
            WorkspaceRoleNotAllowed: () => Effect.fail(joinChannelFirst),
            LinkPreviewMessageNotFound: () => Effect.fail(messageNotFound),
            LinkPreviewNotRemovable: (refusal) =>
              Effect.fail(
                new WorkspaceActionNotAllowed({ message: linkPreviewRefusals[refusal.reason] }),
              ),
          }),
        ),

      retrySlack: (access, input) =>
        run(retrySlackJobs(access, { ...input, botOn: slackBot })).pipe(
          Effect.catchTags({
            ...databaseFailures,
            NotAWorkspaceMember: channelFailures.NotAWorkspaceMember,
            NoChannelAccess: channelFailures.NoChannelAccess,
            ChannelArchived: () => Effect.fail(channelArchived),
            SlackAccountNeeded: () => Effect.fail(slackAccountNeeded),
          }),
        ),

      listChangedAfter: (access, input) =>
        run(listMessagesChangedAfter(access, input)).pipe(Effect.catchTags(readFailures)),

      listBefore: (access, input) =>
        run(listMessagesBefore(access, input)).pipe(Effect.catchTags(readFailures)),

      listAfter: (access, input) =>
        run(listMessagesAfter(access, input)).pipe(Effect.catchTags(readFailures)),

      listThread: (access, input) =>
        run(listThreadReplies(access, input)).pipe(
          Effect.catchTags({
            ...readFailures,
            ParentMessageNotFound: () => Effect.fail(messageNotFound),
          }),
        ),

      findSent: (access, clientMessageId) =>
        run(findSentMessage(access, clientMessageId)).pipe(Effect.catchTags(readFailures)),

      listSequences: (member, options) =>
        run(listChannelSequences(member, options)).pipe(Effect.catchTags(databaseFailures)),

      markRead: (access, sequence) =>
        run(markChannelRead(access, sequence)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            WorkspaceRoleNotAllowed: () => Effect.fail(joinChannelToMarkRead),
          }),
        ),

      markUnread: (access, messageId) =>
        run(markChannelUnread(access, messageId)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            WorkspaceRoleNotAllowed: () => Effect.fail(joinChannelToMarkUnread),
            UnreadMessageNotFound: () => Effect.fail(unreadMessageNotFound),
          }),
        ),

      markThreadRead: (access, input) =>
        run(markThreadRead(access, input)).pipe(
          Effect.catchTags({
            ...readFailures,
            ParentMessageNotFound: () => Effect.fail(messageNotFound),
          }),
        ),

      setThreadFollow: (access, input) =>
        run(setThreadFollow(access, input)).pipe(
          Effect.catchTags({
            ...readFailures,
            ParentMessageNotFound: () => Effect.fail(messageNotFound),
          }),
        ),

      listFollowedThreads: (member, input) =>
        run(listFollowedThreads(member, input)).pipe(Effect.catchTags(databaseFailures)),
    });
  };
}
