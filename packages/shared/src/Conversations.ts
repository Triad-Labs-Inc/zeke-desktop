import { Schema } from "effect";
import { Conversation } from "./Channels.ts";
import { conversationPeopleLimit } from "./workspacePermissions.ts";
import { WorkspaceRole, workspacePath } from "./Workspaces.ts";

/**
 * Conversations (direct messages): one-to-one, groups of up to
 * {@link conversationPeopleLimit} people, and each person's notes. A
 * conversation is a channel of the kind `conversation` (see `Conversation`
 * in `Channels.ts`): the person's conversations arrive with their channels
 * (`ChannelList`), and its messages are read and sent with the channel
 * message paths (`channelMessagesPath`). The routes here are the few that
 * only a conversation has.
 */

/**
 * `POST` starts a conversation, or opens the one these people already
 * have: {@link StartConversationRequest}, answered with
 * {@link OpenedConversation}.
 */
export const conversationsPath = (workspaceId: string) =>
  `${workspacePath(workspaceId)}/conversations`;

/**
 * `POST` finds the conversation of a set of people without starting one:
 * {@link FindConversationRequest}, answered with {@link FoundConversation}.
 * It refuses a set that could not start one, exactly as starting would.
 */
export const findConversationPath = (workspaceId: string) =>
  `${conversationsPath(workspaceId)}/find`;

/** One conversation. Each id is percent-encoded into its own segment, as in `workspacePath`. */
const conversationPath = (workspaceId: string, channelId: string) =>
  `${conversationsPath(workspaceId)}/${encodeURIComponent(channelId)}`;

/**
 * `POST` adds people to a conversation, which makes (or opens) the
 * conversation of the larger set; the original stays as it is:
 * {@link AddConversationPeopleRequest}, answered with
 * {@link OpenedConversation}.
 */
export const conversationPeoplePath = (workspaceId: string, channelId: string) =>
  `${conversationPath(workspaceId, channelId)}/people`;

/**
 * `POST`, with `content-type: application/json` and no body: hides the
 * conversation from the person's own list until its next message. Answers
 * {@link ConversationHidden}. Not for their notes.
 */
export const hideConversationPath = (workspaceId: string, channelId: string) =>
  `${conversationPath(workspaceId, channelId)}/hide`;

/** `GET` the people for the signed-in person's people picker: {@link ConversationCandidateList}. */
export const conversationCandidatesPath = (workspaceId: string) =>
  `${workspacePath(workspaceId)}/conversation-candidates`;

/**
 * User ids of the `userId` Schema, each at most once, at least `min` and
 * at most `max` of them: the people of a conversation request, as the
 * server reads it and as the desktop main process reads the window's.
 */
export const distinctUserIds = <S extends Schema.Top & { readonly Type: string }>(
  userId: S,
  min: number,
  max: number,
) =>
  Schema.Array(userId).check(
    Schema.isMinLength(min),
    Schema.isMaxLength(max),
    Schema.makeFilter((userIds: ReadonlyArray<string>) =>
      new Set(userIds).size === userIds.length ? undefined : "Name each person once.",
    ),
  );

/**
 * The JSON body of `POST …/conversations` and `POST …/conversations/find`:
 * the other people, without the signed-in person, whom the server adds.
 * No one else (an empty list) means the person's notes.
 */
export const StartConversationRequest = Schema.Struct({
  userIds: distinctUserIds(
    Schema.String.check(Schema.isMinLength(1)),
    0,
    conversationPeopleLimit - 1,
  ),
});

export type StartConversationRequest = typeof StartConversationRequest.Type;

/** The JSON body of `POST …/conversations/find`: as {@link StartConversationRequest}. */
export const FindConversationRequest = StartConversationRequest;

export type FindConversationRequest = typeof FindConversationRequest.Type;

/**
 * Whether adding people copies the conversation's history into the new
 * conversation (`shared`) or starts it empty but for the line that says who
 * added whom (`none`).
 */
export const ConversationHistory = Schema.Literals(["shared", "none"]);

export type ConversationHistory = typeof ConversationHistory.Type;

/** The JSON body of `POST …/conversations/<channelId>/people`. */
export const AddConversationPeopleRequest = Schema.Struct({
  userIds: distinctUserIds(
    Schema.String.check(Schema.isMinLength(1)),
    1,
    conversationPeopleLimit - 1,
  ),
  history: ConversationHistory,
});

export type AddConversationPeopleRequest = typeof AddConversationPeopleRequest.Type;

/**
 * The answer to starting a conversation or adding people to one: the
 * conversation of that set of people, and whether this request made it.
 * `created: false` means it already existed and was opened (it is back in
 * the person's list); nothing else changed.
 */
export const OpenedConversation = Schema.TaggedStruct("OpenedConversation", {
  conversation: Conversation,
  created: Schema.Boolean,
});

export type OpenedConversation = typeof OpenedConversation.Type;

/**
 * The answer to hiding a conversation: it is hidden, and nothing more. The
 * desktop app loads the person's list itself, with a load numbered like
 * any other, so an answer that arrives late cannot put an older list in
 * place.
 */
export const ConversationHidden = Schema.TaggedStruct("ConversationHidden", {});

export type ConversationHidden = typeof ConversationHidden.Type;

/** The answer to finding a conversation: the one these people have, or `null`. */
export const FoundConversation = Schema.TaggedStruct("FoundConversation", {
  conversation: Schema.NullOr(Conversation),
});

export type FoundConversation = typeof FoundConversation.Type;

/**
 * Someone for the signed-in person's people picker (see
 * {@link ConversationCandidateList}). `role` is their workspace role.
 */
export const ConversationCandidate = Schema.TaggedStruct("ConversationCandidate", {
  userId: Schema.String,
  name: Schema.String,
  email: Schema.String,
  image: Schema.NullOr(Schema.String),
  role: WorkspaceRole,
  /**
   * Whether the signed-in person may share a doc with them, or add them to a
   * Space (`canShareDocWithPerson`): not when only an old conversation still
   * reaches them. Missing from a server from before it.
   */
  canShareWith: Schema.optionalKey(Schema.Boolean),
});

export type ConversationCandidate = typeof ConversationCandidate.Type;

/**
 * `GET …/conversation-candidates`, by name: the active members, but the
 * signed-in person, for the people picker. The people they may start a
 * one-to-one with (a guest gets only the people who share a channel with
 * them; anyone else gets every non-guest and the guests who share a
 * channel with them), plus the people of the conversations they can
 * already open (any size, with an entry or started by them), which open
 * whatever the rule says now. Someone of the second kind may be pickable
 * only as part of that conversation's set.
 */
export const ConversationCandidateList = Schema.TaggedStruct("ConversationCandidateList", {
  people: Schema.Array(ConversationCandidate),
});

export type ConversationCandidateList = typeof ConversationCandidateList.Type;
