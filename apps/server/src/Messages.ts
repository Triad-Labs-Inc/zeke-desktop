import {
  type ChannelAccess,
  type ChannelMessagePage,
  type ChannelSequenceOfMember,
  type Database,
  listChannelSequences,
  listMessagesAfter,
  listMessagesBefore,
  listThreadReplies,
  markChannelRead,
  markThreadRead,
  type ReplyTo,
  type ThreadSeen,
  sendMessage,
  type SentMessage,
  type ThreadPageOfChannel,
  type WorkspaceMember,
} from "@zeke/db";
import {
  type ChannelNotFound,
  ConversationPersonGone,
  InvalidWorkspaceRequest,
  MessageNotFound,
  ReplyNotAllowed,
  tooManyMentionsMessage,
  WorkspaceActionNotAllowed,
  type WorkspacesUnavailable,
} from "@zeke/shared";
import { Context, Effect } from "effect";
import { channelFailures, channelNotFound, type ChannelWriteFailure } from "./Channels.ts";
import { databaseFailures, runOn, workspacesUnavailable } from "./Workspaces.ts";

/**
 * The answer to someone who sees a public channel but is not in it, when
 * they post: the one refusal a send has besides the channel check's.
 */
const joinChannelFirst = new WorkspaceActionNotAllowed({
  message: "Join this channel before you post in it.",
});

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
 * channel, when replying or reading the thread: an unknown id, an id that
 * is not a uuid, another channel's or another workspace's message, and,
 * when reading, a reply or a history line. Every such answer is this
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

/**
 * The answer to a message that names more people than a message may
 * mention: the routes' usual invalid-request refusal, with a fixed message
 * that never repeats the text.
 */
const tooManyMentions = new InvalidWorkspaceRequest({ message: tooManyMentionsMessage });

/** The answer to a reply whose parent is itself a reply, or a history line. */
const cannotReply = new ReplyNotAllowed({
  message: "You cannot reply to this message.",
});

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
     * are who the room says is online, for `<!here>`.
     */
    readonly send: (
      access: ChannelAccess,
      input: {
        readonly clientMessageId: string;
        readonly text: string;
        readonly reply: ReplyTo | null;
        readonly onlineUserIds: ReadonlyArray<string>;
      },
    ) => Effect.Effect<
      SentMessage,
      | ChannelWriteFailure
      | ConversationPersonGone
      | MessageNotFound
      | ReplyNotAllowed
      | InvalidWorkspaceRequest
    >;

    /** The page just before sequence `before`, or the newest page. */
    readonly listBefore: (
      access: ChannelAccess,
      input: { readonly before: number | undefined; readonly limit: number },
    ) => Effect.Effect<ChannelMessagePage, ChannelNotFound | WorkspacesUnavailable>;

    /** The page just after sequence `after`. */
    readonly listAfter: (
      access: ChannelAccess,
      input: { readonly after: number; readonly limit: number },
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
      },
    ) => Effect.Effect<
      ThreadPageOfChannel,
      ChannelNotFound | MessageNotFound | WorkspacesUnavailable
    >;

    /**
     * The latest sequence of each channel the member is in and each
     * conversation in their list.
     */
    readonly listSequences: (
      member: WorkspaceMember,
    ) => Effect.Effect<ReadonlyArray<ChannelSequenceOfMember>, WorkspacesUnavailable>;

    /**
     * Moves the person's read position in the channel forward to
     * `sequence`, never past the channel's latest sequence, and answers the
     * position stored. Someone not in the channel gets 403
     * `WorkspaceActionNotAllowed`.
     */
    readonly markRead: (
      access: ChannelAccess,
      sequence: number,
    ) => Effect.Effect<number, WorkspaceActionNotAllowed | WorkspacesUnavailable>;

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
  }
>()("@zeke/server/Messages") {
  /**
   * For a server without a database. Every call answers 503 with the
   * workspaces' answer, as `Channels.unavailable` does; the routes never get
   * this far on such a server, since `Workspaces.memberOf` answers first.
   */
  static readonly unavailable = Messages.of({
    send: () => Effect.fail(workspacesUnavailable),
    listBefore: () => Effect.fail(workspacesUnavailable),
    listAfter: () => Effect.fail(workspacesUnavailable),
    listThread: () => Effect.fail(workspacesUnavailable),
    listSequences: () => Effect.fail(workspacesUnavailable),
    markRead: () => Effect.fail(workspacesUnavailable),
    markThreadRead: () => Effect.fail(workspacesUnavailable),
  });

  /** For a server with a database. */
  static readonly fromDatabase = (database: Database["Service"]) => {
    const run = runOn(database);
    const readFailures = {
      ...databaseFailures,
      NoChannelAccess: () => Effect.fail(channelNotFound),
    };

    return Messages.of({
      send: (access, input) =>
        run(sendMessage(access, input)).pipe(
          Effect.catchTags({
            ...channelFailures,
            WorkspaceRoleNotAllowed: () => Effect.fail(joinChannelFirst),
            ConversationPersonGone: () => Effect.fail(personGone),
            ParentMessageNotFound: () => Effect.fail(messageNotFound),
            ReplyNotAllowed: () => Effect.fail(cannotReply),
            TooManyMentions: () => Effect.fail(tooManyMentions),
          }),
        ),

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

      listSequences: (member) =>
        run(listChannelSequences(member)).pipe(Effect.catchTags(databaseFailures)),

      markRead: (access, sequence) =>
        run(markChannelRead(access, sequence)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            WorkspaceRoleNotAllowed: () => Effect.fail(joinChannelToMarkRead),
          }),
        ),

      markThreadRead: (access, input) =>
        run(markThreadRead(access, input)).pipe(
          Effect.catchTags({
            ...readFailures,
            ParentMessageNotFound: () => Effect.fail(messageNotFound),
          }),
        ),
    });
  };
}
