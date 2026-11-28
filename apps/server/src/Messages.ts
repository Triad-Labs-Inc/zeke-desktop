import {
  type ChannelAccess,
  type ChannelMessagePage,
  type ChannelSequenceOfMember,
  type Database,
  listChannelSequences,
  listMessagesAfter,
  listUnlistedConversationIds,
  listMessagesBefore,
  sendMessage,
  type SentMessage,
  type WorkspaceMember,
} from "@zeke/db";
import {
  type ChannelNotFound,
  ConversationPersonGone,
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

/** What `listSequences` answers: see `ChannelSequences` in `@zeke/shared`. */
export interface SequencesOfMember {
  readonly channels: ReadonlyArray<ChannelSequenceOfMember>;
  readonly unlistedConversationIds: ReadonlyArray<string>;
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
     * Saves a message, or answers the one this person already sent in this
     * channel with the same `clientMessageId`. Someone who sees the channel
     * but is not in it gets 403 `WorkspaceActionNotAllowed`, and a message
     * in a one-to-one whose other person left the workspace 403
     * `ConversationPersonGone`.
     */
    readonly send: (
      access: ChannelAccess,
      input: { readonly clientMessageId: string; readonly text: string },
    ) => Effect.Effect<SentMessage, ChannelWriteFailure | ConversationPersonGone>;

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
     * The latest sequence of each channel the member is in and each
     * conversation in their list, then the conversations they can reach
     * that are not listed.
     */
    readonly listSequences: (
      member: WorkspaceMember,
    ) => Effect.Effect<SequencesOfMember, WorkspacesUnavailable>;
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
    listSequences: () => Effect.fail(workspacesUnavailable),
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
            ConversationPartnerGone: () => Effect.fail(personGone),
          }),
        ),

      listBefore: (access, input) =>
        run(listMessagesBefore(access, input)).pipe(Effect.catchTags(readFailures)),

      listAfter: (access, input) =>
        run(listMessagesAfter(access, input)).pipe(Effect.catchTags(readFailures)),

      listSequences: (member) =>
        run(
          Effect.gen(function* () {
            const channels = yield* listChannelSequences(member);
            const unlistedConversationIds = yield* listUnlistedConversationIds(
              member,
              channels.map((channel) => channel.channelId),
            );
            return { channels, unlistedConversationIds };
          }),
        ).pipe(Effect.catchTags(databaseFailures)),
    });
  };
}
