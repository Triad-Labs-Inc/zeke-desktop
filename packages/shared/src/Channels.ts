import { Schema } from "effect";
import {
  channelDescriptionMaxLength,
  channelNameMaxLength,
  channelNamePattern,
} from "./channelNames.ts";
import { slackHistoryFailures, slackHistoryWaitings } from "./slackHistoryFailures.ts";
import { slackSharedInviteStatuses } from "./slackSharedChannels.ts";
import { RetentionChoice, WorkspaceRole, workspacePath } from "./Workspaces.ts";

/**
 * The server paths for a workspace's channels. Each value is
 * percent-encoded into its own segment, as in `workspacePath`.
 *
 * `GET` lists the channels the signed-in person is in, `POST` creates one.
 */
export const workspaceChannelsPath = (workspaceId: string) =>
  `${workspacePath(workspaceId)}/channels`;

/** `GET` lists the workspace's public channels, to browse and join. Not for guests. */
export const publicChannelsPath = (workspaceId: string) =>
  `${workspacePath(workspaceId)}/public-channels`;

/** One channel: `PATCH` renames it. */
export const channelPath = (workspaceId: string, channelId: string) =>
  `${workspaceChannelsPath(workspaceId)}/${encodeURIComponent(channelId)}`;

/**
 * A channel's description: `PUT` with {@link SetChannelDescriptionRequest},
 * answered with the changed `Channel`. Whoever runs the channel may
 * (`canEditChannelDescription`), never in an archived one.
 */
export const channelDescriptionPath = (workspaceId: string, channelId: string) =>
  `${channelPath(workspaceId, channelId)}/description`;

/**
 * Whether a channel is archived: `PUT` with {@link SetChannelArchivedRequest},
 * answered with the changed `Channel` (`canArchiveChannel`,
 * `canUnarchiveChannel`). "general" is never archived.
 */
export const channelArchivePath = (workspaceId: string, channelId: string) =>
  `${channelPath(workspaceId, channelId)}/archive`;

/** Where the signed-in person joins a public channel: `POST`. */
export const joinChannelPath = (workspaceId: string, channelId: string) =>
  `${channelPath(workspaceId, channelId)}/join`;

/** Where the signed-in person leaves a channel: `POST`. */
export const leaveChannelPath = (workspaceId: string, channelId: string) =>
  `${channelPath(workspaceId, channelId)}/leave`;

/**
 * The signed-in person's star on a channel or conversation: `PUT` with
 * {@link SetChannelFavoriteRequest}, answered with {@link ChannelFavoriteSaved}.
 * Only someone in it may (403 `WorkspaceActionNotAllowed` otherwise). Their
 * own other computers then load their channels again.
 */
export const channelFavoritePath = (workspaceId: string, channelId: string) =>
  `${channelPath(workspaceId, channelId)}/favorite`;

/** The people in a channel: `GET` lists them, `POST` adds one. */
export const channelMembersPath = (workspaceId: string, channelId: string) =>
  `${channelPath(workspaceId, channelId)}/members`;

/**
 * Unmatched Slack-only people mentionable in a Slack-linked channel matching
 * `query`: `GET` returns {@link ChannelSlackPeopleList}.
 */
export const channelSlackPeoplePath = (workspaceId: string, channelId: string, query: string) =>
  `${channelPath(workspaceId, channelId)}/slack-people?query=${encodeURIComponent(query)}`;

/** The companies that share the channel through Slack: `GET` returns {@link ChannelCompanies}. */
export const channelCompaniesPath = (workspaceId: string, channelId: string) =>
  `${channelPath(workspaceId, channelId)}/companies`;

/** One person in a channel: `DELETE` removes them from it. */
export const channelMemberPath = (workspaceId: string, channelId: string, userId: string) =>
  `${channelMembersPath(workspaceId, channelId)}/${encodeURIComponent(userId)}`;

/** A channel id: a UUID, in lower or upper case hex. */
export const ChannelId = Schema.String.check(Schema.isUUID());

export type ChannelId = typeof ChannelId.Type;

/**
 * A channel name: see `channelNames.ts` for the rule. Nothing is trimmed or
 * lowercased; any other shape is refused.
 */
export const ChannelName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(channelNameMaxLength),
  Schema.isPattern(channelNamePattern),
);

/**
 * A channel description as people type it. Decoding trims the spaces
 * around it, then allows up to {@link channelDescriptionMaxLength}
 * characters; the server saves a blank one as none
 * (`normalizeChannelDescription`).
 */
export const ChannelDescription = Schema.Trim.check(
  Schema.isMaxLength(channelDescriptionMaxLength),
  // Postgres cannot store a NUL.
  Schema.makeFilter((value: string) => (value.includes("\u0000") ? "No NUL." : undefined)),
);

/**
 * Who can find a channel. Anyone in the workspace but a guest can see,
 * browse and join a public channel; a private channel is seen only by the
 * people in it. It is fixed when the channel is created.
 * The same list as `channelVisibilities` and the `channels` CHECK in
 * `packages/db/src/schema.ts`; change all three together.
 */
export const ChannelVisibility = Schema.Literals(["public", "private"]);

export type ChannelVisibility = typeof ChannelVisibility.Type;

/**
 * What a channel row is: a named `channel`, or a `conversation` (direct
 * messages), which has no name and a fixed set of people. A conversation
 * runs on the same channel and message machinery, so sending, history and
 * live notices work the same for both. The same list as `channelKinds` and
 * the `channels` CHECK in `packages/db/src/schema.ts`; change all three
 * together.
 */
export const ChannelKind = Schema.Literals(["channel", "conversation"]);

export type ChannelKind = typeof ChannelKind.Type;

/** Why a Slack history copy stopped before it was done (`slackHistoryFailures.ts` says each). */
export const SlackHistoryFailure = Schema.Literals(slackHistoryFailures);

export type SlackHistoryFailure = typeof SlackHistoryFailure.Type;

/**
 * How a linked channel's Slack history copy stands (`historyBand.ts` in
 * `@zeke/db`): `copying` until it is `done`, or `failed` with why
 * (`failure`, optional so an answer from a server before it still reads).
 * `percent` is the share of the time back to where the copy stops that is
 * copied, 0 to 100: Slack never says how many messages a channel has.
 * `since` is when the oldest message copied so far was sent, `null`
 * before the first.
 */
export const SlackHistory = Schema.Struct({
  state: Schema.Literals(["copying", "done", "failed"]),
  percent: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100)),
  since: Schema.NullOr(Schema.String),
  failure: Schema.optionalKey(SlackHistoryFailure),
  /**
   * Why a copy still `copying` is not moving now (Slack asked it to wait,
   * nobody can read the channel, the channel is archived): it goes on by
   * itself. Optional, so an answer from a server before it still reads.
   */
  waiting: Schema.optionalKey(Schema.Literals(slackHistoryWaitings)),
});

export type SlackHistory = typeof SlackHistory.Type;

/**
 * Latest Slack Connect external invite sent from Zeke for a linked channel:
 * `pending` while waiting for `recipientEmail` to accept, `accepted` once
 * accepted or shared, or `declined` if the recipient organization declined.
 * Timestamps are ISO 8601 strings; Slack's own invite id is never exposed.
 */
export const SlackSharedInvite = Schema.Struct({
  recipientEmail: Schema.String,
  status: Schema.Literals(slackSharedInviteStatuses),
  createdAt: Schema.String,
  resolvedAt: Schema.NullOr(Schema.String),
});

export type SlackSharedInvite = typeof SlackSharedInvite.Type;

/**
 * A channel as the signed-in person sees it. With their workspace role,
 * these are the inputs the channel functions in `workspacePermissions.ts`
 * need, so the window can choose its buttons from this alone.
 */
export const Channel = Schema.TaggedStruct("Channel", {
  id: ChannelId,
  name: Schema.String,
  visibility: ChannelVisibility,
  /** The workspace's "general" channel, which nobody leaves or renames. */
  isGeneral: Schema.Boolean,
  /** Whether the signed-in person is in it, not only able to see it. */
  isInChannel: Schema.Boolean,
  /** Whether the signed-in person created it. */
  isCreator: Schema.Boolean,
  /** How many people can reach it now: guests whose end date passed are not counted. */
  memberCount: Schema.Int,
  /**
   * Whether the signed-in person starred it ("Favorites" in the sidebar).
   * Optional, so an answer from a server before it still reads (as not
   * starred), and an app before it ignores it.
   */
  isFavorite: Schema.optionalKey(Schema.Boolean),
  /**
   * The Slack channel it is synced with, or `null` for none: the window
   * shows Slack's mark after its name. Optional, so an answer from a
   * server before it still reads, and an app before it ignores it.
   */
  slack: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        channelName: Schema.String,
        /**
         * Whether the Slack channel is shared with another company (Slack
         * Connect): the sidebar lists it under "Shared channels". Missing
         * (from a server before it) reads as not shared.
         */
        shared: Schema.optionalKey(Schema.Boolean),
        /** How its Slack history copy stands; missing (or `null`) for none, and from a server before it. */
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
         * or `null` when none exists. Optional, so an answer from a server
         * before it still reads.
         */
        sharedInvite: Schema.optionalKey(Schema.NullOr(SlackSharedInvite)),
      }),
    ),
  ),
  /**
   * How long it keeps messages (`messageRetention.ts`): `own` is its own
   * choice, set by an owner or admin, or `null` while it follows the
   * workspace; `keep` is what it keeps, its own choice or the workspace's.
   * Optional, so an answer from a server before it still reads, and an app
   * before it ignores it.
   */
  messageRetention: Schema.optionalKey(
    Schema.Struct({
      own: Schema.NullOr(RetentionChoice),
      keep: RetentionChoice,
    }),
  ),
  /**
   * What it is for, in a line, or `null` for none. Optional, like the
   * fields below, so an answer from a server before it still reads, and an
   * app before it ignores it.
   */
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /**
   * When it was archived, or `null` while it is active. Nobody joins an
   * archived channel; Browse channels lists it under Archived.
   */
  archivedAt: Schema.optionalKey(Schema.NullOr(Schema.DateTimeUtcFromString)),
  /** When it was created. */
  createdAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  /** The name of who created it, or `null` once their account is gone. Never their id or email. */
  createdByName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /**
   * How many of its messages are pinned and shown (`Pins.ts`: not deleted,
   * not past what it keeps). Optional, so an answer from a server before
   * pins still reads (as none), and an app before it ignores it.
   */
  pinnedCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});

export type Channel = typeof Channel.Type;

/**
 * One person of a conversation, with the name and picture their account has
 * now. `isInWorkspace` is `false` once they left or were removed from the
 * workspace (or their guest access ended): they stay in the conversation's
 * people, so the others still see who it was with.
 */
export const ConversationPerson = Schema.Struct({
  userId: Schema.String,
  name: Schema.String,
  image: Schema.NullOr(Schema.String),
  isInWorkspace: Schema.Boolean,
});

export type ConversationPerson = typeof ConversationPerson.Type;

/**
 * One person of a conversation who is only in Slack (a teammate who has not
 * joined Zeke, or an external Slack Connect contact). Never invited or made
 * a workspace member.
 */
export const ConversationSlackPerson = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  external: Schema.Boolean,
  company: Schema.NullOr(Schema.String),
  /** Whether Zeke has a Slack picture for them; omitted when false or from older servers. */
  hasPicture: Schema.optionalKey(Schema.Boolean),
  /**
   * `true` when this Slack account is deactivated, forgotten, non-person, or
   * lacks a Slack user id: still kept on conversation details and existing
   * mentions, but omitted from new `@` mention pickers.
   */
  inactive: Schema.optionalKey(Schema.Literal(true)),
});

export type ConversationSlackPerson = typeof ConversationSlackPerson.Type;

/**
 * Active Slack DM sync metadata for a conversation, when synced with a Slack
 * direct message (`im`) or group DM (`mpim`). Optional on `Conversation` so
 * older servers and caches still decode cleanly.
 */
export const ConversationSlack = Schema.Struct({
  kind: Schema.Literals(["im", "mpim"]),
  external: Schema.Boolean,
  broughtInByUserId: Schema.NullOr(Schema.String),
  broughtInByName: Schema.NullOr(Schema.String),
  linkedAt: Schema.DateTimeUtcFromString,
  history: Schema.optionalKey(Schema.NullOr(SlackHistory)),
  /** Whether Zeke replies mirror out to Slack (false for all-Zeke DMs with a non-syncing member). */
  outbound: Schema.optionalKey(Schema.Boolean),
  /** Whether the signed-in member actively syncs this DM and can stop syncing it. */
  canStop: Schema.optionalKey(Schema.Literal(true)),
});

export type ConversationSlack = typeof ConversationSlack.Type;

/**
 * A conversation's last entry as the DMs list shows it
 * (`conversationPreviews.ts` says the words): the newest message of its
 * main list that pages show, sent within what the workspace keeps now
 * (by Postgres' clock), so an expired message never shows here.
 *
 * - `kind`: `message` (`text` is its words, plain), `file` (files and no
 *   words: "Shared a file"), or `deleted` ("Message deleted"; a deleted
 *   message's words are never sent).
 * - `authorName`: who sent it, a Zeke person's name or someone only in
 *   Slack's; `null` when unknown (a deleted account).
 * - `isSelf`: the signed-in person sent it ("You: …").
 */
export const ConversationLastEntryPreview = Schema.Struct({
  kind: Schema.Literals(["message", "file", "deleted"]),
  text: Schema.String,
  authorName: Schema.NullOr(Schema.String),
  isSelf: Schema.Boolean,
});

export type ConversationLastEntryPreview = typeof ConversationLastEntryPreview.Type;

/**
 * A conversation as one of its people sees it. `people` is all of them, the
 * signed-in person included, so a person's notes (their conversation with
 * only themselves) has exactly one. Its id is a channel id: its messages
 * are read and sent with the channel message paths.
 */
export const Conversation = Schema.TaggedStruct("Conversation", {
  id: ChannelId,
  people: Schema.Array(ConversationPerson),
  /** Slack-only participants (teammates not in Zeke and external Slack Connect contacts), by name. */
  slackPeople: Schema.optionalKey(Schema.Array(ConversationSlackPerson)),
  /** Active Slack DM sync metadata, or `null` for a plain Zeke conversation. */
  slack: Schema.optionalKey(Schema.NullOr(ConversationSlack)),
  /** Whether the signed-in member personally stopped Slack sync for this DM and can resume it. */
  slackStopped: Schema.optionalKey(Schema.Literal(true)),
  /** When its newest entry was saved, or `null` while it has none. */
  lastEntryAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  /**
   * Whether it is the signed-in person's notes. The server decides it from
   * the set of people the conversation was made for, never from how many
   * `people` it lists: a one-to-one whose other account was deleted lists
   * one person and is still not notes.
   */
  isNotes: Schema.Boolean,
  /** Whether the signed-in person starred it; optional like `Channel.isFavorite`. */
  isFavorite: Schema.optionalKey(Schema.Boolean),
  /**
   * Its last entry for the DMs list, `null` while it has none the person
   * can read. Optional, so an answer from a server before it still reads
   * (as no preview), and an app before it ignores it.
   */
  lastEntryPreview: Schema.optionalKey(Schema.NullOr(ConversationLastEntryPreview)),
  /** As `Channel.pinnedCount`; optional for the same reasons. */
  pinnedCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});

export type Conversation = typeof Conversation.Type;

/**
 * `GET /api/workspaces/<id>/channels`: the channels the signed-in person is
 * in, "general" first, then by name, and the conversations in their list:
 * their notes first, then by newest entry. Joining and leaving a channel
 * answer the same after the change.
 *
 * A conversation shows in the list when it is the person's notes, or when
 * it has an entry newer than the person last hid it (one someone else
 * opened shows with its first message). Whoever starts or opens one sees
 * it at once, even while it is empty.
 *
 * `unlistedConversationIds` are the conversations with an entry that the
 * person can reach now and the list leaves out (in practice, the ones they
 * hid): out of the list, but not lost, so the desktop app keeps their
 * unsent messages waiting, and sending one brings the conversation back.
 * An empty one is never named, so this stays as bounded as the list.
 *
 * `hiddenConversations` are those same conversations in full, by newest
 * entry, for the DMs list, which shows every conversation the person can
 * reach: opening one there reads it without bringing it back to Home
 * (its next message does). Optional, so an answer from a server before it
 * still reads (as none), and an app before it ignores it, never listing
 * a hidden conversation.
 *
 * `agentSendSupported` says that this server keeps which agent sent a message
 * (`SendMessageRequest.sentByAgent`). One from before it drops the name
 * without a word, so an app must not let an agent send when it is missing.
 */
export const ChannelList = Schema.TaggedStruct("ChannelList", {
  channels: Schema.Array(Channel),
  conversations: Schema.Array(Conversation),
  unlistedConversationIds: Schema.Array(ChannelId),
  hiddenConversations: Schema.optionalKey(Schema.Array(Conversation)),
  agentSendSupported: Schema.optionalKey(Schema.Boolean),
});

export type ChannelList = typeof ChannelList.Type;

/**
 * `GET /api/workspaces/<id>/public-channels`: every public channel, by
 * name, whether the person is in it or not. Its own Schema, without
 * conversations, so browsing can never carry one.
 */
export const PublicChannelList = Schema.TaggedStruct("PublicChannelList", {
  channels: Schema.Array(Channel),
});

export type PublicChannelList = typeof PublicChannelList.Type;

/**
 * A person in a channel. `role` is their role in the workspace. Guests
 * whose end date has passed are left out: they cannot reach the channel.
 */
export const ChannelMember = Schema.TaggedStruct("ChannelMember", {
  userId: Schema.String,
  name: Schema.String,
  email: Schema.String,
  image: Schema.NullOr(Schema.String),
  role: WorkspaceRole,
  /** When they joined this channel. */
  joinedAt: Schema.DateTimeUtcFromString,
});

export type ChannelMember = typeof ChannelMember.Type;

/**
 * An unmatched person who is only in Slack and may be mentioned in a
 * Slack-linked channel (`ChannelMemberList.slackPeople`): people who posted
 * or were mentioned in this channel (`inChannel: true`) and, for non-guests,
 * unmatched teammates from the connected Slack workspace (`inChannel: false`).
 */
export const ChannelSlackPerson = Schema.Struct({
  ...ConversationSlackPerson.fields,
  inChannel: Schema.Boolean,
});

export type ChannelSlackPerson = typeof ChannelSlackPerson.Type;

/** `GET /api/workspaces/<id>/channels/<channelId>/members`, by when they joined. */
export const ChannelMemberList = Schema.TaggedStruct("ChannelMemberList", {
  members: Schema.Array(ChannelMember),
  /**
   * Unmatched Slack-only people mentionable in a Slack-linked channel.
   * Optional so older desktop clients ignore it and responses from older
   * servers or unlinked channels decode without it.
   */
  slackPeople: Schema.optionalKey(Schema.Array(ChannelSlackPerson)),
  /**
   * `true` when additional Slack-only people exist beyond the initial page cap,
   * signaling the desktop mention picker to query {@link channelSlackPeoplePath}
   * as the user types.
   */
  slackPeopleHasMore: Schema.optionalKey(Schema.Literal(true)),
});

export type ChannelMemberList = typeof ChannelMemberList.Type;

/** `GET /api/workspaces/<id>/channels/<channelId>/slack-people?query=...`. */
export const ChannelSlackPeopleList = Schema.TaggedStruct("ChannelSlackPeopleList", {
  slackPeople: Schema.Array(ChannelSlackPerson),
});

export type ChannelSlackPeopleList = typeof ChannelSlackPeopleList.Type;

/**
 * `GET /api/workspaces/<id>/channels/<channelId>/companies`: which other companies read a channel
 * shared through Slack (Slack Connect), as far as Zeke knows. Slack does not say who joined until
 * someone from there is seen, so the names are never proof that nobody else reads it.
 */
export const ChannelCompanies = Schema.TaggedStruct("ChannelCompanies", {
  companies: Schema.Array(Schema.String),
  /** Whether there is another one that nothing names. */
  hasUnnamed: Schema.Boolean,
  /** When Slack last said that a company joined or left; `null` when it never did. */
  sharedChangedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
});

export type ChannelCompanies = typeof ChannelCompanies.Type;

/** The JSON body of `POST /api/workspaces/<id>/channels`. */
export const CreateChannelRequest = Schema.Struct({
  name: ChannelName,
  visibility: ChannelVisibility,
  /** Optional, so an app before it still creates channels; blank is saved as none. */
  description: Schema.optionalKey(Schema.NullOr(ChannelDescription)),
});

export type CreateChannelRequest = typeof CreateChannelRequest.Type;

/** The JSON body of `PATCH /api/workspaces/<id>/channels/<channelId>`. */
export const RenameChannelRequest = Schema.Struct({ name: ChannelName });

export type RenameChannelRequest = typeof RenameChannelRequest.Type;

/**
 * The JSON body of `PUT …/channels/<channelId>/description`: the new
 * description, trimmed, blank or `null` for none.
 */
export const SetChannelDescriptionRequest = Schema.Struct({
  description: Schema.NullOr(ChannelDescription),
});

export type SetChannelDescriptionRequest = typeof SetChannelDescriptionRequest.Type;

/** The JSON body of `PUT …/channels/<channelId>/archive`. */
export const SetChannelArchivedRequest = Schema.Struct({ archived: Schema.Boolean });

export type SetChannelArchivedRequest = typeof SetChannelArchivedRequest.Type;

/** The JSON body of `PUT …/channels/<channelId>/favorite`. Other fields are ignored. */
export const SetChannelFavoriteRequest = Schema.Struct({ favorite: Schema.Boolean });

export type SetChannelFavoriteRequest = typeof SetChannelFavoriteRequest.Type;

/** The answer to starring or unstarring: whether it is starred now. */
export const ChannelFavoriteSaved = Schema.TaggedStruct("ChannelFavoriteSaved", {
  channelId: ChannelId,
  favorite: Schema.Boolean,
});

export type ChannelFavoriteSaved = typeof ChannelFavoriteSaved.Type;

/** The JSON body of `POST /api/workspaces/<id>/channels/<channelId>/members`. */
export const AddChannelMemberRequest = Schema.Struct({
  userId: Schema.String.check(Schema.isMinLength(1)),
});

export type AddChannelMemberRequest = typeof AddChannelMemberRequest.Type;

/**
 * The channel does not exist, or the signed-in person may not see it: a
 * private channel they are not in, any channel for a guest who was not
 * added to it, or a channel of another workspace. The server answers 404
 * with one body in every case, so nobody learns which private channels
 * exist, owners and admins included.
 */
export class ChannelNotFound extends Schema.TaggedError<
  ChannelNotFound,
  { readonly brand: unique symbol }
>()("ChannelNotFound", { message: Schema.String }) {}

/**
 * Another channel of the workspace already has this name. The server
 * answers 409. A private channel's name counts too, so this does tell
 * someone that a channel with that name exists.
 */
export class ChannelNameTaken extends Schema.TaggedError<
  ChannelNameTaken,
  { readonly brand: unique symbol }
>()("ChannelNameTaken", { message: Schema.String }) {}

/**
 * A new message in a one-to-one whose other person is no longer an active
 * member of the workspace. The server answers 403, a tag of its own so the
 * desktop app tells it from "join this channel" by the answer alone. It
 * says only what the conversation already shows: that person is listed as
 * no longer in the workspace.
 */
export class ConversationPersonGone extends Schema.TaggedError<
  ConversationPersonGone,
  { readonly brand: unique symbol }
>()("ConversationPersonGone", { message: Schema.String }) {}

/**
 * A message write in an archived channel (post, edit, or reaction). The
 * server answers 403, a tag of its own so the desktop app tells it from
 * "join this channel" (`WorkspaceActionNotAllowed`) by the answer alone.
 */
export class ChannelArchived extends Schema.TaggedError<
  ChannelArchived,
  { readonly brand: unique symbol }
>()("ChannelArchived", { message: Schema.String }) {}
