import {
  addConversationPeople,
  type ChannelAccess,
  type ConversationCandidateDetails,
  type ConversationDirectory,
  type ConversationOfMember,
  type Database,
  findConversation,
  hideConversation,
  listConversationCandidates,
  listConversationDirectory,
  listUnlistedConversationIds,
  type PeopleAddedToConversation,
  startConversation,
  type StartedConversation,
  type WorkspaceMember,
} from "@zeke/db";
import {
  type ChannelNotFound,
  conversationPeopleLimit,
  type MemberNotFound,
  WorkspaceActionNotAllowed,
  type WorkspaceNotFound,
  type WorkspacesUnavailable,
} from "@zeke/shared";
import { Context, Effect } from "effect";
import { channelNotFound } from "./Channels.ts";
import { memberNotFound } from "./Members.ts";
import { databaseFailures, runOn, workspaceNotFound, workspacesUnavailable } from "./Workspaces.ts";

/**
 * The refusals of the conversation rules. Each is a plain sentence that
 * never says which channels anyone is in, nor which person broke the rule.
 */
const conversationNotAllowed = new WorkspaceActionNotAllowed({
  message: "You can't start a conversation with these people.",
});

const conversationTooLarge = new WorkspaceActionNotAllowed({
  message: `A conversation holds at most ${conversationPeopleLimit} people.`,
});

const historyTooLong = new WorkspaceActionNotAllowed({
  message: "This conversation is too long to share its history. Start without history.",
});

const notesAreYours = new WorkspaceActionNotAllowed({
  message: "Your notes are only for you. Start a new message to include other people.",
});

const notesStayListed = new WorkspaceActionNotAllowed({
  message: "Your notes can't be hidden.",
});

/**
 * The failures every call shares: a person no longer in the workspace is
 * 404 `WorkspaceNotFound`, which tells the desktop app to drop it.
 */
const memberFailures = {
  ...databaseFailures,
  NotAWorkspaceMember: () => Effect.fail(workspaceNotFound),
};

/** The failures of the calls that check a set of people. */
const peopleFailures = {
  ...memberFailures,
  WorkspaceMemberNotFound: () => Effect.fail(memberNotFound),
  ConversationNotAllowed: () => Effect.fail(conversationNotAllowed),
  ConversationTooLarge: () => Effect.fail(conversationTooLarge),
};

/** The ways starting or finding a conversation can fail. */
type PeopleFailure =
  WorkspaceNotFound | MemberNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable;

/**
 * Conversations (direct messages). The routes in `conversationRoutes.ts`
 * use this service after `Workspaces.memberOf`, and for one conversation
 * after `Channels.accessTo`: a conversation is a channel row, so the
 * channel check and the message routes serve it as they are. `Server.ts`
 * picks the implementation, and tests provide their own.
 */
export class Conversations extends Context.Service<
  Conversations,
  {
    /**
     * The conversations the member can reach for the DMs list, split into
     * those in their list (their notes first, then by newest entry) and
     * those they hid, each with its last entry
     * (`listConversationDirectory`).
     */
    readonly directory: (
      member: WorkspaceMember,
    ) => Effect.Effect<ConversationDirectory, WorkspacesUnavailable>;

    /**
     * The conversations with an entry that the member can reach and that
     * are not in `listedIds`, what the caller just listed
     * (`listUnlistedConversationIds`). The one owner of that read, for
     * `GET channels` and `channel-sequences` alike.
     */
    readonly unlisted: (
      member: WorkspaceMember,
      listedIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<string>, WorkspacesUnavailable>;

    /** The people for the member's people picker (`listConversationCandidates`). */
    readonly candidates: (
      member: WorkspaceMember,
    ) => Effect.Effect<ReadonlyArray<ConversationCandidateDetails>, WorkspacesUnavailable>;

    /** The conversation of the member and `userIds`, or `null`; refuses as `start` would. */
    readonly find: (
      member: WorkspaceMember,
      userIds: ReadonlyArray<string>,
    ) => Effect.Effect<ConversationOfMember | null, PeopleFailure>;

    /** Starts the conversation of the member and `userIds`, or opens the one they have. */
    readonly start: (
      member: WorkspaceMember,
      userIds: ReadonlyArray<string>,
    ) => Effect.Effect<StartedConversation, PeopleFailure>;

    /** Adds people to a conversation: makes, or opens, the conversation of the larger set. */
    readonly addPeople: (
      access: ChannelAccess,
      userIds: ReadonlyArray<string>,
      history: "shared" | "none",
    ) => Effect.Effect<PeopleAddedToConversation, PeopleFailure | ChannelNotFound>;

    /** Hides a conversation from the person's own list until its next message. */
    readonly hide: (
      access: ChannelAccess,
    ) => Effect.Effect<
      void,
      ChannelNotFound | WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;
  }
>()("@zeke/server/Conversations") {
  /**
   * For a server without a database. Every call answers 503 with the
   * workspaces' answer, as `Channels.unavailable` does.
   */
  static readonly unavailable = Conversations.of({
    directory: () => Effect.fail(workspacesUnavailable),
    unlisted: () => Effect.fail(workspacesUnavailable),
    candidates: () => Effect.fail(workspacesUnavailable),
    find: () => Effect.fail(workspacesUnavailable),
    start: () => Effect.fail(workspacesUnavailable),
    addPeople: () => Effect.fail(workspacesUnavailable),
    hide: () => Effect.fail(workspacesUnavailable),
  });

  /** For a server with a database. */
  static readonly fromDatabase = (database: Database["Service"]) => {
    const run = runOn(database);

    return Conversations.of({
      directory: (member) =>
        run(listConversationDirectory(member)).pipe(Effect.catchTags(databaseFailures)),

      unlisted: (member, listedIds) =>
        run(listUnlistedConversationIds(member, listedIds)).pipe(
          Effect.catchTags(databaseFailures),
        ),

      candidates: (member) =>
        run(listConversationCandidates(member)).pipe(Effect.catchTags(databaseFailures)),

      find: (member, userIds) =>
        run(findConversation(member, userIds)).pipe(Effect.catchTags(peopleFailures)),

      start: (member, userIds) =>
        run(startConversation(member, userIds)).pipe(Effect.catchTags(peopleFailures)),

      addPeople: (access, userIds, history) =>
        run(addConversationPeople(access, userIds, history)).pipe(
          Effect.catchTags({
            ...peopleFailures,
            NoChannelAccess: () => Effect.fail(channelNotFound),
            // Only one's notes refuse people this way.
            WorkspaceRoleNotAllowed: () => Effect.fail(notesAreYours),
            ConversationHistoryTooLong: () => Effect.fail(historyTooLong),
          }),
        ),

      hide: (access) =>
        run(hideConversation(access)).pipe(
          Effect.catchTags({
            ...memberFailures,
            NoChannelAccess: () => Effect.fail(channelNotFound),
            // Only one's notes refuse to be hidden.
            WorkspaceRoleNotAllowed: () => Effect.fail(notesStayListed),
          }),
        ),
    });
  };
}
