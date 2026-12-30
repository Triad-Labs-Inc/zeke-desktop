import { Option, Schema } from "effect";
import { ChannelId } from "./Channels.ts";
import { channelUnreadPositionFields, MessageDraftId, MessageId, ShownEmoji } from "./Messages.ts";
import { ChannelNotify } from "./NotificationSettings.ts";
import { workspacePath } from "./Workspaces.ts";

/**
 * Live delivery: the WebSocket each desktop app holds open to a workspace,
 * and what travels on it.
 *
 * The connection carries short notices only, never a message's text: "the
 * channel is now at sequence N", "your channel list changed", who is online
 * and who is typing. The app then reads through the ordinary routes
 * (`messagesAfterPath`, `workspaceChannelsPath`, `workspaceMembersPath`), so
 * every read still passes the server's checks against Postgres. A notice
 * can arrive late, out of order, twice, or not at all: the app compares
 * before it fetches, and catches up on reconnect, on focus and after a
 * check, so a lost notice heals by itself.
 *
 * The server writes notices and decodes the app's messages with the
 * Schemas here; the app does the reverse. Kinds will be added: an app reads
 * notices with {@link readLiveNotice}, which ignores a kind it does not
 * know, and the server ignores a client message of a kind it does not know.
 */

/**
 * The version of this protocol, sent in the first notice ({@link LiveHello}).
 * Adding a notice kind or a field does not change it, since older apps
 * ignore what they do not know. It changes only for a change an older app
 * would misread.
 */
export const liveProtocolVersion = 1;

/**
 * The WebSocket route of a workspace: `GET` with `Upgrade: websocket` and
 * the session token in the `Authorization: Bearer` header, never in the
 * URL. Build the full address with {@link liveSocketUrl}.
 */
export const liveSocketPath = (workspaceId: string) => `${workspacePath(workspaceId)}/live`;

/**
 * `POST`, with `content-type: application/json` and no body: the server
 * reads the person's channels and role from Postgres again and hands them to
 * the workspace's room, which marks the connections opened with this
 * session as checked. Answers {@link LiveChecked}. Call it every
 * {@link liveCheckIntervalSeconds} while connected: the room closes a
 * connection not checked for {@link liveCheckDeadlineSeconds} with
 * {@link liveCloseCodes}`.checkAgain`.
 */
export const liveCheckPath = (workspaceId: string) => `${liveSocketPath(workspaceId)}/check`;

/**
 * The WebSocket address of a workspace on the server at `serverOrigin` (an
 * origin like `http://localhost:1337` or `https://example.com`): the same
 * host, with `ws:` for `http:` and `wss:` for `https:`.
 */
export const liveSocketUrl = (serverOrigin: string, workspaceId: string) => {
  const url = new URL(liveSocketPath(workspaceId), serverOrigin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
};

/**
 * The heartbeat. Send the text `ping` (not JSON) every
 * {@link liveHeartbeatSeconds}; the runtime answers `pong` without waking
 * the room, so it costs nothing while the workspace is idle. The room
 * notes when each connection last pinged, and closes one that has been
 * silent for several heartbeats with `liveCloseCodes.checkAgain`: that is
 * how an app that went to sleep stops showing as online.
 */
export const livePing = "ping";

/** How often a connected app sends {@link livePing}. */
export const liveHeartbeatSeconds = 30;

/** The runtime's answer to {@link livePing}. */
export const livePong = "pong";

/** How often a connected app calls {@link liveCheckPath}. */
export const liveCheckIntervalSeconds = 10 * 60;

/**
 * How long the room keeps a connection after its last check: at the
 * WebSocket's start, or the last {@link liveCheckPath} with the same
 * session. Past it the room closes the connection with
 * `liveCloseCodes.checkAgain`. This bounds how stale the room's view of who
 * may hear what can get, even if a message from the server to the room is
 * lost, and it is how a connection whose app died without closing goes away.
 */
export const liveCheckDeadlineSeconds = 15 * 60;

/** The most bytes one message from the app may have. A longer one closes the connection. */
export const liveClientMessageMaxBytes = 1024;

/**
 * The most messages an app may send in any {@link liveClientMessageWindowSeconds}
 * (`ping` is answered by the runtime and not counted). One more closes the
 * connection with `liveCloseCodes.policyViolation`.
 */
export const liveClientMessageLimit = 40;

/** The window {@link liveClientMessageLimit} counts in. */
export const liveClientMessageWindowSeconds = 10;

/**
 * The room applies at most one {@link LiveActive} or {@link LiveAway}, and at
 * most one {@link LiveViewing}, per connection in this time, and ignores
 * the others, so one app cannot make the room tell everyone about a
 * flood of changes. An app sends each of the two at most once per this
 * time plus a margin for the network, and once that has passed it sends
 * its current state if it changed meanwhile, so the room ends up right.
 */
export const liveStateChangeIntervalSeconds = 2;

/**
 * While the person types, the app sends `{ typing: true }` for the channel
 * at most this often. The room forwards at most one every two seconds per
 * connection and channel anyway, and a `{ typing: false }` only after a
 * forwarded `{ typing: true }`.
 */
export const liveTypingRepeatSeconds = 3;

/**
 * An app shows someone as typing until it gets `typing: false` from them
 * or this long passes without a new `typing: true`.
 */
export const liveTypingExpirySeconds = 6;

/**
 * After this long without the person using the app, it sends
 * {@link LiveAway}; when they use it again, {@link LiveActive}.
 */
export const liveAwayAfterSeconds = 5 * 60;

/**
 * The close codes the room uses, and what the app does on each:
 *
 * - `accessEnded`: the person left or was removed from the workspace, or
 *   their guest access ended. Load the workspaces again (the workspace is
 *   gone from them) and do not reconnect to it.
 * - `checkAgain`: the connection was not checked in time
 *   ({@link liveCheckDeadlineSeconds}). Reconnect; connecting checks again.
 *   The room also uses it for a connection that stopped pinging
 *   ({@link livePing}): an app that hears it was alive after all.
 * - `sessionEnded`: the session was signed out or expired. Check the
 *   account (`/api/me`) before anything else.
 * - `tooManyConnections`: the person opened more connections to this
 *   workspace than the room keeps, and this one had to make room. Do not
 *   reconnect by itself: two healthy apps would push each other out in a
 *   loop. Try again only when the person comes back to the app (the
 *   window gets focus).
 * - `policyViolation` (1008, the WebSocket standard's): the app sent a
 *   message that is too long, binary, not JSON, or too many messages.
 *   Reconnect after a pause; it is a bug in the app.
 *
 * Any other close (a deploy, a network change: 1001, 1006) means
 * reconnect with backoff.
 */
export const liveCloseCodes = {
  accessEnded: 4001,
  checkAgain: 4002,
  sessionEnded: 4003,
  tooManyConnections: 4004,
  policyViolation: 1008,
} as const;

/** A person's presence, as the room tells it. `offline`: no connection open. */
export const LivePresence = Schema.Literals(["online", "away", "offline"]);

export type LivePresence = typeof LivePresence.Type;

/** One person in {@link LiveHello}: someone with a connection open. */
export const LivePersonPresence = Schema.Struct({
  userId: Schema.String,
  presence: LivePresence,
});

export type LivePersonPresence = typeof LivePersonPresence.Type;

/**
 * How many people have one document of a Space open now: a head count,
 * one per person however many windows they have it open in.
 */
export const LiveSpaceDocCount = Schema.Struct({
  spaceId: Schema.String,
  docId: Schema.String,
  count: Schema.Int,
});

export type LiveSpaceDocCount = typeof LiveSpaceDocCount.Type;

/**
 * The first notice on every connection, and sent again after every passed
 * {@link liveCheckPath} to the connections of the checked session.
 * `people` is everyone the person may see who has a connection open,
 * themselves included; anyone missing is offline. It replaces whatever the
 * app knew, so a lost {@link LivePresenceNotice} is put right by the next
 * one. Changes in between arrive as {@link LivePresenceNotice}.
 */
export const LiveHello = Schema.TaggedStruct("Hello", {
  protocolVersion: Schema.Int,
  people: Schema.Array(LivePersonPresence),
  /**
   * The documents of the person's Spaces that people have open now, as
   * {@link LiveSpaceDocHereNow} would say each. Like `people`, it replaces
   * whatever the app knew. Missing from a server from before it: none.
   */
  hereNow: Schema.optionalKey(Schema.Array(LiveSpaceDocCount)),
});

export type LiveHello = typeof LiveHello.Type;

/**
 * Who a message counts as a mention for, in {@link LiveChannelMessage}:
 * the people mentioned by name, and whether everyone in the channel, or
 * everyone online in it, was.
 */
export const LiveMentionNotice = Schema.Struct({
  userIds: Schema.Array(Schema.String),
  channel: Schema.Boolean,
  here: Schema.Boolean,
});

export type LiveMentionNotice = typeof LiveMentionNotice.Type;

/**
 * A channel has a new message: its latest sequence is now at least
 * `sequence`. If that is past the last message the app holds, read
 * `messagesAfterPath` from there. Sent to the people in the channel, and,
 * for a public channel, to anyone but a guest whose app says it is viewing
 * it ({@link LiveViewing}).
 *
 * For a message someone sent, the notice also says who wrote it
 * (`authorUserId`, `null` for an account that is gone) and whether it shows
 * in the main list (`inMainList`: not a plain reply), so the app can count
 * it as unread in a channel it does not have on screen without asking for
 * it. A notice without them, as for a history line, never counts as
 * unread. Apps from before these fields ignore them.
 *
 * `mentions`, for a message that counts as a mention for someone (a
 * `message_mentions` row in `@zeke/db`), says for whom: the people
 * mentioned by name who got one (`userIds`), whether everyone in the
 * channel did (`channel`, for `<!channel>`), and whether the people online
 * did (`here`, for `<!here>`): an app cannot know whether its person was
 * online then, so it asks for `channel-sequences` again. Missing when the
 * message mentions nobody. Never any text.
 *
 * `position` is the channel's largest position (`messagesByPositionPath`)
 * as the write left it, beside its latest `sequence`: an app that pages
 * by position reads after what it holds up to there. Missing from a
 * Worker from before positions; an app that pages by position then checks
 * for newer messages.
 */
export const LiveChannelMessage = Schema.TaggedStruct("ChannelMessage", {
  channelId: ChannelId,
  sequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  position: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  authorUserId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  inMainList: Schema.optionalKey(Schema.Boolean),
  /** True for any thread reply, including one also sent to the channel ("Also send to"). */
  isReply: Schema.optionalKey(Schema.Boolean),
  mentions: Schema.optionalKey(LiveMentionNotice),
});

export type LiveChannelMessage = typeof LiveChannelMessage.Type;

/**
 * A message an edit newly made count as a mention for someone, in
 * {@link LiveMessagesChanged}: which message, where it sits (`sequence`,
 * to read it with `messagesAfterPath` from `sequence - 1`), who wrote it
 * and whether it shows in the main list, as a {@link LiveChannelMessage}
 * says of a new message, so the app can decide a notification as it does
 * for one.
 */
export const LiveChangedMessage = Schema.Struct({
  messageId: MessageId,
  sequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  authorUserId: Schema.NullOr(Schema.String),
  inMainList: Schema.Boolean,
});

export type LiveChangedMessage = typeof LiveChangedMessage.Type;

/**
 * Messages a channel already had changed (an edit or a delete): the channel's
 * latest change is now at least `change`. If that is past the latest
 * change the app knows, read `messagesChangedAfterPath` from there. Sent
 * to exactly the people a {@link LiveChannelMessage} of the channel would
 * reach. Never any text.
 *
 * For a change that newly made a message count as a mention for someone
 * (a new `message_mentions` row in `@zeke/db`), `mentions` says for whom,
 * as in {@link LiveChannelMessage}: only the rows the change added, so a
 * person named before and after it is not in it; `message` says which
 * message. Both are missing otherwise. `channel` or `here` here also
 * reach people who kept a row from before the change, so the app
 * notifies the reader only when the message it reads has `mentionChange`
 * equal to `change`: the reader's row was added by this very change.
 * `mentionsRemoved` is `true` when the change took a mention away from
 * someone, so a mention count may have dropped: ask for
 * `channel-sequences` again. A new mention of a message the person has
 * already read past counts in no mention count either, so ask for those
 * counts again rather than adding one.
 *
 * `countsChanged` is `true` when the change may have changed someone's
 * unread or mention count in ways only the server can count again (a
 * delete of a main-list message, or of one that counted as a mention):
 * ask for `channel-sequences` again. A delete that took a mention away
 * sets `mentionsRemoved` too, so an app that knows only that field still
 * asks for the mention counts. Missing otherwise. With it goes
 * `deletedSequence`, the deleted message's sequence: an app whose read
 * position is at or past it need not ask, since a message read past counts
 * in neither count. A sequence names no person and holds no text, and
 * everyone who hears the channel reads its sequences. An app that does not
 * know the field asks, as before.
 *
 * `reactionOnly` is `true` when the change is a reaction added or taken
 * back, and nothing else: it changes no text, no count and no mention, so
 * an app may wait a moment before reading it, and read a burst of
 * reactions at once. An edit's or a delete's notice never carries it, and
 * an app that does not know it reads at once, as before.
 *
 * `copied` is `true` when the change is messages the Slack history copy
 * wrote into the channel: new rows, below every live message, each
 * stamped with a change of its own, so the read of changes brings them.
 * An app holding a span of sequences they fall in takes them as late
 * inserts (`messageRuns.ts` in the desktop app), and one holding nothing
 * of the channel loads its newest page. It goes with `countsChanged` and,
 * as `deletedSequence`, the lowest sequence written, since someone whose
 * read position is behind it now has more unread; never a mention. An
 * app that does not know it reads the changes as for an edit.
 */
export const LiveMessagesChanged = Schema.TaggedStruct("MessagesChanged", {
  channelId: ChannelId,
  change: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  message: Schema.optionalKey(LiveChangedMessage),
  mentions: Schema.optionalKey(LiveMentionNotice),
  mentionsRemoved: Schema.optionalKey(Schema.Boolean),
  countsChanged: Schema.optionalKey(Schema.Boolean),
  deletedSequence: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  reactionOnly: Schema.optionalKey(Schema.Boolean),
  copied: Schema.optionalKey(Schema.Boolean),
});

export type LiveMessagesChanged = typeof LiveMessagesChanged.Type;

/**
 * The person's channel list changed: they were added to or removed from a
 * channel, created or joined or left one, or one of their channels was
 * renamed. Load `workspaceChannelsPath` again.
 */
export const LiveChannelsChanged = Schema.TaggedStruct("ChannelsChanged", {});

export type LiveChannelsChanged = typeof LiveChannelsChanged.Type;

/**
 * The workspace's members changed: someone joined, left or was removed, or
 * a role or a guest's end date changed. Load `workspaceMembersPath` again
 * if it is on screen, and the workspaces, since the person's own role may
 * be what changed.
 */
export const LiveMembersChanged = Schema.TaggedStruct("MembersChanged", {});

export type LiveMembersChanged = typeof LiveMembersChanged.Type;

/**
 * Someone else added a reaction to a message the person wrote: `emoji` by
 * `reactorUserId`, on message `messageId` at `sequence` (read it with
 * `messagesAfterPath` from `sequence - 1`), taking the channel's change
 * `change`. Sent only
 * to the connections of the message's author, and only while a
 * {@link LiveMessagesChanged} of the channel would reach them, beside the
 * one everyone hears: nobody else learns who reacted to what from it, and
 * the author may read who reacted anyway. Only for a reaction added (a
 * change): never for one taken back or one the author made. It is a
 * hint for a notification, never a count: an app that does not know it
 * ignores it. Never any text.
 */
export const LiveMessageReacted = Schema.TaggedStruct("MessageReacted", {
  channelId: ChannelId,
  messageId: MessageId,
  sequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  // Loose on read: the Worker may know an emoji newer than this app does.
  emoji: ShownEmoji,
  reactorUserId: Schema.String,
  change: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});

export type LiveMessageReacted = typeof LiveMessageReacted.Type;

/**
 * A change of someone's presence, as {@link LivePresenceNotice} tells it:
 * a {@link LivePresence}, or `hidden` when the person may no longer see
 * them at all (a guest who no longer shares a channel with them). On
 * `hidden`, forget what was known of them and show no dot: "offline" would
 * still say something about someone the person may not see.
 */
export const LivePresenceChange = Schema.Literals(["online", "away", "offline", "hidden"]);

export type LivePresenceChange = typeof LivePresenceChange.Type;

/**
 * Someone the person may see came online, went away or went offline, or
 * is no longer someone they may see (`hidden`). A guest hears only about
 * people who share a channel with them, and hears `hidden` rather than
 * `offline`, so a guest sees dots only for people who are connected.
 */
export const LivePresenceNotice = Schema.TaggedStruct("Presence", {
  userId: Schema.String,
  presence: LivePresenceChange,
});

export type LivePresenceNotice = typeof LivePresenceNotice.Type;

/**
 * Someone in a channel the person is in started or stopped typing there.
 * See {@link liveTypingExpirySeconds}.
 */
export const LiveTypingNotice = Schema.TaggedStruct("Typing", {
  channelId: ChannelId,
  userId: Schema.String,
  typing: Schema.Boolean,
});

export type LiveTypingNotice = typeof LiveTypingNotice.Type;

/**
 * Someone started or stopped typing a reply in the thread of message
 * `parentMessageId` in a channel the person is in. It reaches exactly the
 * people {@link LiveTypingNotice} would, under the same timings. The room
 * does not know messages, so the id is only what the typist's app named:
 * show it only for the thread on screen. A kind of its own, so an app that
 * does not know threads ignores it rather than showing it as typing in
 * the channel.
 */
export const LiveThreadTypingNotice = Schema.TaggedStruct("ThreadTyping", {
  channelId: ChannelId,
  parentMessageId: MessageId,
  userId: Schema.String,
  typing: Schema.Boolean,
});

export type LiveThreadTypingNotice = typeof LiveThreadTypingNotice.Type;

/**
 * The person read a channel on one of their computers: their read position
 * there is now `lastReadSequence` (see `channelReadPath`). Sent only to the
 * person's own connections, so their other computers clear the channel's
 * unread mark too. Read positions only move forward: one older than what
 * the app knows changes nothing.
 */
export const LiveChannelRead = Schema.TaggedStruct("ChannelRead", {
  channelId: ChannelId,
  lastReadSequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export type LiveChannelRead = typeof LiveChannelRead.Type;

/**
 * The person marked a channel unread on one of their computers
 * (`channelUnreadPath`): their read position there is now
 * `lastReadSequence`, which may be behind what the app knows, with the
 * server's counts from it through `latestSequence`. Sent only to the
 * person's own connections, never with a message's text. Unlike
 * {@link LiveChannelRead}, it moves the position back. An app that does
 * not know it ignores it.
 */
export const LiveChannelUnread = Schema.TaggedStruct("ChannelUnread", channelUnreadPositionFields);

export type LiveChannelUnread = typeof LiveChannelUnread.Type;

/**
 * The person opened a thread on one of their computers: their seen
 * position in the thread of `parentMessageId` is now `lastSeenSequence`
 * (see `threadReadPath`). Sent only to the person's own connections, so
 * their other computers stop showing the thread's "New". Seen positions
 * only move forward: one older than what the app knows changes nothing.
 */
export const LiveThreadRead = Schema.TaggedStruct("ThreadRead", {
  channelId: ChannelId,
  parentMessageId: MessageId,
  lastSeenSequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export type LiveThreadRead = typeof LiveThreadRead.Type;

/**
 * The person followed or unfollowed a thread on one of their computers
 * (see `threadFollowPath`): whether they follow the thread of
 * `parentMessageId` now, and their seen position there (0 when not
 * following). Sent only to the person's own connections, so their other
 * computers follow at once. An app that does not know it ignores it.
 */
export const LiveThreadFollow = Schema.TaggedStruct("ThreadFollow", {
  channelId: ChannelId,
  parentMessageId: MessageId,
  following: Schema.Boolean,
  lastSeenSequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export type LiveThreadFollow = typeof LiveThreadFollow.Type;

/**
 * The person saved their account's notification settings on one of their
 * computers (`notificationSettingsPath`): read them again. Sent only to
 * the person's own connections, in every workspace of theirs, so an app
 * connected to several hears it once per workspace. It carries nothing:
 * the settings are read through the ordinary route.
 */
export const LiveNotificationSettingsChanged = Schema.TaggedStruct(
  "NotificationSettingsChanged",
  {},
);

export type LiveNotificationSettingsChanged = typeof LiveNotificationSettingsChanged.Type;

/**
 * The person set their own notification setting for a channel or a
 * conversation on one of their computers (`channelNotifyPath`): it is now
 * `setting`. Sent only to the person's own connections, so their other
 * computers follow at once.
 */
export const LiveChannelNotifyChanged = Schema.TaggedStruct("ChannelNotifyChanged", {
  channelId: ChannelId,
  setting: ChannelNotify,
});

export type LiveChannelNotifyChanged = typeof LiveChannelNotifyChanged.Type;

/**
 * The person marked Inbox items read on one of their computers
 * (`workspaceInboxReadPath`, `workspaceInboxMarkAllReadPath`): read the
 * Inbox again (`workspaceInboxPath`). Sent only to the person's own
 * connections in that workspace. It carries nothing: what is read is
 * read through the ordinary route. An app that does not know it ignores
 * it.
 */
export const LiveInboxChanged = Schema.TaggedStruct("InboxChanged", {});

export type LiveInboxChanged = typeof LiveInboxChanged.Type;

/**
 * The workspace's Slack connection changed (connected, disconnected, a
 * token ended by Slack, a channel linked or read): read it again
 * (`workspaceSlackPath`). Sent to every connection in the workspace. The
 * connection is read through the ordinary route, and an app that does not
 * know it ignores it.
 *
 * `linksChanged` says whether what the channel list says of a channel's
 * link changed too (a link made or turned off, a linked Slack channel
 * renamed or given a new id): only then does the app load its channels
 * again. Missing (an older room or Worker), it is not known, and the app
 * loads them: with an older Worker every `SlackChanged` makes every app
 * load `GET channels` until the Worker is deployed (before this field no
 * `SlackChanged` reloaded the channel list). An older app ignores it.
 */
export const LiveSlackChanged = Schema.TaggedStruct("SlackChanged", {
  linksChanged: Schema.optionalKey(Schema.Boolean),
});

export type LiveSlackChanged = typeof LiveSlackChanged.Type;

/**
 * The workspace's custom emoji changed (one added, removed, or imported
 * from Slack): read the list again (`workspaceEmojiPath`). Sent to every
 * connection in the workspace, guests included; it notifies nobody. An
 * app that does not know it ignores it.
 */
export const LiveCustomEmojiChanged = Schema.TaggedStruct("CustomEmojiChanged", {});

export type LiveCustomEmojiChanged = typeof LiveCustomEmojiChanged.Type;

/**
 * The person's docs or folders changed (a doc created, renamed, moved,
 * shared, unshared or deleted, or a folder changed): read the list again
 * (`workspaceDocsPath`). Sent only to the connections of the people who
 * had or have the doc (for a folder or a Private doc, its owner alone), so
 * it never tells anyone a private doc or folder exists. It says nothing
 * but that. An app that does not know it ignores it.
 */
export const LiveDocsChanged = Schema.TaggedStruct("DocsChanged", {});

export type LiveDocsChanged = typeof LiveDocsChanged.Type;

/**
 * The person's Spaces changed (a Space created, renamed, described or
 * deleted, or its members changed): read the Space list again
 * (`workspaceSpacesPath`) and any Space home on screen. A change of a
 * Space's documents is `DocsChanged` alone. Sent only to the connections
 * of the people who are or were in the Space, never to a workspace owner
 * or admin who is not, so it never tells anyone a Space exists. It says
 * nothing but that. An app that does not know it ignores it.
 */
export const LiveSpacesChanged = Schema.TaggedStruct("SpacesChanged", {});

export type LiveSpacesChanged = typeof LiveSpacesChanged.Type;

/**
 * A doc's comments changed (one added, replied to, resolved or reopened):
 * read them again (`docCommentsPath`). Sent only to the connections of
 * the people who have `comment` or `edit` on the doc now, never to a
 * viewer, who sees no comments. It names the doc and nothing else. An app
 * that does not know it ignores it.
 */
export const LiveDocCommentsChanged = Schema.TaggedStruct("DocCommentsChanged", {
  docId: Schema.String,
});

export type LiveDocCommentsChanged = typeof LiveDocCommentsChanged.Type;

/**
 * An agent changed a Space's doc, or such a change was undone: read the
 * doc's runs again (`docAgentRunsPath`). Sent only to the connections of
 * the people who have the doc now. It names the doc and nothing else. An app
 * that does not know it ignores it.
 */
export const LiveDocAgentRunsChanged = Schema.TaggedStruct("DocAgentRunsChanged", {
  docId: Schema.String,
});

export type LiveDocAgentRunsChanged = typeof LiveDocAgentRunsChanged.Type;

/**
 * The head count of a Space's document changed ("2 here now"); `0` once
 * the last person closed it, or when it left that Space. Sent only to the
 * connections of the Space's members, never to a workspace owner or admin
 * who is not one, so it never tells anyone the document exists. Counts are
 * coalesced in the doc's room, so a burst of joins and leaves arrives as a
 * few notices. Nothing about it is stored: after a reconnect the next
 * `Hello` says the counts anew. An app that does not know it ignores it.
 */
export const LiveSpaceDocHereNow = Schema.TaggedStruct("SpaceDocHereNow", {
  spaceId: Schema.String,
  docId: Schema.String,
  count: Schema.Int,
});

export type LiveSpaceDocHereNow = typeof LiveSpaceDocHereNow.Type;

/**
 * A channel's pins changed (a message pinned or unpinned): its count of
 * shown pins is now `pinnedCount`; read its pins again (`channelPinsPath`)
 * when they are on screen. Sent to the connections a `MessagesChanged` of
 * the channel reaches, by the same test, beside that channel's
 * `MessagesChanged` for the stamped message. It names no message and no
 * person. An app that does not know it ignores it.
 */
export const LivePinsChanged = Schema.TaggedStruct("PinsChanged", {
  channelId: ChannelId,
  pinnedCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export type LivePinsChanged = typeof LivePinsChanged.Type;

/**
 * The person's saved items changed (saved, unsaved, completed, archived,
 * a reminder set), or one of their reminders fired (`remindedItemId`, else
 * `null`): read the list again (`workspaceSavedItemsPath`) and show
 * `dueCount`, the count of due `in_progress` items. Sent only to the
 * person's own connections in that workspace. An app that does not know
 * it ignores it.
 */
export const LiveSavedItemsChanged = Schema.TaggedStruct("SavedItemsChanged", {
  dueCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  remindedItemId: Schema.NullOr(Schema.String),
});

export type LiveSavedItemsChanged = typeof LiveSavedItemsChanged.Type;

/**
 * One of the person's drafts was saved (`updatedAt`, as the save answered
 * it), or sent or deleted (`null`): drop the draft for `null`, and read the
 * drafts again (`workspaceDraftsPath`) for a time the app does not have for
 * it already, as the device that saved it does. Sent only to the person's
 * own connections in that workspace. It holds no text and names no place,
 * since no text ever passes through the room. An app that does not know it
 * ignores it.
 */
export const LiveMessageDraftChanged = Schema.TaggedStruct("MessageDraftChanged", {
  draftId: MessageDraftId,
  updatedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
});

export type LiveMessageDraftChanged = typeof LiveMessageDraftChanged.Type;

/** Every notice the room sends to an app, as JSON text. */
export const LiveNotice = Schema.Union([
  LiveHello,
  LiveChannelMessage,
  LiveMessagesChanged,
  LiveMessageReacted,
  LiveChannelRead,
  LiveChannelUnread,
  LiveThreadRead,
  LiveThreadFollow,
  LiveChannelNotifyChanged,
  LiveNotificationSettingsChanged,
  LiveInboxChanged,
  LiveChannelsChanged,
  LiveMembersChanged,
  LiveSlackChanged,
  LiveCustomEmojiChanged,
  LiveDocsChanged,
  LiveSpacesChanged,
  LiveDocCommentsChanged,
  LiveDocAgentRunsChanged,
  LiveSpaceDocHereNow,
  LivePinsChanged,
  LiveSavedItemsChanged,
  LiveMessageDraftChanged,
  LivePresenceNotice,
  LiveTypingNotice,
  LiveThreadTypingNotice,
]);

export type LiveNotice = typeof LiveNotice.Type;

const decodeLiveNotice = Schema.decodeUnknownOption(LiveNotice);

/** Parses JSON text, or answers `undefined` for text that is not JSON. */
const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/**
 * Reads one text message from the room, for the app. A notice of a kind
 * this version does not know, a known kind it cannot read, and text that
 * is not JSON (`pong` included) are all `undefined`: ignore them. Fields a
 * newer server adds to a known kind are dropped, so they do not break it.
 */
export const readLiveNotice = (text: string): LiveNotice | undefined => {
  const decoded = decodeLiveNotice(parseJson(text));
  return Option.getOrUndefined(decoded);
};

const encodeLiveNotice = Schema.encodeSync(LiveNotice);

/** A notice as the JSON text the room sends. */
export const writeLiveNotice = (notice: LiveNotice) => JSON.stringify(encodeLiveNotice(notice));

/**
 * The person is using the app again (see {@link liveAwayAfterSeconds}).
 * Presence is reported by the app: someone can only misreport their own.
 */
export const LiveActive = Schema.TaggedStruct("Active", {});

export type LiveActive = typeof LiveActive.Type;

/** The person has not used the app for {@link liveAwayAfterSeconds}. */
export const LiveAway = Schema.TaggedStruct("Away", {});

export type LiveAway = typeof LiveAway.Type;

/**
 * The channel the person has on screen, or `null` for none. Send it when
 * it changes. It matters only for a public channel the person is not in:
 * its {@link LiveChannelMessage} notices reach them while they view it.
 */
export const LiveViewing = Schema.TaggedStruct("Viewing", {
  channelId: Schema.NullOr(ChannelId),
});

export type LiveViewing = typeof LiveViewing.Type;

/**
 * The person is typing in a channel, or stopped. The room forwards it only
 * if they are in that channel. See {@link liveTypingRepeatSeconds}.
 */
export const LiveTyping = Schema.TaggedStruct("Typing", {
  channelId: ChannelId,
  typing: Schema.Boolean,
});

export type LiveTyping = typeof LiveTyping.Type;

/**
 * The person is typing a reply in the thread of message `parentMessageId`
 * in a channel, or stopped. The room forwards it as it forwards
 * {@link LiveTyping}, throttled apart for each thread, and it counts
 * toward {@link liveClientMessageLimit} the same way.
 */
export const LiveThreadTyping = Schema.TaggedStruct("ThreadTyping", {
  channelId: ChannelId,
  parentMessageId: MessageId,
  typing: Schema.Boolean,
});

export type LiveThreadTyping = typeof LiveThreadTyping.Type;

/** Every message an app may send to the room, as JSON text. */
export const LiveClientMessage = Schema.Union([
  LiveActive,
  LiveAway,
  LiveViewing,
  LiveTyping,
  LiveThreadTyping,
]);

export type LiveClientMessage = typeof LiveClientMessage.Type;

const encodeLiveClientMessage = Schema.encodeSync(LiveClientMessage);

/** A client message as the JSON text the app sends. */
export const writeLiveClientMessage = (message: LiveClientMessage) =>
  JSON.stringify(encodeLiveClientMessage(message));

const decodeLiveClientMessage = Schema.decodeUnknownOption(LiveClientMessage);

/**
 * How the room reads one text message from an app: `not-json` for text
 * that is not JSON (the room closes the connection), `ignored` for JSON it
 * cannot read as a message it knows (a newer app's kind, or a known kind
 * with wrong fields; the room ignores it), else the message.
 */
export const readLiveClientMessage = (text: string): LiveClientMessage | "not-json" | "ignored" => {
  const json = parseJson(text);
  if (json === undefined) {
    return "not-json";
  }
  const decoded = decodeLiveClientMessage(json);
  return Option.getOrElse(decoded, () => "ignored" as const);
};

/** The answer to {@link liveCheckPath}. */
export const LiveChecked = Schema.TaggedStruct("LiveChecked", {});

export type LiveChecked = typeof LiveChecked.Type;
