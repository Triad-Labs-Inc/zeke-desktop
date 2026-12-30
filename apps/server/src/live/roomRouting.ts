import {
  type LiveClientMessage,
  type LiveNotice,
  type LivePersonPresence,
  type LivePresenceChange,
  liveAwayAfterSeconds,
  liveCheckDeadlineSeconds,
  liveCloseCodes,
  liveHeartbeatSeconds,
  liveProtocolVersion,
} from "@zeke/shared/Server";
import { DateTime, Option, Predicate } from "effect";
import { isTypingMessage, typingNotice } from "./clientMessages.ts";
import {
  decodeStoredEndedSession,
  decodeStoredMember,
  decodeStoredStaleNotes,
  endedSessionKey,
  endedSessionKeyPrefix,
  memberKey,
  memberKeyPrefix,
  type RoomCheck,
  type RoomCommand,
  type RoomConnection,
  type RoomEndedSession,
  type RoomMember,
  type RoomNotesRead,
  type RoomStaleNotes,
  staleNotesKey,
  staleNotesKeyPrefix,
} from "./roomProtocol.ts";
import {
  inSpace,
  type SpaceCountNotice,
  type SpaceDocCounts,
  spaceDocCountHeard,
  spaceDocCountsFor,
  withoutStaleSpaceDocCounts,
} from "./roomSpacePresence.ts";

export type {
  RoomConnection,
  RoomEndedSession,
  RoomMember,
  RoomStaleNotes,
} from "./roomProtocol.ts";

/**
 * The rules of a workspace's room, as pure functions: plain values in,
 * "send these notices to these connections, close these" out. `Room.ts`
 * holds the state, applies what these functions answer, and stores it so it
 * survives hibernation ({@link stateWrites}, {@link rebuildRoom}); these
 * functions never touch Cloudflare, so the tests run them directly. How
 * the room reads an app's raw messages and limits their rate is in
 * `clientMessages.ts`.
 *
 * Every function returns the very same object for anything it did not
 * change: the state itself, a note, a connection, a stale-notes time.
 * {@link stateWrites} compares by identity to decide what to write to
 * storage and to attachments, so a copy of something unchanged costs a
 * write, and a changed thing that keeps its identity would never be saved.
 *
 * What the room knows about a person (a {@link RoomMember}, the "routing
 * note") comes from Postgres through the Worker, and may be up to
 * `liveCheckDeadlineSeconds` stale. It is a routing hint, never an answer
 * about access: notices carry no message text, and the app reads everything
 * through the server's routes, which check Postgres again. So a stale note
 * can leak at most "something happened in channel X", "someone is typing"
 * or "someone is online", and only until the next check. One notice says
 * more: `MessageReacted` tells a message's author who reacted to it, with
 * which emoji, and the message's id, so an author just removed from a
 * private channel whose note is still stale can learn that much of a
 * reaction added meanwhile. That is accepted: it lasts only until the
 * removal's own `NotesRefreshed` (or `AccessEnded`) lands, or at worst the
 * check deadline; it carries no text; and the author could read the very
 * same reactions on their own message a moment before. Nothing cheaper
 * stops it: the room holds no other answer about access.
 *
 * Notes are read by different requests and can arrive out of order: a
 * connect or a check reads a note and then calls the room, and a write's
 * newer note or removal can land in between. Each note carries when it was
 * read (`readAtMicros`, Postgres' clock, in microseconds), and:
 *
 * - an older note never replaces a newer one, whichever path brings it
 *   (connect, check, or a write's `NotesRefreshed`);
 * - a write's read that finds someone with no note (a removal) closes only
 *   the connections whose note was read at or before it;
 * - for someone the room holds no note for, it remembers the newest read
 *   of their note it has seen (a {@link RoomStaleNotes}) for
 *   `liveCheckDeadlineSeconds`: the removal's read, a write's read that
 *   came while they had no connection, or the note of their last
 *   connection when it closed. A connect carrying a note read at or before
 *   it is closed at once with `checkAgain`: the app connects again, and
 *   the Worker's fresh read refuses it, or lets it in with a newer note.
 *   Without this, an upgrade delayed past their last close, or past a
 *   write that came while they had no connection, would bring back an
 *   older note (a channel they were removed from) until the next check.
 *
 * A fresh read is always newer than any read the room had seen when it
 * closed the connection, so the reconnect gets in, and a `checkAgain`
 * cannot loop; and the time is forgotten at the check deadline anyway.
 *
 * A tie goes to the stale-notes time: a note read in the same microsecond
 * is treated as stale. Being wrong that way costs one reconnect; the other
 * way, notices for someone who left until the next check.
 *
 * A timestamp is enough here, rather than a version number in our rows:
 * the note only routes hints, Postgres' one clock orders reads well enough,
 * and anything a near-tie gets wrong is put right by the next check, at
 * most `liveCheckDeadlineSeconds` later. A stale-notes time is needed for
 * that long only: a connect's read is at most seconds older than its call.
 *
 * A conversation is a channel row too: a note lists the conversations a
 * person can reach apart from their channels (`conversationIds`), and
 * every rule below that says "in the channel" means either ({@link reaches}).
 * Presence is the one exception: it looks at channels only, so sharing a
 * conversation never lets a guest hear more presence than they did.
 *
 * Who gets which notice:
 *
 * - `ChannelMessage`: connections of people in the channel; for a public
 *   channel also connections of non-guests viewing it. For a message
 *   someone sent, it says who wrote it and whether it is in the main list,
 *   which everyone it reaches may read anyway.
 *   For a message that counts as a mention for someone, it also says for
 *   whom (`mentions`): the people mentioned by name, and whether everyone
 *   in the channel or everyone online in it. Everyone it reaches may know
 *   that much, since they may read the message.
 * - `MessagesChanged` (messages the channel had changed, an edit or a
 *   delete): the same connections as a `ChannelMessage` of the channel, by
 *   the same test, whoever wrote or deleted the message. For an edit that
 *   newly made a message count as a mention for someone it says which
 *   message and for whom, and whether it took a mention away, and for a
 *   delete whether counts may have dropped: everyone it reaches may read
 *   the channel.
 * - `MessageReacted` (someone added a reaction to someone else's
 *   message): only the connections of the message's author that the
 *   channel's `MessagesChanged` reaches, in the same command. Nobody else
 *   learns who reacted from it; the author may read that anyway.
 * - `ChannelRead`: the connections of the one person who read the channel,
 *   so their other computers follow; nobody else learns how far anyone
 *   has read.
 * - `ChannelUnread`: likewise, the connections of the one person who
 *   marked the channel unread.
 * - `ThreadRead`: likewise, the connections of the one person who opened
 *   the thread.
 * - `ThreadFollow`: likewise, the connections of the one person who
 *   followed or unfollowed the thread.
 * - `ChannelNotifyChanged` and `NotificationSettingsChanged`: the
 *   connections of the one person who changed their notification
 *   settings (a channel's own, or their account's), so their other
 *   computers follow; nobody else learns anyone's settings.
 * - `InboxChanged`: likewise, the connections of the one person who
 *   marked Inbox items read.
 * - `Typing` and `ThreadTyping` (typing in one of the channel's threads):
 *   connections of the other people in the channel. A typing message from
 *   a connection is forwarded only if its person is in the channel, so a
 *   client can never make the room speak about a channel it is not in.
 * - `ChannelsChanged`: connections of the people the Worker names, and of
 *   the people in the channel it names (renamed, or someone joined, left,
 *   was added or was removed); for a public channel also of non-guests
 *   viewing it, whose app shows its name and its people.
 * - `MembersChanged`: every connection.
 * - `SlackChanged` (the workspace's Slack connection changed): every
 *   connection. It says nothing but that, and whether a link changed
 *   (`linksChanged`, passed on only when the Worker said); the app reads
 *   the connection through the ordinary route, which checks who may see
 *   what.
 * - `CustomEmojiChanged` (the workspace's custom emoji changed): every
 *   connection, guests included. It says nothing but that; the app reads
 *   the list through the ordinary route.
 * - `DocsChanged`: the connections of the people the Worker names, and
 *   nobody else's: a private doc or folder is its owner's to know of.
 * - `SpacesChanged`: likewise only the people the Worker names (those in
 *   the Space): nobody else learns a Space exists.
 * - `DocCommentsChanged`: likewise only the people the Worker names (those
 *   with `comment` or `edit`): a viewer never hears of comments.
 * - `DocAgentRunsChanged`: likewise only the people the Worker names (those
 *   who have the doc).
 * - `PinsChanged`: the same connections as a `MessagesChanged` of the
 *   channel, by the same test: everyone it reaches may read the pins.
 * - `SavedItemsChanged`: the connections of the one person whose saved
 *   items changed; nobody else learns what anyone saved.
 * - `MessageDraftChanged`: likewise, the connections of the one person whose
 *   draft it is; nobody else learns that anyone is writing one.
 * - `SpaceDocHereNow`, and the counts in `Hello`: only connections whose
 *   note lists the doc's Space (`spaceIds`). A workspace owner or admin
 *   who is not in it hears nothing, not even that the doc exists; someone
 *   taken out of the Space stops hearing as soon as the room holds their
 *   newer note (`SpacesChanged` with its `read`, or the next check).
 * - `Presence` and the presence in `Hello`: a non-guest hears about
 *   everyone, a guest only about people who share a channel with them (and
 *   themselves); a shared conversation does not count. A person's presence comes from all of their connections
 *   the room holds, one past its deadline included: that is what the
 *   others were told last, and closing it tells them anew. Someone a
 *   viewer may no longer see is `hidden` to them, not `offline`, and a
 *   guest is told `hidden` for anyone who goes offline too, so a guest's
 *   dots never depend on when they connected. Every passed check sends the
 *   checked connections a fresh `Hello` (see {@link check}), so a presence
 *   notice lost while the socket stays open is put right by then.
 *
 * Every function delivers only to a connection that is still live (see
 * {@link closingDue}), so a connection past its deadline hears nothing even
 * before the alarm closes it.
 *
 * A connection whose app went to sleep or lost its network sends no close
 * and stops pinging. The runtime answers the pings, and notes when each
 * socket last pinged; {@link expire} closes a connection silent for
 * {@link heartbeatSilenceMilliseconds}, and the room sweeps at least every
 * {@link sweepIntervalMilliseconds} while it holds a connection
 * ({@link nextAlarmAt}).
 */

/** Everything the room knows. Members are kept only while they have a connection. */
export interface RoomState {
  readonly connections: ReadonlyMap<string, RoomConnection>;
  readonly members: ReadonlyMap<string, RoomMember>;
  /**
   * For people the room recently held no note for, the read time at or
   * before which their notes are stale, by user id, until its `forgetAt`.
   */
  readonly staleNotes: ReadonlyMap<string, RoomStaleNotes>;
  /** Sessions that signed out recently, by session id, until their `forgetAt`. */
  readonly endedSessions: ReadonlyMap<string, RoomEndedSession>;
  /**
   * How many people have each open Space document open (`roomSpacePresence.ts`):
   * memory only, never stored, so a room that wakes has none.
   */
  readonly spaceDocs: SpaceDocCounts;
}

export const emptyRoom: RoomState = {
  connections: new Map(),
  members: new Map(),
  staleNotes: new Map(),
  endedSessions: new Map(),
  spaceDocs: new Map(),
};

/** A notice to send on one connection. */
export interface Delivery {
  readonly connectionId: string;
  readonly notice: LiveNotice;
}

/** A connection to close, with its close code and a short reason. */
export interface Closing {
  readonly connectionId: string;
  readonly code: number;
  readonly reason: string;
}

/** What a function answers: the new state, and what to send and close. */
export interface RoomOutcome {
  readonly state: RoomState;
  readonly deliveries: ReadonlyArray<Delivery>;
  readonly closings: ReadonlyArray<Closing>;
}

const checkDeadlineMilliseconds = liveCheckDeadlineSeconds * 1000;

/**
 * The most connections one person may hold in a room. Ten is more apps
 * than anyone runs at once; past it, the room closes one of theirs (see
 * {@link connect}).
 */
export const maxConnectionsPerPerson = 10;

/**
 * How long a connection may go without a ping before the room counts its
 * app as gone: three heartbeats, so one ping lost or late on a slow
 * network is not enough.
 */
export const heartbeatSilenceMilliseconds = 3 * liveHeartbeatSeconds * 1000;

/**
 * How long one of a person's connections must have been silent to make
 * room for a new one of theirs at {@link maxConnectionsPerPerson}, before
 * any that still pings. Every app pings each heartbeat (30 seconds), so a
 * live one is only this late when its pings are held up for half a
 * heartbeat more. Should that happen, it is told `checkAgain` and comes
 * back by itself, unlike one closed with `tooManyConnections`.
 */
export const silentAtLimitMilliseconds = 1.5 * liveHeartbeatSeconds * 1000;

/**
 * The longest the room goes without looking for silent connections while
 * it holds any. It is the time after which a live app that is not used
 * shows as away, so an app that died never shows as online much longer
 * than one left idle. Each sweep wakes the room, so it is not shorter.
 */
export const sweepIntervalMilliseconds = liveAwayAfterSeconds * 1000;

const closeReasons = {
  accessEnded: "access ended",
  checkAgain: "check again",
  noHeartbeat: "no heartbeat",
  sessionEnded: "session ended",
  policyViolation: "message not allowed",
  tooManyConnections: "too many connections",
} as const;

/** {@link closingDue} for `connection`, with its person's note `member`. */
const closingFor = (
  member: RoomMember | undefined,
  connection: RoomConnection,
  now: number,
): Closing | undefined => {
  const { connectionId } = connection;
  if (member === undefined || (member.accessEndsAt !== null && member.accessEndsAt <= now)) {
    return { connectionId, code: liveCloseCodes.accessEnded, reason: closeReasons.accessEnded };
  }
  if (connection.sessionExpiresAt <= now) {
    return { connectionId, code: liveCloseCodes.sessionEnded, reason: closeReasons.sessionEnded };
  }
  if (connection.checkedAt + checkDeadlineMilliseconds <= now) {
    return { connectionId, code: liveCloseCodes.checkAgain, reason: closeReasons.checkAgain };
  }
  return undefined;
};

/**
 * Why the room must close `connection` at `now`, or `undefined` while it is
 * live: the person has no note or their guest access ended (`accessEnded`),
 * the session expired (`sessionEnded`), or it was not checked within
 * `liveCheckDeadlineSeconds` (`checkAgain`).
 */
export const closingDue = (
  state: RoomState,
  connection: RoomConnection,
  now: number,
): Closing | undefined => closingFor(state.members.get(connection.userId), connection, now);

/** When `connection` last pinged; one that has not pinged yet counts from when it opened. */
const heardAtOf = (connection: RoomConnection, lastPingAt: ReadonlyMap<string, number>) =>
  Math.max(
    connection.connectedAt,
    lastPingAt.get(connection.connectionId) ?? Number.NEGATIVE_INFINITY,
  );

/**
 * The connections whose app has not pinged for longer than
 * {@link heartbeatSilenceMilliseconds} at `now`, to close with
 * `checkAgain`. `lastPingAt` holds when each connection last pinged, by
 * connection id.
 */
export const silentConnections = (
  state: RoomState,
  lastPingAt: ReadonlyMap<string, number>,
  now: number,
): Array<Closing> =>
  [...state.connections.values()]
    .filter((connection) => now - heardAtOf(connection, lastPingAt) > heartbeatSilenceMilliseconds)
    .map((connection) => ({
      connectionId: connection.connectionId,
      code: liveCloseCodes.checkAgain,
      reason: closeReasons.noHeartbeat,
    }));

/**
 * When the room must next look at its state: the earliest guest end date,
 * session expiry or check deadline of any connection, time to forget a
 * stale-notes time or an ended session, or, while it holds a connection, {@link sweepIntervalMilliseconds}
 * after its last sweep for silent connections (`sweptAt`); `undefined` when
 * there is none. The room sets its alarm to it.
 */
export const nextAlarmAt = (state: RoomState, sweptAt: number): number | undefined => {
  let earliest: number | undefined;
  const consider = (time: number) => {
    earliest = earliest === undefined ? time : Math.min(earliest, time);
  };
  if (state.connections.size > 0) {
    consider(sweptAt + sweepIntervalMilliseconds);
  }
  for (const connection of state.connections.values()) {
    consider(connection.sessionExpiresAt);
    consider(connection.checkedAt + checkDeadlineMilliseconds);
    const accessEndsAt = state.members.get(connection.userId)?.accessEndsAt ?? null;
    if (accessEndsAt !== null) {
      consider(accessEndsAt);
    }
  }
  for (const stale of state.staleNotes.values()) {
    consider(stale.forgetAt);
  }
  for (const ended of state.endedSessions.values()) {
    consider(ended.forgetAt);
  }
  return earliest;
};

/** Each live connection with its person's note. */
const liveConnections = (state: RoomState, now: number) => {
  const live: Array<{ readonly connection: RoomConnection; readonly member: RoomMember }> = [];
  for (const connection of state.connections.values()) {
    const member = state.members.get(connection.userId);
    if (member !== undefined && closingFor(member, connection, now) === undefined) {
      live.push({ connection, member });
    }
  }
  return live;
};

/** `notice` for every live connection that `include` accepts. */
const deliverTo = (
  state: RoomState,
  now: number,
  notice: LiveNotice,
  include: (connection: RoomConnection, member: RoomMember) => boolean,
): Array<Delivery> => {
  const deliveries: Array<Delivery> = [];
  for (const connection of state.connections.values()) {
    const member = state.members.get(connection.userId);
    if (
      member !== undefined &&
      closingFor(member, connection, now) === undefined &&
      include(connection, member)
    ) {
      deliveries.push({ connectionId: connection.connectionId, notice });
    }
  }
  return deliveries;
};

/**
 * `notice` to the connections of `userId` alone: what one person changed
 * of their own (a read position, a setting, a follow), so their other
 * computers follow and nobody else learns it.
 */
const toOwnConnections = (
  state: RoomState,
  now: number,
  userId: string,
  notice: LiveNotice,
): RoomOutcome => ({
  state,
  deliveries: deliverTo(state, now, notice, (_connection, member) => member.userId === userId),
  closings: [],
});

type HeldPresence = "online" | "away";

/**
 * The presence of `userIds` (every person when `undefined`), from all of
 * their connections in `state`: `online` if any is, else `away`. Someone
 * with no connection is missing.
 */
const presenceOf = (state: RoomState, userIds?: ReadonlySet<string>) => {
  const presence = new Map<string, HeldPresence>();
  for (const connection of state.connections.values()) {
    if (userIds !== undefined && !userIds.has(connection.userId)) {
      continue;
    }
    if (presence.get(connection.userId) !== "online") {
      presence.set(connection.userId, connection.presence);
    }
  }
  return presence;
};

/**
 * Cached channel/conversation sets per immutable {@link RoomMember} note,
 * giving O(1) membership lookups and zero-allocation channel overlap checks.
 */
interface MemberIndex {
  readonly channels: ReadonlySet<string>;
  readonly all: ReadonlySet<string>;
}

const memberIndexCache = new WeakMap<RoomMember, MemberIndex>();

const indexOfMember = (member: RoomMember): MemberIndex => {
  let cached = memberIndexCache.get(member);
  if (cached === undefined) {
    const channels = new Set(member.channelIds);
    const all =
      member.conversationIds.length === 0
        ? channels
        : new Set([...member.channelIds, ...member.conversationIds]);
    cached = { channels, all };
    memberIndexCache.set(member, cached);
  }
  return cached;
};

/**
 * Whether `member` is in the channel or conversation `channelId` names: who
 * hears its messages, typing and list changes.
 */
const reaches = (member: RoomMember, channelId: string) => indexOfMember(member).all.has(channelId);

/**
 * Whether two people are in at least one same channel. Channels only: a
 * shared conversation must not widen whose presence a guest hears.
 */
const shareChannel = (first: RoomMember, second: RoomMember) => {
  if (first.channelIds.length === 0 || second.channelIds.length === 0) {
    return false;
  }
  const [smaller, larger] =
    first.channelIds.length <= second.channelIds.length ? [first, second] : [second, first];
  const largerChannels = indexOfMember(larger).channels;
  for (const channelId of smaller.channelIds) {
    if (largerChannels.has(channelId)) {
      return true;
    }
  }
  return false;
};

/** Whether `viewer` may hear about `subject`'s presence. */
const maySeePresence = (viewer: RoomMember, subject: RoomMember) =>
  viewer.role !== "guest" || viewer.userId === subject.userId || shareChannel(viewer, subject);

/** What `viewer` may know of `subjectId`'s presence in `state`: `undefined` for nothing. */
const presenceSeen = (
  state: RoomState,
  presence: ReadonlyMap<string, HeldPresence>,
  viewer: RoomMember | undefined,
  subjectId: string,
): HeldPresence | undefined => {
  const subject = state.members.get(subjectId);
  if (viewer === undefined || subject === undefined || !maySeePresence(viewer, subject)) {
    return undefined;
  }
  return presence.get(subjectId);
};

/**
 * The `Presence` notices a change from `before` to `after` causes, where
 * only `people` changed (their connections, their presence, or their note).
 * Each connection live in `after` that was there `before` (a new one gets
 * `Hello` instead) hears about each of `people` whose presence it may see
 * changed: `offline` when they have no connection left, `hidden` when it
 * may no longer see them, and `hidden` rather than `offline` for a guest.
 *
 * A person whose note changed may also see others differently now (a
 * guest added to a channel): their own connections compare everyone. So
 * the work grows with the connections times the people who changed, not
 * with the connections squared.
 */
const presenceChanges = (
  before: RoomState,
  after: RoomState,
  now: number,
  people: Iterable<string>,
): Array<Delivery> => {
  const changed = new Set(people);
  if (changed.size === 0) {
    return [];
  }
  const viewersWithNewNotes = new Set(
    [...changed].filter((userId) => before.members.get(userId) !== after.members.get(userId)),
  );
  // Everyone's presence is needed only when someone may now see others
  // differently; otherwise only that of the people who changed.
  const measured = viewersWithNewNotes.size > 0 ? undefined : changed;
  const presenceBefore = presenceOf(before, measured);
  const presenceAfter = presenceOf(after, measured);
  const deliveries: Array<Delivery> = [];
  for (const { connection, member } of liveConnections(after, now)) {
    if (!before.connections.has(connection.connectionId)) {
      continue;
    }
    const memberBefore = before.members.get(connection.userId);
    const subjects = viewersWithNewNotes.has(connection.userId)
      ? new Set([...changed, ...presenceBefore.keys(), ...presenceAfter.keys()])
      : changed;
    for (const subjectId of subjects) {
      const was = presenceSeen(before, presenceBefore, memberBefore, subjectId);
      const is = presenceSeen(after, presenceAfter, member, subjectId);
      if (was !== is) {
        // A note is kept only while its person has a connection: with a
        // note and nothing seen, the viewer may not see them. A guest is
        // never told `offline`: a guest who connected later would not have
        // heard it (`Hello` names only people with a connection), and could
        // not be told `hidden` once they stop sharing a channel with someone
        // who has no connection. So a guest sees dots only for people who
        // are connected.
        const presence: LivePresenceChange =
          is ?? (after.members.has(subjectId) || member.role === "guest" ? "hidden" : "offline");
        deliveries.push({
          connectionId: connection.connectionId,
          notice: { _tag: "Presence", userId: subjectId, presence },
        });
      }
    }
  }
  return deliveries;
};

/**
 * `staleNotes` with each of `reads` remembered until `forgetAt`, where it
 * is newer than the time held for its person.
 */
const withStaleNotes = (
  staleNotes: ReadonlyMap<string, RoomStaleNotes>,
  reads: ReadonlyArray<{ readonly userId: string; readonly readAtMicros: number }>,
  forgetAt: number,
): ReadonlyMap<string, RoomStaleNotes> => {
  let next: Map<string, RoomStaleNotes> | undefined;
  for (const { userId, readAtMicros } of reads) {
    const held = (next ?? staleNotes).get(userId);
    if (held === undefined || held.readAtMicros < readAtMicros) {
      next ??= new Map(staleNotes);
      next.set(userId, { userId, readAtMicros, forgetAt });
    }
  }
  return next ?? staleNotes;
};

/**
 * `state` without the connections `closings` names, and without the notes
 * of people left with no connection. The read time of each such note is
 * remembered until `liveCheckDeadlineSeconds` from `now` (see the top of
 * this file): an upgrade read before it and delayed past this close must
 * not bring that older note back.
 */
const withoutConnections = (
  state: RoomState,
  closings: ReadonlyArray<Closing>,
  now: number,
): RoomState => {
  const closed = new Set(closings.map((closing) => closing.connectionId));
  if (![...closed].some((connectionId) => state.connections.has(connectionId))) {
    return state;
  }
  const connections = new Map(
    [...state.connections].filter(([connectionId]) => !closed.has(connectionId)),
  );
  const connectedUsers = new Set([...connections.values()].map((connection) => connection.userId));
  const members = new Map([...state.members].filter(([userId]) => connectedUsers.has(userId)));
  const leftNotes = [...state.members.values()].filter((note) => !connectedUsers.has(note.userId));
  const staleNotes = withStaleNotes(state.staleNotes, leftNotes, now + checkDeadlineMilliseconds);
  return { ...state, connections, members, staleNotes };
};

/** The people whose connections `closings` names. */
const usersOf = (state: RoomState, closings: ReadonlyArray<Closing>) =>
  closings.flatMap((closing) => {
    const connection = state.connections.get(closing.connectionId);
    return connection === undefined ? [] : [connection.userId];
  });

/** An outcome that closes `closings`, with the presence changes that causes, and `deliveries` after. */
const closeConnections = (
  state: RoomState,
  closings: ReadonlyArray<Closing>,
  now: number,
  deliveries: (after: RoomState) => ReadonlyArray<Delivery> = () => [],
): RoomOutcome => {
  const after = withoutConnections(state, closings, now);
  return {
    state: after,
    deliveries: [
      ...presenceChanges(state, after, now, usersOf(state, closings)),
      ...deliveries(after),
    ],
    closings,
  };
};

/** Nothing happens. */
const unchanged = (state: RoomState): RoomOutcome => ({ state, deliveries: [], closings: [] });

/**
 * Whether `note` was read at or before the newest read the room remembers
 * for its person while it held no note for them (see the top of this
 * file): a tie counts as stale.
 */
const isStaleNote = (state: RoomState, note: RoomMember) => {
  const stale = state.staleNotes.get(note.userId);
  return stale !== undefined && note.readAtMicros <= stale.readAtMicros;
};

/** The newer of the held note and `note`: an older note never replaces a newer one. */
const newerNote = (held: RoomMember | undefined, note: RoomMember) =>
  held !== undefined && held.readAtMicros > note.readAtMicros ? held : note;

/** The `Hello` for a connection of `viewer` in `state`: everyone they may see who has a connection. */
const helloFor = (state: RoomState, viewer: RoomMember, now: number): LiveNotice => {
  const presence = presenceOf(state);
  const people: Array<LivePersonPresence> = [...state.members.keys()].flatMap((userId) => {
    const seen = presenceSeen(state, presence, viewer, userId);
    return seen === undefined ? [] : [{ userId, presence: seen }];
  });
  return {
    _tag: "Hello",
    protocolVersion: liveProtocolVersion,
    people,
    hereNow: spaceDocCountsFor(state.spaceDocs, viewer, now),
  };
};

/** Each of `notices` to the live connections of its Space's members, and nobody else's. */
const spaceCountDeliveries = (
  state: RoomState,
  now: number,
  notices: ReadonlyArray<SpaceCountNotice>,
): Array<Delivery> =>
  notices.flatMap(({ spaceId, docId, count }) =>
    deliverTo(
      state,
      now,
      { _tag: "SpaceDocHereNow", spaceId, docId, count },
      (_connection, member) => inSpace(member, spaceId),
    ),
  );

/**
 * The counts held for each Space a person's note in `after` lists and
 * their note in `before` did not, to their connections alone: someone just
 * added to a Space sees who is there without waiting for their next `Hello`.
 */
const countsOfJoinedSpaces = (
  before: RoomState,
  after: RoomState,
  now: number,
): Array<Delivery> => {
  const deliveries: Array<Delivery> = [];
  for (const [userId, note] of after.members) {
    const held = before.members.get(userId);
    if (held === undefined || held === note) {
      continue;
    }
    const joined = note.spaceIds.filter((spaceId) => !held.spaceIds.includes(spaceId));
    if (joined.length === 0) {
      continue;
    }
    for (const count of spaceDocCountsFor(after.spaceDocs, { ...note, spaceIds: joined }, now)) {
      deliveries.push(
        ...deliverTo(
          after,
          now,
          { _tag: "SpaceDocHereNow", ...count },
          (_connection, member) => member.userId === userId,
        ),
      );
    }
  }
  return deliveries;
};

/** The closes for every connection opened with `sessionId`, which signed out. */
const sessionClosings = (state: RoomState, sessionId: string): Array<Closing> =>
  [...state.connections.values()]
    .filter((connection) => connection.sessionId === sessionId)
    .map((connection) => ({
      connectionId: connection.connectionId,
      code: liveCloseCodes.sessionEnded,
      reason: closeReasons.sessionEnded,
    }));

/**
 * A connection opens, with the person's note as the Worker read it. It
 * gets `Hello` with everyone it may see; the others hear that the person
 * came online.
 *
 * A stale note (read at or before a read the room remembers for someone
 * it held no note for, see the top of this file) closes the connection at
 * once with `checkAgain`. A session that signed out (one the room still
 * remembers) closes it at once with `sessionEnded`: the Worker checked the
 * session before the sign-out, and its upgrade arrived after. A session
 * that expired, or guest access that ended, between the Worker's check and
 * now closes it at once with `sessionEnded` or `accessEnded`: it hears
 * nothing, not even `Hello`, which names people and their presence.
 *
 * Past {@link maxConnectionsPerPerson}, one of the person's other
 * connections is closed: one past its deadline first; else, with
 * `checkAgain`, the one silent longest, if it has been for
 * {@link silentAtLimitMilliseconds} (`lastPingAt`, which `Room.ts` reads
 * only for a person at the limit); else the one checked longest ago. All
 * but the silent one get `tooManyConnections`, which the app does not
 * reconnect by itself. `Room.ts` closes silent connections ({@link expire})
 * just before, so an app that went to sleep makes room first. Closing an
 * old one rather than refusing the new one: an app that lost its network
 * leaves its old socket open on this side for a while, and its reconnect
 * must win over that dead socket. Computers on a network that drops leave
 * several, which must not cost the person an idle computer that is live.
 */
export const connect = (
  state: RoomState,
  input: { readonly connection: RoomConnection; readonly member: RoomMember },
  now: number,
  lastPingAt?: ReadonlyMap<string, number>,
): RoomOutcome => {
  const { connection } = input;
  if (state.endedSessions.has(connection.sessionId)) {
    return {
      state,
      deliveries: [],
      closings: [
        {
          connectionId: connection.connectionId,
          code: liveCloseCodes.sessionEnded,
          reason: closeReasons.sessionEnded,
        },
      ],
    };
  }
  if (isStaleNote(state, input.member)) {
    return {
      state,
      deliveries: [],
      closings: [
        {
          connectionId: connection.connectionId,
          code: liveCloseCodes.checkAgain,
          reason: closeReasons.checkAgain,
        },
      ],
    };
  }
  const held = state.members.get(connection.userId);
  const note = newerNote(held, input.member);
  const alreadyDue = closingFor(note, connection, now);
  if (alreadyDue !== undefined) {
    return { state, deliveries: [], closings: [alreadyDue] };
  }
  const isDue = (other: RoomConnection) => closingDue(state, other, now) !== undefined;
  /** How long `other` has been silent, or `0` while that is still normal. */
  const silence = (other: RoomConnection) => {
    const silentFor = lastPingAt === undefined ? 0 : now - heardAtOf(other, lastPingAt);
    return silentFor > silentAtLimitMilliseconds ? silentFor : 0;
  };
  const theirs = [...state.connections.values()]
    .filter((other) => other.userId === connection.userId)
    .toSorted(
      (first, second) =>
        Number(isDue(second)) - Number(isDue(first)) ||
        silence(second) - silence(first) ||
        first.checkedAt - second.checkedAt,
    );
  const evicted: Array<Closing> = theirs
    .slice(0, Math.max(0, theirs.length + 1 - maxConnectionsPerPerson))
    .map((other) =>
      !isDue(other) && silence(other) > 0
        ? {
            connectionId: other.connectionId,
            code: liveCloseCodes.checkAgain,
            reason: closeReasons.noHeartbeat,
          }
        : {
            connectionId: other.connectionId,
            code: liveCloseCodes.tooManyConnections,
            reason: closeReasons.tooManyConnections,
          },
    );
  const withRoom = withoutConnections(state, evicted, now);
  const after: RoomState = {
    ...state,
    connections: new Map(withRoom.connections).set(connection.connectionId, connection),
    members: note === held ? state.members : new Map(state.members).set(note.userId, note),
  };
  return {
    state: after,
    deliveries: [
      { connectionId: connection.connectionId, notice: helloFor(after, note, now) },
      ...presenceChanges(state, after, now, [connection.userId]),
    ],
    closings: evicted,
  };
};

/** A connection closed by itself (the app closed it, or it failed). */
export const disconnect = (state: RoomState, connectionId: string, now: number): RoomOutcome => {
  if (!state.connections.has(connectionId)) {
    return unchanged(state);
  }
  const closing = { connectionId, code: 1000, reason: "" };
  const after = withoutConnections(state, [closing], now);
  return {
    state: after,
    deliveries: presenceChanges(state, after, now, usersOf(state, [closing])),
    closings: [],
  };
};

/** The close for a connection that broke the message rules (see `clientMessages.ts`). */
export const policyClosing = (connectionId: string): Closing => ({
  connectionId,
  code: liveCloseCodes.policyViolation,
  reason: closeReasons.policyViolation,
});

/** The room closes one connection itself: it broke the message rules, or its attachment is unreadable. */
export const closeConnection = (state: RoomState, closing: Closing, now: number): RoomOutcome =>
  state.connections.has(closing.connectionId)
    ? closeConnections(state, [closing], now)
    : { state, deliveries: [], closings: [closing] };

/**
 * Connections past their guest end date, session expiry or check deadline
 * at `now`, and connections silent for too long ({@link silentConnections},
 * with `lastPingAt`), are closed, and stale-notes times and ended sessions
 * past their time are forgotten.
 */
export const expire = (
  state: RoomState,
  lastPingAt: ReadonlyMap<string, number>,
  now: number,
): RoomOutcome => {
  const due = [...state.connections.values()]
    .map((connection) => closingDue(state, connection, now))
    .filter((closing) => closing !== undefined);
  const dueIds = new Set(due.map((closing) => closing.connectionId));
  const closings = [
    ...due,
    ...silentConnections(state, lastPingAt, now).filter(
      (closing) => !dueIds.has(closing.connectionId),
    ),
  ];
  const closed = closings.length === 0 ? unchanged(state) : closeConnections(state, closings, now);
  const staleCounts = withoutStaleSpaceDocCounts(closed.state.spaceDocs, now);
  let outcome: RoomOutcome = closed;
  if (staleCounts.notices.length > 0) {
    const swept: RoomState = { ...closed.state, spaceDocs: staleCounts.counts };
    outcome = {
      ...closed,
      state: swept,
      deliveries: [...closed.deliveries, ...spaceCountDeliveries(swept, now, staleCounts.notices)],
    };
  }
  const { staleNotes, endedSessions } = outcome.state;
  const keptStale = [...staleNotes].filter(([, stale]) => stale.forgetAt > now);
  const keptSessions = [...endedSessions].filter(([, ended]) => ended.forgetAt > now);
  if (keptStale.length === staleNotes.size && keptSessions.length === endedSessions.size) {
    return outcome;
  }
  return {
    ...outcome,
    state: {
      ...outcome.state,
      staleNotes: keptStale.length === staleNotes.size ? staleNotes : new Map(keptStale),
      endedSessions:
        keptSessions.length === endedSessions.size ? endedSessions : new Map(keptSessions),
    },
  };
};

/**
 * Replaces the notes of people who have a connection here with `notes`,
 * each only if it is not older than the one held; notes of anyone else are
 * not kept. Returns `state` itself when nothing changed.
 */
const withNotes = (state: RoomState, notes: ReadonlyArray<RoomMember>): RoomState => {
  let members: Map<string, RoomMember> | undefined;
  for (const note of notes) {
    const held = (members ?? state.members).get(note.userId);
    if (held !== undefined && newerNote(held, note) === note) {
      members ??= new Map(state.members);
      members.set(note.userId, note);
    }
  }
  return members === undefined ? state : { ...state, members };
};

/**
 * Whether a channel's message notices reach `connection`: its person is in
 * the channel, or it is public and they are not a guest and view it.
 */
const hearsChannel =
  (channelId: string, isPublic: boolean) => (connection: RoomConnection, member: RoomMember) =>
    reaches(member, channelId) ||
    (isPublic && member.role !== "guest" && connection.viewing === channelId);

/**
 * Messages a channel had changed: to the people a `ChannelMessage` of it
 * reaches; with `reacted`, the author of the message reacted to also
 * hears `MessageReacted`, after it, if it reaches them.
 *
 * During a deploy a Worker isolate older than the room can still call it,
 * with a command from before some of its fields: every field added after
 * `channelId`, `change` and `isPublic` is read as missing means none
 * (`?? null`, or falsy), never as an error, or that Worker's every change
 * notice would be lost until the apps' next check.
 */
const messagesChanged = (
  state: RoomState,
  command: Extract<RoomCommand, { readonly kind: "MessagesChanged" }>,
  now: number,
): RoomOutcome => {
  const hears = hearsChannel(command.channelId, command.isPublic);
  const mentioned = command.mentioned ?? null;
  const reacted = command.reacted ?? null;
  const deletedSequence = command.deletedSequence ?? null;
  return {
    state,
    deliveries: [
      ...deliverTo(
        state,
        now,
        {
          _tag: "MessagesChanged",
          channelId: command.channelId,
          change: command.change,
          ...(mentioned === null
            ? {}
            : {
                message: {
                  messageId: mentioned.messageId,
                  sequence: mentioned.sequence,
                  authorUserId: mentioned.authorUserId,
                  inMainList: mentioned.inMainList,
                },
                mentions: mentioned.mentions,
              }),
          ...(command.mentionsRemoved ? { mentionsRemoved: true } : {}),
          ...(command.countsChanged ? { countsChanged: true } : {}),
          ...(command.countsChanged && deletedSequence !== null ? { deletedSequence } : {}),
          ...(command.reactionOnly === true ? { reactionOnly: true } : {}),
          ...(command.copied === true ? { copied: true } : {}),
        },
        hears,
      ),
      ...(reacted === null
        ? []
        : deliverTo(
            state,
            now,
            {
              _tag: "MessageReacted",
              channelId: command.channelId,
              messageId: reacted.messageId,
              sequence: reacted.sequence,
              emoji: reacted.emoji,
              reactorUserId: reacted.reactorUserId,
              change: command.change,
            },
            (connection, member) =>
              member.userId === reacted.authorUserId && hears(connection, member),
          )),
    ],
    closings: [],
  };
};

/**
 * A message was saved in a channel. `position` is read as none when
 * missing (`?? null`): a Worker from before positions sends none.
 */
const channelMessage = (
  state: RoomState,
  command: Extract<RoomCommand, { readonly kind: "ChannelMessage" }>,
  now: number,
): RoomOutcome => {
  const position = command.position ?? null;
  return {
    state,
    deliveries: deliverTo(
      state,
      now,
      {
        _tag: "ChannelMessage",
        channelId: command.channelId,
        sequence: command.sequence,
        ...(position === null ? {} : { position }),
        ...(command.sent === null
          ? {}
          : {
              authorUserId: command.sent.authorUserId,
              inMainList: command.sent.inMainList,
              ...(command.sent.isReply === true ? { isReply: true } : {}),
            }),
        ...(command.sent?.mentions == null ? {} : { mentions: command.sent.mentions }),
      },
      hearsChannel(command.channelId, command.isPublic),
    ),
    closings: [],
  };
};

/**
 * `ChannelsChanged` for `userIds`, and for everyone in `inChannel` when it
 * is not `null`; when `inChannel` is public (`isPublic`), also for
 * non-guests viewing it without having joined, whose app shows its name
 * and its people.
 */
const channelsChangedFor = (
  state: RoomState,
  now: number,
  userIds: ReadonlyArray<string>,
  inChannel: string | null,
  isPublic: boolean,
) => {
  const users = new Set(userIds);
  return deliverTo(
    state,
    now,
    { _tag: "ChannelsChanged" },
    (connection, member) =>
      users.has(member.userId) ||
      (inChannel !== null &&
        (reaches(member, inChannel) ||
          (isPublic && member.role !== "guest" && connection.viewing === inChannel))),
  );
};

/** The connections of `users` opened with a note read at or before `readAtMicros`, to close. */
const endedAccessClosings = (
  state: RoomState,
  users: ReadonlySet<string>,
  readAtMicros: number | null,
): Array<Closing> =>
  [...state.connections.values()]
    .filter((connection) => {
      if (!users.has(connection.userId)) {
        return false;
      }
      const member = state.members.get(connection.userId);
      return readAtMicros === null || member === undefined || member.readAtMicros <= readAtMicros;
    })
    .map((connection) => ({
      connectionId: connection.connectionId,
      code: liveCloseCodes.accessEnded,
      reason: closeReasons.accessEnded,
    }));

/**
 * Notes read again after a write (see `RoomCommand` in `roomProtocol.ts`).
 * The newer notes replace the held ones. Whoever the read found with no
 * note has their connections opened with a note read at or before it
 * closed (one opened with a newer note, after they were invited back,
 * stays). For them, and for anyone the read found with a note but no
 * connection here, the read time is remembered until
 * `liveCheckDeadlineSeconds` from now (see the top of this file), so a
 * connect that read its note before it is refused. With no read (the
 * Worker's read failed), the held notes stay until the next check, and
 * only the reload notices go out. A `thenMessage` is routed last, by the
 * notes the room holds after all of that.
 */
const notesRefreshed = (
  state: RoomState,
  command: Extract<RoomCommand, { readonly kind: "NotesRefreshed" }>,
  now: number,
): RoomOutcome => {
  const read: RoomNotesRead | null = command.read;
  const withNewNotes = read === null ? state : withNotes(state, read.notes);
  const replaced = (read?.notes ?? [])
    .map((note) => note.userId)
    .filter((userId) => state.members.get(userId) !== withNewNotes.members.get(userId));
  const closings =
    read === null
      ? []
      : endedAccessClosings(withNewNotes, new Set(read.withoutNote), read.readAtMicros);
  const withoutClosed = withoutConnections(withNewNotes, closings, now);
  const staleNotes =
    read === null
      ? withoutClosed.staleNotes
      : withStaleNotes(
          withoutClosed.staleNotes,
          [
            ...read.withoutNote.map((userId) => ({ userId, readAtMicros: read.readAtMicros })),
            // `withNotes` keeps no note for someone with no connection, so
            // this read is remembered instead: an upgrade read before it
            // must not bring back the older note.
            ...read.notes.filter((note) => !state.members.has(note.userId)),
          ],
          now + checkDeadlineMilliseconds,
        );
  const after: RoomState =
    staleNotes === withoutClosed.staleNotes ? withoutClosed : { ...withoutClosed, staleNotes };
  return {
    state: after,
    deliveries: [
      ...presenceChanges(state, after, now, [...replaced, ...usersOf(state, closings)]),
      // In the channel as the newer notes say: someone who just left it
      // is named in `channelsChangedFor`.
      ...channelsChangedFor(
        after,
        now,
        command.channelsChangedFor,
        command.inChannel,
        command.isPublic,
      ),
      ...(command.membersChanged
        ? deliverTo(after, now, { _tag: "MembersChanged" }, () => true)
        : []),
      ...(command.thenMessage === null
        ? []
        : channelMessage(after, { kind: "ChannelMessage", ...command.thenMessage }, now)
            .deliveries),
    ],
    closings,
  };
};

/**
 * Some people left or were removed, and the Worker could not read when:
 * every connection of theirs closes, everyone else hears the members
 * changed. Nothing is remembered of the removal, only the notes of their
 * closed connections, as for any last close.
 */
const accessEnded = (
  state: RoomState,
  command: Extract<RoomCommand, { readonly kind: "AccessEnded" }>,
  now: number,
): RoomOutcome =>
  closeConnections(
    state,
    endedAccessClosings(state, new Set(command.userIds), null),
    now,
    (after) => deliverTo(after, now, { _tag: "MembersChanged" }, () => true),
  );

/**
 * A session signed out: its connections close, and the room remembers it
 * until `liveCheckDeadlineSeconds` from now. The Worker checks a session
 * before it calls the room, so an upgrade or a check it checked just before
 * the sign-out can arrive after it; remembering the session refuses those
 * ({@link connect}, {@link check}), where closing only what is open would
 * let a late upgrade hear notices until its check deadline. As with a
 * stale-notes time, a call is at most seconds late, so the deadline is
 * plenty.
 */
const sessionEnded = (state: RoomState, sessionId: string, now: number): RoomOutcome => {
  const outcome = closeConnections(state, sessionClosings(state, sessionId), now);
  return {
    ...outcome,
    state: {
      ...outcome.state,
      endedSessions: new Map(outcome.state.endedSessions).set(sessionId, {
        sessionId,
        forgetAt: now + checkDeadlineMilliseconds,
      }),
    },
  };
};

/** Someone read a channel: only their own connections hear it. */
const channelRead = (
  state: RoomState,
  command: Extract<RoomCommand, { readonly kind: "ChannelRead" }>,
  now: number,
): RoomOutcome =>
  toOwnConnections(state, now, command.userId, {
    _tag: "ChannelRead",
    channelId: command.channelId,
    lastReadSequence: command.lastReadSequence,
  });

/** Someone marked a channel unread: only their own connections hear it. */
const channelUnread = (
  state: RoomState,
  command: Extract<RoomCommand, { readonly kind: "ChannelUnread" }>,
  now: number,
): RoomOutcome => {
  const { kind: _kind, userId, ...position } = command;
  return toOwnConnections(state, now, userId, { _tag: "ChannelUnread", ...position });
};

/** Someone set their own notification setting for a channel: only their own connections hear it. */
const channelNotifyChanged = (
  state: RoomState,
  command: Extract<RoomCommand, { readonly kind: "ChannelNotifyChanged" }>,
  now: number,
): RoomOutcome =>
  toOwnConnections(state, now, command.userId, {
    _tag: "ChannelNotifyChanged",
    channelId: command.channelId,
    setting: command.setting,
  });

/** Someone saved their account's notification settings: only their own connections hear it. */
const notificationSettingsChanged = (
  state: RoomState,
  command: Extract<RoomCommand, { readonly kind: "NotificationSettingsChanged" }>,
  now: number,
): RoomOutcome =>
  toOwnConnections(state, now, command.userId, { _tag: "NotificationSettingsChanged" });

/** Someone marked Inbox items read: only their own connections hear it. */
const inboxChanged = (
  state: RoomState,
  command: Extract<RoomCommand, { readonly kind: "InboxChanged" }>,
  now: number,
): RoomOutcome => toOwnConnections(state, now, command.userId, { _tag: "InboxChanged" });

/**
 * Who is online now, for a message's `<!here>`: the people with a live
 * connection (see {@link closingDue}) whose app says it is in use
 * (`online`, not `away`). The Worker asks before it saves such a message,
 * and the database keeps only those of them in the channel. Like every
 * answer of the room it is a hint, not an authority: at worst `<!here>`
 * counts for someone who just went away, or misses someone who just came
 * back.
 */
export const onlineUserIds = (state: RoomState, now: number): ReadonlyArray<string> => {
  const online = new Set<string>();
  for (const { connection } of liveConnections(state, now)) {
    if (connection.presence === "online") {
      online.add(connection.userId);
    }
  }
  return [...online];
};

/** Someone saw a thread: only their own connections hear it. */
const threadRead = (
  state: RoomState,
  command: Extract<RoomCommand, { readonly kind: "ThreadRead" }>,
  now: number,
): RoomOutcome =>
  toOwnConnections(state, now, command.userId, {
    _tag: "ThreadRead",
    channelId: command.channelId,
    parentMessageId: command.parentMessageId,
    lastSeenSequence: command.lastSeenSequence,
  });

/** Someone followed or unfollowed a thread: only their own connections hear it. */
const threadFollow = (
  state: RoomState,
  command: Extract<RoomCommand, { readonly kind: "ThreadFollow" }>,
  now: number,
): RoomOutcome =>
  toOwnConnections(state, now, command.userId, {
    _tag: "ThreadFollow",
    channelId: command.channelId,
    parentMessageId: command.parentMessageId,
    following: command.following,
    lastSeenSequence: command.lastSeenSequence,
  });

/** What the room does with a command from the Worker. */
export const applyCommand = (state: RoomState, command: RoomCommand, now: number): RoomOutcome => {
  if (command.kind === "ChannelMessage") {
    return channelMessage(state, command, now);
  }
  if (command.kind === "MessagesChanged") {
    return messagesChanged(state, command, now);
  }
  if (command.kind === "ChannelRead") {
    return channelRead(state, command, now);
  }
  if (command.kind === "ChannelUnread") {
    return channelUnread(state, command, now);
  }
  if (command.kind === "ThreadRead") {
    return threadRead(state, command, now);
  }
  if (command.kind === "ThreadFollow") {
    return threadFollow(state, command, now);
  }
  if (command.kind === "ChannelNotifyChanged") {
    return channelNotifyChanged(state, command, now);
  }
  if (command.kind === "NotificationSettingsChanged") {
    return notificationSettingsChanged(state, command, now);
  }
  if (command.kind === "InboxChanged") {
    return inboxChanged(state, command, now);
  }
  if (command.kind === "ChannelsChanged") {
    return {
      state,
      deliveries: channelsChangedFor(
        state,
        now,
        command.userIds,
        command.inChannel,
        command.isPublic,
      ),
      closings: [],
    };
  }
  if (command.kind === "NotesRefreshed") {
    return notesRefreshed(state, command, now);
  }
  if (command.kind === "AccessEnded") {
    return accessEnded(state, command, now);
  }
  if (command.kind === "SessionEnded") {
    return sessionEnded(state, command.sessionId, now);
  }
  if (command.kind === "SlackChanged") {
    // An older Worker's command says nothing of links: neither does the notice.
    const notice: LiveNotice =
      typeof command.linksChanged === "boolean"
        ? { _tag: "SlackChanged", linksChanged: command.linksChanged }
        : { _tag: "SlackChanged" };
    return {
      state,
      deliveries: deliverTo(state, now, notice, () => true),
      closings: [],
    };
  }
  if (command.kind === "CustomEmojiChanged") {
    return {
      state,
      deliveries: deliverTo(state, now, { _tag: "CustomEmojiChanged" }, () => true),
      closings: [],
    };
  }
  if (command.kind === "DocsChanged") {
    const userIds = new Set(command.userIds);
    return {
      state,
      deliveries: deliverTo(state, now, { _tag: "DocsChanged" }, (_connection, member) =>
        userIds.has(member.userId),
      ),
      closings: [],
    };
  }
  if (command.kind === "SpacesChanged") {
    const userIds = new Set(command.userIds);
    // Newer notes first, kept as `NotesRefreshed` keeps them, so a count
    // routes by who is in the Space now.
    const refreshed: RoomOutcome =
      command.read == null
        ? { state, deliveries: [], closings: [] }
        : notesRefreshed(
            state,
            {
              kind: "NotesRefreshed",
              read: command.read,
              channelsChangedFor: [],
              inChannel: null,
              isPublic: false,
              membersChanged: false,
              thenMessage: null,
            },
            now,
          );
    const after = refreshed.state;
    return {
      state: after,
      deliveries: [
        ...refreshed.deliveries,
        ...deliverTo(after, now, { _tag: "SpacesChanged" }, (_connection, member) =>
          userIds.has(member.userId),
        ),
        ...countsOfJoinedSpaces(state, after, now),
      ],
      closings: refreshed.closings,
    };
  }
  if (command.kind === "SpaceDocPresence") {
    const heard = spaceDocCountHeard(state.spaceDocs, command, now);
    const after: RoomState = { ...state, spaceDocs: heard.counts };
    return {
      state: after,
      deliveries: spaceCountDeliveries(after, now, heard.notices),
      closings: [],
    };
  }
  if (command.kind === "DocCommentsChanged" || command.kind === "DocAgentRunsChanged") {
    const userIds = new Set(command.userIds);
    return {
      state,
      deliveries: deliverTo(
        state,
        now,
        { _tag: command.kind, docId: command.docId },
        (_connection, member) => userIds.has(member.userId),
      ),
      closings: [],
    };
  }
  if (command.kind === "PinsChanged") {
    return {
      state,
      deliveries: deliverTo(
        state,
        now,
        { _tag: "PinsChanged", channelId: command.channelId, pinnedCount: command.pinnedCount },
        hearsChannel(command.channelId, command.isPublic),
      ),
      closings: [],
    };
  }
  if (command.kind === "SavedItemsChanged") {
    return toOwnConnections(state, now, command.userId, {
      _tag: "SavedItemsChanged",
      dueCount: command.dueCount,
      remindedItemId: command.remindedItemId ?? null,
    });
  }
  if (command.kind === "MessageDraftChanged") {
    return toOwnConnections(state, now, command.userId, {
      _tag: "MessageDraftChanged",
      draftId: command.draftId,
      updatedAt: command.updatedAt === null ? null : DateTime.makeUnsafe(command.updatedAt),
    });
  }
  // A kind this room does not know, from a Worker newer than it during a
  // deploy: ignored, so it can never be taken for another kind. Its notice
  // is lost; the apps' next check reloads what it could have changed.
  return { state, deliveries: [], closings: [] };
};

/**
 * The check route read the person's note again: it replaces the one held
 * unless that one is newer, and every connection opened with the checked
 * session counts as checked at `now`, with the session's new expiry, and
 * gets a fresh `Hello`. Nothing changes for a person with no connection
 * here.
 *
 * The `Hello` is how a presence notice lost while the socket stays open is
 * put right: the app replaces what it knew with it, as it does with the
 * first one.
 *
 * A connection of the session already past a deadline is closed with
 * `checkAgain`, not revived: it heard nothing while past it (see
 * {@link closingDue}), so the app reconnects and reads everything again.
 *
 * A session that signed out (one the room still remembers) changes
 * nothing, and any connection still open with it closes with
 * `sessionEnded`: the Worker checked the session before the sign-out.
 */
export const check = (state: RoomState, input: RoomCheck, now: number): RoomOutcome => {
  if (state.endedSessions.has(input.sessionId)) {
    return closeConnections(state, sessionClosings(state, input.sessionId), now);
  }
  const { userId } = input.note;
  if (!state.members.has(userId)) {
    return unchanged(state);
  }
  const checked = [...state.connections.values()].filter(
    (connection) => connection.userId === userId && connection.sessionId === input.sessionId,
  );
  const late: Array<Closing> = checked
    .filter((connection) => closingDue(state, connection, now) !== undefined)
    .map((connection) => ({
      connectionId: connection.connectionId,
      code: liveCloseCodes.checkAgain,
      reason: closeReasons.checkAgain,
    }));
  const lateIds = new Set(late.map((closing) => closing.connectionId));
  const kept = checked.filter((connection) => !lateIds.has(connection.connectionId));
  const withoutLate = withoutConnections(state, late, now);
  let connections: Map<string, RoomConnection> | undefined;
  for (const connection of kept) {
    connections ??= new Map(withoutLate.connections);
    connections.set(connection.connectionId, {
      ...connection,
      checkedAt: now,
      sessionExpiresAt: input.sessionExpiresAt,
    });
  }
  const withChecks = connections === undefined ? withoutLate : { ...withoutLate, connections };
  const after = withNotes(withChecks, [input.note]);
  const note = after.members.get(userId);
  const hellos: Array<Delivery> = [];
  for (const { connectionId } of kept) {
    // Only to a connection still live: the newer note may say the
    // person's guest access ended, and the alarm closes it then.
    const connection = after.connections.get(connectionId);
    if (
      note !== undefined &&
      connection !== undefined &&
      closingDue(after, connection, now) === undefined
    ) {
      hellos.push({ connectionId, notice: helloFor(after, note, now) });
    }
  }
  return {
    state: after,
    // The `Hello` last: it is the whole picture, after any change.
    deliveries: [...presenceChanges(state, after, now, [userId]), ...hellos],
    closings: late,
  };
};

/** What the room keeps in its storage. */
type StoredValue = RoomMember | RoomStaleNotes | RoomEndedSession;

/**
 * What `Room.ts` writes so a change of state survives hibernation: storage
 * entries to put (notes under `memberKey`, stale-notes times under
 * `staleNotesKey`, ended sessions under `endedSessionKey`) and to delete,
 * and the connections whose attachment to set.
 * {@link rebuildRoom} reads it all back.
 */
export interface StateWrites {
  readonly put: ReadonlyArray<{ readonly key: string; readonly value: StoredValue }>;
  readonly delete: ReadonlyArray<string>;
  readonly attachments: ReadonlyArray<RoomConnection>;
}

/**
 * The writes that take storage and the attachments from `before` to
 * `after`, found by identity (see the top of this file). A closed
 * connection needs no write: its socket and attachment are gone.
 */
export const stateWrites = (before: RoomState, after: RoomState): StateWrites => {
  if (before === after) {
    return { put: [], delete: [], attachments: [] };
  }
  const put: Array<{ readonly key: string; readonly value: StoredValue }> = [];
  const deleted: Array<string> = [];
  for (const [userId, member] of after.members) {
    if (before.members.get(userId) !== member) {
      put.push({ key: memberKey(userId), value: member });
    }
  }
  for (const userId of before.members.keys()) {
    if (!after.members.has(userId)) {
      deleted.push(memberKey(userId));
    }
  }
  for (const [userId, stale] of after.staleNotes) {
    if (before.staleNotes.get(userId) !== stale) {
      put.push({ key: staleNotesKey(userId), value: stale });
    }
  }
  for (const userId of before.staleNotes.keys()) {
    if (!after.staleNotes.has(userId)) {
      deleted.push(staleNotesKey(userId));
    }
  }
  for (const [sessionId, ended] of after.endedSessions) {
    if (before.endedSessions.get(sessionId) !== ended) {
      put.push({ key: endedSessionKey(sessionId), value: ended });
    }
  }
  for (const sessionId of before.endedSessions.keys()) {
    if (!after.endedSessions.has(sessionId)) {
      deleted.push(endedSessionKey(sessionId));
    }
  }
  const attachments = [...after.connections.values()].filter(
    (connection) => before.connections.get(connection.connectionId) !== connection,
  );
  return { put, delete: deleted, attachments };
};

/**
 * The state a room rebuilds when it wakes from hibernation: from each
 * socket's attachment (in the order of `attachments`, `undefined` when it
 * cannot be read) and from what its storage holds under the member,
 * stale-notes and ended session prefixes (values unchecked: they are decoded
 * here).
 *
 * Answers the state, which sockets to close (by index: unreadable, or
 * their person's note is missing or unreadable, so the app reconnects and
 * the Worker reads everything again), and which storage keys to delete
 * (notes of nobody connected, and anything unreadable).
 */
export const rebuildRoom = (
  attachments: ReadonlyArray<RoomConnection | undefined>,
  stored: ReadonlyMap<string, unknown>,
): {
  readonly state: RoomState;
  readonly socketsToClose: ReadonlyArray<number>;
  readonly staleKeys: ReadonlyArray<string>;
} => {
  const notes = new Map<string, RoomMember>();
  const staleNotes = new Map<string, RoomStaleNotes>();
  const endedSessions = new Map<string, RoomEndedSession>();
  const staleKeys: Array<string> = [];
  for (const [key, value] of stored) {
    if (key.startsWith(memberKeyPrefix)) {
      const note = decodeStoredMember(value);
      if (Option.isSome(note) && key === memberKey(note.value.userId)) {
        notes.set(note.value.userId, note.value);
      } else {
        staleKeys.push(key);
      }
    } else if (key.startsWith(staleNotesKeyPrefix)) {
      const stale = decodeStoredStaleNotes(value);
      if (Option.isSome(stale) && key === staleNotesKey(stale.value.userId)) {
        staleNotes.set(stale.value.userId, stale.value);
      } else {
        staleKeys.push(key);
      }
    } else if (key.startsWith(endedSessionKeyPrefix)) {
      const ended = decodeStoredEndedSession(value);
      if (Option.isSome(ended) && key === endedSessionKey(ended.value.sessionId)) {
        endedSessions.set(ended.value.sessionId, ended.value);
      } else {
        staleKeys.push(key);
      }
    }
  }
  const connections = new Map<string, RoomConnection>();
  const socketsToClose: Array<number> = [];
  attachments.forEach((attachment, index) => {
    if (attachment === undefined || !notes.has(attachment.userId)) {
      socketsToClose.push(index);
    } else {
      connections.set(attachment.connectionId, attachment);
    }
  });
  const connectedUsers = new Set([...connections.values()].map((connection) => connection.userId));
  const members = new Map<string, RoomMember>();
  for (const [userId, note] of notes) {
    if (connectedUsers.has(userId)) {
      members.set(userId, note);
    } else {
      staleKeys.push(memberKey(userId));
    }
  }
  return {
    // Counts are memory only: a room that wakes learns them again.
    state: { connections, members, staleNotes, endedSessions, spaceDocs: new Map() },
    socketsToClose,
    staleKeys,
  };
};

/**
 * A message from an app, already read and admitted (`readClientMessage`
 * in `clientMessages.ts`). `typingAllowed` says whether the rate limit
 * lets a typing message through.
 */
export const receive = (
  state: RoomState,
  input: {
    readonly connectionId: string;
    readonly message: LiveClientMessage;
    readonly typingAllowed: boolean;
  },
  now: number,
): RoomOutcome => {
  const connection = state.connections.get(input.connectionId);
  const member = connection === undefined ? undefined : state.members.get(connection.userId);
  if (
    connection === undefined ||
    member === undefined ||
    closingDue(state, connection, now) !== undefined
  ) {
    return unchanged(state);
  }
  const { message } = input;
  if (Predicate.isTagged(message, "Viewing")) {
    if (connection.viewing === message.channelId) {
      return unchanged(state);
    }
    return {
      state: {
        ...state,
        connections: new Map(state.connections).set(connection.connectionId, {
          ...connection,
          viewing: message.channelId,
        }),
      },
      deliveries: [],
      closings: [],
    };
  }
  if (isTypingMessage(message)) {
    // Only someone in the channel may type in it or in its threads, as far
    // as the room knows; typing the rate limit holds back is dropped.
    if (!reaches(member, message.channelId) || !input.typingAllowed) {
      return unchanged(state);
    }
    return {
      state,
      deliveries: deliverTo(
        state,
        now,
        typingNotice(message, member.userId),
        (_other, otherMember) =>
          otherMember.userId !== member.userId && reaches(otherMember, message.channelId),
      ),
      closings: [],
    };
  }
  // `Active` or `Away`.
  const presence = Predicate.isTagged(message, "Active") ? "online" : "away";
  if (connection.presence === presence) {
    return unchanged(state);
  }
  const after: RoomState = {
    ...state,
    connections: new Map(state.connections).set(connection.connectionId, {
      ...connection,
      presence,
    }),
  };
  return {
    state: after,
    deliveries: presenceChanges(state, after, now, [connection.userId]),
    closings: [],
  };
};
