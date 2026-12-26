import { Schema } from "effect";
import {
  ChannelSlackPerson,
  ChannelVisibility,
  ConversationLastEntryPreview,
  ConversationSlack,
  ConversationSlackPerson,
  SlackHistory,
  SlackSharedInvite,
} from "./Channels.ts";
import { ConversationHistory } from "./Conversations.ts";
import { RetentionChoice, WorkspaceRole } from "./Workspaces.ts";

/**
 * What the desktop window may know about the channels of the selected
 * workspace. The main process sends it over IPC; like `MembersView`, it
 * never carries a session token.
 */

/**
 * Where a list stands: the person's channels, the public channels to
 * browse, or the people in a channel.
 *
 * - `loading`: it has not loaded yet.
 * - `loaded`: it is what the server last answered.
 * - `unreachable`: the last load failed, or the account is not confirmed
 *   with the server right now. The list is the one loaded before, if any.
 */
export const ChannelsStatus = Schema.Literals(["loading", "loaded", "unreachable"]);

export type ChannelsStatus = typeof ChannelsStatus.Type;

/**
 * One person of a conversation, as the window shows them. There is no
 * picture: the window draws initials.
 */
export const ConversationPersonView = Schema.Struct({
  userId: Schema.String,
  name: Schema.String,
  /** Whether this is the person looking at the window, through this account. */
  isYou: Schema.Boolean,
  /**
   * `false` once they left or were removed from the workspace: they stay
   * in the conversation's people. In a plain Zeke one-to-one, nobody can
   * post then (`canPostInConversation`).
   */
  isInWorkspace: Schema.Boolean,
});

export type ConversationPersonView = typeof ConversationPersonView.Type;

/**
 * What only a conversation (direct messages) has. Its title is made from
 * `people` by `conversationTitle` in `conversationTitles.ts`.
 */
export const ConversationView = Schema.Struct({
  /** Everyone in it, the person looking included, in the server's order. */
  people: Schema.Array(ConversationPersonView),
  /** Slack-only participants (teammates not in Zeke and external contacts), by name. */
  slackPeople: Schema.optionalKey(Schema.Array(ConversationSlackPerson)),
  /** Slack DM sync metadata, or `null` / absent for a plain Zeke conversation. */
  slack: Schema.optionalKey(Schema.NullOr(ConversationSlack)),
  /** Whether the signed-in member personally stopped Slack sync for this DM and can resume it. */
  slackStopped: Schema.optionalKey(Schema.Literal(true)),
  /** Whether it is the person's notes, their conversation with only themselves. */
  isNotes: Schema.Boolean,
  /** When its newest entry was saved, or `null` while it has none. */
  lastEntryAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  /**
   * Its last entry for the DMs list (`Conversation.lastEntryPreview`),
   * `null` for none; left out by a server or cache from before it.
   */
  lastEntryPreview: Schema.optionalKey(Schema.NullOr(ConversationLastEntryPreview)),
});

export type ConversationView = typeof ConversationView.Type;

/**
 * One channel, as the window shows it: the server's `Channel` without its
 * tag. With the person's workspace role, these are the inputs of the
 * channel functions in `workspacePermissions.ts`.
 *
 * A conversation is a channel too, with `conversation` set: its `name` is
 * `""`, `visibility` `private`, `isGeneral` and `isCreator` `false`,
 * `isInChannel` `true`, and `memberCount` the number of its people. Its
 * messages, unsent messages and selection work as a channel's, by its id.
 */
/**
 * How long a channel keeps messages (`ChannelView.messageRetention`): `own`
 * is its own choice, or `null` while it follows the workspace; `keep` is
 * what it keeps.
 */
export const ChannelRetentionView = Schema.Struct({
  own: Schema.NullOr(RetentionChoice),
  keep: RetentionChoice,
});

export type ChannelRetentionView = typeof ChannelRetentionView.Type;

export const ChannelView = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  visibility: ChannelVisibility,
  isGeneral: Schema.Boolean,
  isInChannel: Schema.Boolean,
  isCreator: Schema.Boolean,
  memberCount: Schema.Int,
  /**
   * Whether the person starred it ("Favorites" in the sidebar). Left out
   * (a server or cache from before it) reads as not starred.
   */
  isFavorite: Schema.optionalKey(Schema.Boolean),
  /** `null` for a channel; what only a conversation has, for a conversation. */
  conversation: Schema.NullOr(ConversationView),
  /**
   * The Slack channel it is synced with: the window shows Slack's mark
   * after its name, and any pending or declined Slack Connect external
   * invite. Left out (or `null`) for none; a channel read from the local
   * cache keeps these fields (without transient `history` copy progress)
   * until the server answers.
   */
  slack: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        channelName: Schema.String,
        /** Whether it is a Slack Connect channel shared with another company; missing reads as no. */
        shared: Schema.optionalKey(Schema.Boolean),
        /** How its Slack history copy stands (`SlackHistory`); missing for none. */
        history: Schema.optionalKey(Schema.NullOr(SlackHistory)),
        /**
         * Whether writes there go to Slack now: its workspace connected and
         * its Slack channel open (not archived, deleted or gone). Missing
         * (from a server before it) reads as synced.
         */
        synced: Schema.optionalKey(Schema.Boolean),
        /**
         * Whether the Zeke Sync bot may post there now for someone with no
         * connected Slack account: approved (its bot ready), and in the Slack
         * channel, or the channel is public and nobody took it out. Only from
         * a server with `SLACK_BOT=on`; left out otherwise, and by a server
         * before it, which reads as no: nothing may promise the bot.
         */
        botPosts: Schema.optionalKey(Schema.Boolean),
        /**
         * Latest Slack Connect external invite sent from Zeke for this channel,
         * or `null` for none; missing from older servers or cached views.
         */
        sharedInvite: Schema.optionalKey(Schema.NullOr(SlackSharedInvite)),
      }),
    ),
  ),
  /**
   * How long it keeps messages (`Channel.messageRetention`): `own` is its
   * own choice, or `null` while it follows the workspace; `keep` is what it
   * keeps. Left out for a conversation, which follows its workspace's
   * `WorkspaceView.messageRetention`, and by a server from before it.
   */
  messageRetention: Schema.optionalKey(ChannelRetentionView),
  /**
   * What it is for (`Channel.description`), `null` for none. Like the
   * three below, left out for a conversation and by a server or cache
   * from before it.
   */
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** When it was archived, `null` while active (`Channel.archivedAt`). */
  archivedAt: Schema.optionalKey(Schema.NullOr(Schema.DateTimeUtcFromString)),
  /** When it was created (`Channel.createdAt`). */
  createdAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  /** Who created it, by name, `null` once their account is gone (`Channel.createdByName`). */
  createdByName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /**
   * How many of its messages are pinned and shown (`Channel.pinnedCount`,
   * `Conversation.pinnedCount`): the header's pinned button shows it when
   * above 0. Left out by a server or cache from before pins, which reads
   * as none.
   */
  pinnedCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});

export type ChannelView = typeof ChannelView.Type;

/** A person in the open channel. `role` is their role in the workspace. */
export const ChannelPersonView = Schema.Struct({
  userId: Schema.String,
  name: Schema.String,
  email: Schema.String,
  image: Schema.NullOr(Schema.String),
  role: WorkspaceRole,
  /** Whether this is the person looking at the window, through this account. */
  isYou: Schema.Boolean,
});

export type ChannelPersonView = typeof ChannelPersonView.Type;

/** The people in one channel, loaded when the window asks for them. */
export const ChannelPeopleView = Schema.Struct({
  channelId: Schema.String,
  status: ChannelsStatus,
  /** By when they joined the channel. */
  people: Schema.Array(ChannelPersonView),
  /** Unmatched Slack-only people mentionable in a Slack-linked channel. */
  slackPeople: Schema.optionalKey(Schema.Array(ChannelSlackPerson)),
  /** `true` when more Slack-only people exist beyond the initial load and typing `@` searches the server. */
  slackPeopleHasMore: Schema.optionalKey(Schema.Literal(true)),
});

export type ChannelPeopleView = typeof ChannelPeopleView.Type;

/** The workspace's public channels, loaded when the window opens Browse. */
export const BrowseChannelsView = Schema.Struct({
  status: ChannelsStatus,
  /** By name, whether the person is in them or not. */
  channels: Schema.Array(ChannelView),
});

export type BrowseChannelsView = typeof BrowseChannelsView.Type;

/**
 * Someone the person may start a one-to-one with, from the server's
 * `ConversationCandidate`, without the picture. `role` is their workspace
 * role.
 */
export const ConversationCandidateView = Schema.Struct({
  userId: Schema.String,
  name: Schema.String,
  email: Schema.String,
  role: WorkspaceRole,
  /** As the server says it (`ConversationCandidate`); missing when it is older. */
  canShareWith: Schema.optionalKey(Schema.Boolean),
});

export type ConversationCandidateView = typeof ConversationCandidateView.Type;

/** The people the person may message, loaded when the window asks for them. */
export const ConversationCandidatesView = Schema.Struct({
  status: ChannelsStatus,
  /** By name, without the person looking. */
  people: Schema.Array(ConversationCandidateView),
});

export type ConversationCandidatesView = typeof ConversationCandidatesView.Type;

/** The channels of the selected workspace. */
export const WorkspaceChannelsView = Schema.Struct({
  /** The selected workspace, reached through this account. */
  accountId: Schema.String,
  workspaceId: Schema.String,
  status: ChannelsStatus,
  /**
   * The channels the person is in, "general" first, then by name; then
   * the conversations in their list (`conversation` set), their notes
   * first, then the newest entry first. The window shows the two apart.
   */
  channels: Schema.Array(ChannelView),
  /**
   * The conversations the person can reach that the list leaves out (they
   * hid them), newest entry first, as channels with `conversation` set:
   * the DMs list shows them after the listed ones by date, never Home.
   * Selecting one views it (`viewedChannel`) without bringing it back to
   * the list; its next message does. Left out reads as none.
   */
  hiddenConversations: Schema.optionalKey(Schema.Array(ChannelView)),
  /**
   * The channel on screen: `viewedChannel`'s id while there is one, else
   * the one the person last chose in this workspace if they are still in
   * it, else "general", else the first, else `null`.
   */
  selectedChannelId: Schema.NullOr(Schema.String),
  /**
   * A public channel the person opened from Browse without joining it, or
   * a hidden conversation opened from the DMs list (`hiddenConversations`),
   * or `null`. While it is set, it is the channel on screen although it is
   * not in `channels`: the person reads it, and the window offers "Join"
   * in place of the text box. It is not remembered. It goes away when the
   * person selects a channel of their own, joins it (it is then in
   * `channels`), selects another workspace, or it is no longer there.
   */
  viewedChannel: Schema.NullOr(ChannelView),
  /** The people of the channel the window last asked about, or `null`. */
  people: Schema.NullOr(ChannelPeopleView),
  /** The public channels, once the window has opened Browse, or `null`. */
  browse: Schema.NullOr(BrowseChannelsView),
  /** The people the person may message, once the window asked for them, or `null`. */
  candidates: Schema.NullOr(ConversationCandidatesView),
});

export type WorkspaceChannelsView = typeof WorkspaceChannelsView.Type;

/**
 * Everything the window needs to draw the channels of the selected
 * workspace. The main process sends a fresh one after every change.
 */
export const ChannelsView = Schema.TaggedStruct("ChannelsView", {
  /** `null` when no workspace is selected. */
  workspace: Schema.NullOr(WorkspaceChannelsView),
  /**
   * The last problem, as a plain sentence for people, or `null`. Like the
   * members' notice, it outlives what it is about: "You are no longer in
   * #…" stays after that channel leaves the list.
   */
  notice: Schema.NullOr(Schema.String),
});

export type ChannelsView = typeof ChannelsView.Type;
export type ChannelsViewEncoded = typeof ChannelsView.Encoded;

/**
 * What became of adding people to a conversation.
 *
 * - `opened`: the conversation of the larger set is on screen now: it
 *   existed already and was opened, or it was just made.
 * - `needs-history-choice`: asked without a history choice, and that
 *   conversation does not exist yet. Nothing changed; the window asks
 *   whether to share the history, then asks again with the answer.
 * - `refused`: the server refused it or could not be reached; the notice
 *   says why.
 * - `not-on-screen`: nothing was done: the conversation is no longer on
 *   screen, or the request was not valid.
 */
export const AddConversationPeopleOutcome = Schema.Literals([
  "opened",
  "needs-history-choice",
  "refused",
  "not-on-screen",
]);

export type AddConversationPeopleOutcome = typeof AddConversationPeopleOutcome.Type;

/** The main process's answer to adding people: what became of it, and the view after it. */
export const AddConversationPeopleAnswer = Schema.Struct({
  outcome: AddConversationPeopleOutcome,
  view: ChannelsView,
});

export type AddConversationPeopleAnswer = typeof AddConversationPeopleAnswer.Type;
export type AddConversationPeopleAnswerEncoded = typeof AddConversationPeopleAnswer.Encoded;

/**
 * Whether adding people copies the history (`shared`), starts without it
 * (`none`), or, with `null`, only finds out whether that conversation
 * exists (see `AddConversationPeopleOutcome`).
 */
export const AddConversationPeopleHistory = Schema.NullOr(ConversationHistory);

export type AddConversationPeopleHistory = typeof AddConversationPeopleHistory.Type;
