import {
  type LiveClientMessage,
  type LiveNotice,
  type LivePersonPresence,
  liveCheckDeadlineSeconds,
  liveClientMessageLimit,
  liveClientMessageMaxBytes,
  liveClientMessageWindowSeconds,
  liveCloseCodes,
  liveProtocolVersion,
  readLiveClientMessage,
} from "@zeke/shared";
import { Option, Predicate } from "effect";
import {
  decodeStoredMember,
  decodeStoredRemoval,
  memberKey,
  memberKeyPrefix,
  removalKey,
  removalKeyPrefix,
  type RoomConnection,
  type RoomMember,
  type RoomRemoval,
} from "./roomProtocol.ts";

export type { RoomConnection, RoomMember, RoomRemoval } from "./roomProtocol.ts";

/**
 * The rules of a workspace's room, as pure functions: plain values in,
 * "send these notices to these connections, close these" out. `Room.ts`
 * holds the state, applies what these functions answer, and stores it so it
 * survives hibernation; these functions never touch Cloudflare, so the tests
 * run them directly.
 *
 * Every function returns the very same object for anything it did not
 * change: the state itself, a note, a connection, a removal. `Room.ts`
 * (`applyOutcome`) compares by identity to decide what to write to storage
 * and to attachments, so a copy of something unchanged costs a write, and a
 * changed thing that keeps its identity would never be saved.
 *
 * What the room knows about a person (a {@link RoomMember}, the "routing
 * note") comes from Postgres through the Worker, and may be up to
 * `liveCheckDeadlineSeconds` stale. It is a routing hint, never an answer
 * about access: notices carry no message text, and the app reads everything
 * through the server's routes, which check Postgres again. So a stale note
 * can leak at most "something happened in channel X", "someone is typing"
 * or "someone is online", and only until the next check.
 *
 * Notes are read by different requests and can arrive out of order: a
 * connect or a check reads a note and then calls the room, and a write's
 * newer note or removal can land in between. Each note carries when it was
 * read (`readAt`, Postgres' clock), and:
 *
 * - an older note never replaces a newer one, whichever path brings it
 *   (connect, check, or a write's `NotesRefreshed`);
 * - `AccessEnded` closes only the connections whose note is older than
 *   its read, and the room remembers the removal (a {@link RoomRemoval})
 *   for `liveCheckDeadlineSeconds`, so a connect carrying a note read
 *   before it is closed at once with `checkAgain`: the app connects again,
 *   and the Worker's fresh read refuses it.
 *
 * A timestamp is enough here, rather than a version number in our rows:
 * the note only routes hints, Postgres' one clock orders reads well enough,
 * and anything a near-tie gets wrong is put right by the next check, at
 * most `liveCheckDeadlineSeconds` later. A removal is needed for that long
 * only: a connect's read is at most seconds older than its call.
 *
 * Who gets which notice:
 *
 * - `ChannelMessage`: connections of people in the channel; for a public
 *   channel also connections of non-guests viewing it.
 * - `Typing`: connections of the other people in the channel. A typing
 *   message from a connection is forwarded only if its person is in the
 *   channel, so a client can never make the room speak about a channel it
 *   is not in.
 * - `ChannelsChanged`: connections of the people the Worker names, and of
 *   the people in the channel it names (renamed, or someone joined or
 *   left it).
 * - `MembersChanged`: every connection.
 * - `Presence` and the presence in `Hello`: a non-guest hears about
 *   everyone, a guest only about people who share a channel with them (and
 *   themselves). A person's presence comes from all of their connections
 *   the room holds, one past its deadline included: that is what the
 *   others were told last, and closing it tells them anew.
 *
 * Every function delivers only to a connection that is still live (see
 * {@link closingDue}), so a connection past its deadline hears nothing even
 * before the alarm closes it.
 */

/** Everything the room knows. Members are kept only while they have a connection. */
export interface RoomState {
  readonly connections: ReadonlyMap<string, RoomConnection>;
  readonly members: ReadonlyMap<string, RoomMember>;
  /** Recent removals, by user id, until their `forgetAt`. */
  readonly removals: ReadonlyMap<string, RoomRemoval>;
}

export const emptyRoom: RoomState = {
  connections: new Map(),
  members: new Map(),
  removals: new Map(),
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

/**
 * What the Worker tells a room after a write. Plain values: they cross the
 * Worker's RPC call to the room as they are.
 *
 * - `ChannelMessage`: a message was saved; `sequence` is the channel's
 *   latest, `isPublic` from the sender's `ChannelAccess`.
 * - `ChannelsChanged`: tell `userIds`, and everyone in `inChannel` (a
 *   renamed channel), that their channel list changed.
 * - `NotesRefreshed`: newer notes, read from Postgres; tell
 *   `channelsChangedFor`, and everyone in `inChannel` (someone joined or
 *   left it), that their channel list changed, and everyone that the
 *   members changed when `membersChanged`.
 * - `AccessEnded`: these people left or were removed, as a read at
 *   `readAt` found (`null` when that read failed): close their connections
 *   and tell everyone else the members changed.
 * - `SessionEnded`: this session signed out: close its connections.
 */
export type RoomCommand =
  | {
      readonly kind: "ChannelMessage";
      readonly channelId: string;
      readonly sequence: number;
      readonly isPublic: boolean;
    }
  | {
      readonly kind: "ChannelsChanged";
      readonly userIds: ReadonlyArray<string>;
      readonly inChannel: string | null;
    }
  | {
      readonly kind: "NotesRefreshed";
      readonly notes: ReadonlyArray<RoomMember>;
      readonly channelsChangedFor: ReadonlyArray<string>;
      readonly inChannel: string | null;
      readonly membersChanged: boolean;
    }
  | {
      readonly kind: "AccessEnded";
      readonly userIds: ReadonlyArray<string>;
      readonly readAt: number | null;
    }
  | { readonly kind: "SessionEnded"; readonly sessionId: string };

/** What the check route hands the room: the person's note, read again, and the session it checked. */
export interface RoomCheck {
  readonly note: RoomMember;
  readonly sessionId: string;
  readonly sessionExpiresAt: number;
}

const checkDeadlineMilliseconds = liveCheckDeadlineSeconds * 1000;

/**
 * The most connections one person may hold in a room. Ten is more apps
 * than anyone runs at once; past it, the room closes the one checked
 * longest ago (see {@link connect}).
 */
export const maxConnectionsPerPerson = 10;

const closeReasons = {
  accessEnded: "access ended",
  checkAgain: "check again",
  sessionEnded: "session ended",
  policyViolation: "message not allowed",
  tooManyConnections: "too many connections",
} as const;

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
): Closing | undefined => {
  const member = state.members.get(connection.userId);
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
 * When the room must next look at its state: the earliest guest end date,
 * session expiry or check deadline of any connection, or time to forget a
 * removal; `undefined` when there is none. The room sets its alarm to it.
 */
export const nextAlarmAt = (state: RoomState): number | undefined => {
  let earliest: number | undefined;
  const consider = (time: number) => {
    earliest = earliest === undefined ? time : Math.min(earliest, time);
  };
  for (const connection of state.connections.values()) {
    consider(connection.sessionExpiresAt);
    consider(connection.checkedAt + checkDeadlineMilliseconds);
    const accessEndsAt = state.members.get(connection.userId)?.accessEndsAt ?? null;
    if (accessEndsAt !== null) {
      consider(accessEndsAt);
    }
  }
  for (const removal of state.removals.values()) {
    consider(removal.forgetAt);
  }
  return earliest;
};

/** Each live connection with its person's note. */
const liveConnections = (state: RoomState, now: number) => {
  const live: Array<{ readonly connection: RoomConnection; readonly member: RoomMember }> = [];
  for (const connection of state.connections.values()) {
    const member = state.members.get(connection.userId);
    if (member !== undefined && closingDue(state, connection, now) === undefined) {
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
): Array<Delivery> =>
  liveConnections(state, now)
    .filter(({ connection, member }) => include(connection, member))
    .map(({ connection }) => ({ connectionId: connection.connectionId, notice }));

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

/** Whether two people are in at least one same channel. */
const shareChannel = (first: RoomMember, second: RoomMember) => {
  const firstChannels = new Set(first.channelIds);
  return second.channelIds.some((channelId) => firstChannels.has(channelId));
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
 * changed, `offline` when it may no longer see them.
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
        deliveries.push({
          connectionId: connection.connectionId,
          notice: { _tag: "Presence", userId: subjectId, presence: is ?? "offline" },
        });
      }
    }
  }
  return deliveries;
};

/** `state` without the connections `closings` names, and without members left with no connection. */
const withoutConnections = (state: RoomState, closings: ReadonlyArray<Closing>): RoomState => {
  const closed = new Set(closings.map((closing) => closing.connectionId));
  if (![...closed].some((connectionId) => state.connections.has(connectionId))) {
    return state;
  }
  const connections = new Map(
    [...state.connections].filter(([connectionId]) => !closed.has(connectionId)),
  );
  const connectedUsers = new Set([...connections.values()].map((connection) => connection.userId));
  const members = new Map([...state.members].filter(([userId]) => connectedUsers.has(userId)));
  return { connections, members, removals: state.removals };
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
  const after = withoutConnections(state, closings);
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

/** Whether `note` was read before `userId`'s access ended, as far as the room remembers. */
const readBeforeRemoval = (state: RoomState, note: RoomMember) => {
  const removal = state.removals.get(note.userId);
  return removal !== undefined && note.readAt < removal.readAt;
};

/** The newer of the held note and `note`: an older note never replaces a newer one. */
const newerNote = (held: RoomMember | undefined, note: RoomMember) =>
  held !== undefined && held.readAt > note.readAt ? held : note;

/**
 * A connection opens, with the person's note as the Worker read it. It
 * gets `Hello` with everyone it may see; the others hear that the person
 * came online.
 *
 * A note read before the person's access ended (a removal the room still
 * remembers) closes the connection at once with `checkAgain`.
 *
 * Past {@link maxConnectionsPerPerson}, the person's connection checked
 * longest ago is closed with `policyViolation`. Closing the oldest rather
 * than refusing the new one: an app that lost its network leaves its old
 * socket open on this side until the check deadline, and its reconnect
 * must win over that dead socket. The dead one stops checking, so it is
 * the one checked longest ago.
 */
export const connect = (
  state: RoomState,
  input: { readonly connection: RoomConnection; readonly member: RoomMember },
  now: number,
): RoomOutcome => {
  const { connection } = input;
  if (readBeforeRemoval(state, input.member)) {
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
  const theirs = [...state.connections.values()]
    .filter((other) => other.userId === connection.userId)
    .toSorted((first, second) => first.checkedAt - second.checkedAt);
  const evicted: Array<Closing> = theirs
    .slice(0, Math.max(0, theirs.length + 1 - maxConnectionsPerPerson))
    .map((other) => ({
      connectionId: other.connectionId,
      code: liveCloseCodes.policyViolation,
      reason: closeReasons.tooManyConnections,
    }));
  const withRoom = withoutConnections(state, evicted);
  const after: RoomState = {
    connections: new Map(withRoom.connections).set(connection.connectionId, connection),
    members: note === held ? state.members : new Map(state.members).set(note.userId, note),
    removals: state.removals,
  };
  const presence = presenceOf(after);
  const people: Array<LivePersonPresence> = [...after.members.keys()].flatMap((userId) => {
    const seen = presenceSeen(after, presence, note, userId);
    return seen === undefined ? [] : [{ userId, presence: seen }];
  });
  return {
    state: after,
    deliveries: [
      {
        connectionId: connection.connectionId,
        notice: { _tag: "Hello", protocolVersion: liveProtocolVersion, people },
      },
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
  const after = withoutConnections(state, [closing]);
  return {
    state: after,
    deliveries: presenceChanges(state, after, now, usersOf(state, [closing])),
    closings: [],
  };
};

/** The room closes one connection itself: it broke the message rules, or its attachment is unreadable. */
export const closeConnection = (state: RoomState, closing: Closing, now: number): RoomOutcome =>
  state.connections.has(closing.connectionId)
    ? closeConnections(state, [closing], now)
    : { state, deliveries: [], closings: [closing] };

/**
 * Connections past their guest end date, session expiry or check deadline
 * at `now` are closed, and removals past their time are forgotten.
 */
export const expire = (state: RoomState, now: number): RoomOutcome => {
  const closings = [...state.connections.values()]
    .map((connection) => closingDue(state, connection, now))
    .filter((closing) => closing !== undefined);
  const outcome = closings.length === 0 ? unchanged(state) : closeConnections(state, closings, now);
  const kept = [...outcome.state.removals].filter(([, removal]) => removal.forgetAt > now);
  if (kept.length === outcome.state.removals.size) {
    return outcome;
  }
  return { ...outcome, state: { ...outcome.state, removals: new Map(kept) } };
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
  return members === undefined
    ? state
    : { connections: state.connections, members, removals: state.removals };
};

/** A message was saved in a channel. */
const channelMessage = (
  state: RoomState,
  command: Extract<RoomCommand, { readonly kind: "ChannelMessage" }>,
  now: number,
): RoomOutcome => ({
  state,
  deliveries: deliverTo(
    state,
    now,
    { _tag: "ChannelMessage", channelId: command.channelId, sequence: command.sequence },
    (connection, member) =>
      member.channelIds.includes(command.channelId) ||
      (command.isPublic && member.role !== "guest" && connection.viewing === command.channelId),
  ),
  closings: [],
});

/** `ChannelsChanged` for `userIds`, and for everyone in `inChannel` when it is not `null`. */
const channelsChangedFor = (
  state: RoomState,
  now: number,
  userIds: ReadonlyArray<string>,
  inChannel: string | null,
) => {
  const users = new Set(userIds);
  return deliverTo(
    state,
    now,
    { _tag: "ChannelsChanged" },
    (_connection, member) =>
      users.has(member.userId) || (inChannel !== null && member.channelIds.includes(inChannel)),
  );
};

/** Newer notes from Postgres. */
const notesRefreshed = (
  state: RoomState,
  command: Extract<RoomCommand, { readonly kind: "NotesRefreshed" }>,
  now: number,
): RoomOutcome => {
  const after = withNotes(state, command.notes);
  const replaced = command.notes
    .map((note) => note.userId)
    .filter((userId) => state.members.get(userId) !== after.members.get(userId));
  return {
    state: after,
    deliveries: [
      ...presenceChanges(state, after, now, replaced),
      // In the channel as the newer notes say: someone who just left it
      // is named in `channelsChangedFor`.
      ...channelsChangedFor(after, now, command.channelsChangedFor, command.inChannel),
      ...(command.membersChanged
        ? deliverTo(after, now, { _tag: "MembersChanged" }, () => true)
        : []),
    ],
    closings: [],
  };
};

/**
 * Some people's access ended, as a read at `readAt` found. Their
 * connections opened with a note older than that read close; one opened
 * with a newer note (they were invited again since) stays. The room
 * remembers the removal until `forgetAt`, so a connect that read its note
 * before it is refused. With no `readAt` (the Worker's read failed), every
 * connection of theirs closes and nothing is remembered.
 */
const accessEnded = (
  state: RoomState,
  command: Extract<RoomCommand, { readonly kind: "AccessEnded" }>,
  now: number,
): RoomOutcome => {
  const { readAt } = command;
  const users = new Set(command.userIds);
  const closings = [...state.connections.values()]
    .filter((connection) => {
      if (!users.has(connection.userId)) {
        return false;
      }
      const member = state.members.get(connection.userId);
      return readAt === null || member === undefined || member.readAt < readAt;
    })
    .map((connection) => ({
      connectionId: connection.connectionId,
      code: liveCloseCodes.accessEnded,
      reason: closeReasons.accessEnded,
    }));
  const outcome = closeConnections(state, closings, now, (after) =>
    deliverTo(after, now, { _tag: "MembersChanged" }, () => true),
  );
  if (readAt === null) {
    return outcome;
  }
  const removals = new Map(outcome.state.removals);
  for (const userId of users) {
    const held = removals.get(userId);
    if (held === undefined || held.readAt < readAt) {
      removals.set(userId, { userId, readAt, forgetAt: now + checkDeadlineMilliseconds });
    }
  }
  return { ...outcome, state: { ...outcome.state, removals } };
};

/** What the room does with a command from the Worker. */
export const applyCommand = (state: RoomState, command: RoomCommand, now: number): RoomOutcome => {
  if (command.kind === "ChannelMessage") {
    return channelMessage(state, command, now);
  }
  if (command.kind === "ChannelsChanged") {
    return {
      state,
      deliveries: channelsChangedFor(state, now, command.userIds, command.inChannel),
      closings: [],
    };
  }
  if (command.kind === "NotesRefreshed") {
    return notesRefreshed(state, command, now);
  }
  if (command.kind === "AccessEnded") {
    return accessEnded(state, command, now);
  }
  return closeConnections(
    state,
    [...state.connections.values()]
      .filter((connection) => connection.sessionId === command.sessionId)
      .map((connection) => ({
        connectionId: connection.connectionId,
        code: liveCloseCodes.sessionEnded,
        reason: closeReasons.sessionEnded,
      })),
    now,
  );
};

/**
 * The check route read the person's note again: it replaces the one held
 * unless that one is newer, and every connection opened with the checked
 * session counts as checked at `now`, with the session's new expiry.
 * Nothing changes for a person with no connection here.
 */
export const check = (state: RoomState, input: RoomCheck, now: number): RoomOutcome => {
  const { userId } = input.note;
  if (!state.members.has(userId)) {
    return unchanged(state);
  }
  let connections: Map<string, RoomConnection> | undefined;
  for (const connection of state.connections.values()) {
    if (connection.userId === userId && connection.sessionId === input.sessionId) {
      connections ??= new Map(state.connections);
      connections.set(connection.connectionId, {
        ...connection,
        checkedAt: now,
        sessionExpiresAt: input.sessionExpiresAt,
      });
    }
  }
  const withChecks =
    connections === undefined
      ? state
      : { connections, members: state.members, removals: state.removals };
  const after = withNotes(withChecks, [input.note]);
  return { state: after, deliveries: presenceChanges(state, after, now, [userId]), closings: [] };
};

/**
 * The state a room rebuilds when it wakes from hibernation: from each
 * socket's attachment (in the order of `attachments`, `undefined` when it
 * cannot be read) and from what its storage holds under the member and
 * removal prefixes (values unchecked: they are decoded here).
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
  const removals = new Map<string, RoomRemoval>();
  const staleKeys: Array<string> = [];
  for (const [key, value] of stored) {
    if (key.startsWith(memberKeyPrefix)) {
      const note = decodeStoredMember(value);
      if (Option.isSome(note) && key === memberKey(note.value.userId)) {
        notes.set(note.value.userId, note.value);
      } else {
        staleKeys.push(key);
      }
    } else if (key.startsWith(removalKeyPrefix)) {
      const removal = decodeStoredRemoval(value);
      if (Option.isSome(removal) && key === removalKey(removal.value.userId)) {
        removals.set(removal.value.userId, removal.value);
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
  return { state: { connections, members, removals }, socketsToClose, staleKeys };
};

/**
 * A message from an app, already read and admitted
 * ({@link readClientMessage}). `typingAllowed` says whether the rate limit
 * lets a `typing: true` through.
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
        connections: new Map(state.connections).set(connection.connectionId, {
          ...connection,
          viewing: message.channelId,
        }),
        members: state.members,
        removals: state.removals,
      },
      deliveries: [],
      closings: [],
    };
  }
  if (Predicate.isTagged(message, "Typing")) {
    // Only someone in the channel may type in it, as far as the room
    // knows; a typing:true over the rate limit is dropped.
    if (
      !member.channelIds.includes(message.channelId) ||
      (message.typing && !input.typingAllowed)
    ) {
      return unchanged(state);
    }
    return {
      state,
      deliveries: deliverTo(
        state,
        now,
        {
          _tag: "Typing",
          channelId: message.channelId,
          userId: member.userId,
          typing: message.typing,
        },
        (_other, otherMember) =>
          otherMember.userId !== member.userId &&
          otherMember.channelIds.includes(message.channelId),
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
    connections: new Map(state.connections).set(connection.connectionId, {
      ...connection,
      presence,
    }),
    members: state.members,
    removals: state.removals,
  };
  return {
    state: after,
    deliveries: presenceChanges(state, after, now, [connection.userId]),
    closings: [],
  };
};

/**
 * One connection's rate limit. It lives in the room's memory only: losing
 * it when the room hibernates just starts a fresh window.
 */
export interface MessageLimiter {
  readonly windowStartedAt: number;
  readonly messagesInWindow: number;
  /** When a `typing: true` was last forwarded, per channel. */
  readonly typingForwardedAt: ReadonlyMap<string, number>;
}

/** The shortest time between two forwarded `typing: true` of one connection in one channel. */
export const typingForwardIntervalMilliseconds = 2_000;

const messageWindowMilliseconds = liveClientMessageWindowSeconds * 1000;

/** The close for a connection that broke the rules: too long, binary, not JSON, or too many. */
export const policyClosing = (connectionId: string): Closing => ({
  connectionId,
  code: liveCloseCodes.policyViolation,
  reason: closeReasons.policyViolation,
});

/**
 * Counts one message against the limit of `liveClientMessageLimit` per
 * `liveClientMessageWindowSeconds`. `allowed: false` means close the
 * connection.
 */
export const admitMessage = (
  limiter: MessageLimiter | undefined,
  now: number,
): { readonly limiter: MessageLimiter; readonly allowed: boolean } => {
  const fresh = limiter === undefined || now - limiter.windowStartedAt >= messageWindowMilliseconds;
  const next: MessageLimiter = fresh
    ? {
        windowStartedAt: now,
        messagesInWindow: 1,
        typingForwardedAt: limiter?.typingForwardedAt ?? new Map(),
      }
    : { ...limiter, messagesInWindow: limiter.messagesInWindow + 1 };
  return { limiter: next, allowed: next.messagesInWindow <= liveClientMessageLimit };
};

/**
 * Whether a typing message may be forwarded: a `typing: true` at most once
 * per `typingForwardIntervalMilliseconds` per channel; a `typing: false`
 * always, and it lets the next `typing: true` through at once.
 */
export const admitTyping = (
  limiter: MessageLimiter,
  input: { readonly channelId: string; readonly typing: boolean },
  now: number,
): { readonly limiter: MessageLimiter; readonly allowed: boolean } => {
  // Keep only recent entries, so the map stays small.
  const recent = new Map(
    [...limiter.typingForwardedAt].filter(([, at]) => now - at < typingForwardIntervalMilliseconds),
  );
  if (!input.typing) {
    recent.delete(input.channelId);
    return { limiter: { ...limiter, typingForwardedAt: recent }, allowed: true };
  }
  if (recent.has(input.channelId)) {
    return { limiter: { ...limiter, typingForwardedAt: recent }, allowed: false };
  }
  recent.set(input.channelId, now);
  return { limiter: { ...limiter, typingForwardedAt: recent }, allowed: true };
};

/**
 * What the room does with one raw message from an app: `close` the
 * connection (too many messages, binary, too long, or not JSON), `ignore`
 * it (JSON it does not know, such as a newer app's kind), or `receive` it
 * (see {@link receive}). The limiter counts every message.
 */
export const readClientMessage = (
  limiter: MessageLimiter | undefined,
  raw: string | ArrayBuffer,
  now: number,
): {
  readonly limiter: MessageLimiter;
  readonly verdict:
    | { readonly kind: "close" }
    | { readonly kind: "ignore" }
    | {
        readonly kind: "receive";
        readonly message: LiveClientMessage;
        readonly typingAllowed: boolean;
      };
} => {
  const admitted = admitMessage(limiter, now);
  const text = messageText(raw);
  const read = text === undefined ? "not-json" : readLiveClientMessage(text);
  if (!admitted.allowed || read === "not-json") {
    return { limiter: admitted.limiter, verdict: { kind: "close" } };
  }
  if (read === "ignored") {
    return { limiter: admitted.limiter, verdict: { kind: "ignore" } };
  }
  if (!Predicate.isTagged(read, "Typing")) {
    return {
      limiter: admitted.limiter,
      verdict: { kind: "receive", message: read, typingAllowed: false },
    };
  }
  const typing = admitTyping(admitted.limiter, read, now);
  return {
    limiter: typing.limiter,
    verdict: { kind: "receive", message: read, typingAllowed: typing.allowed },
  };
};

/**
 * A raw WebSocket message as text, or `undefined` when it breaks the size
 * rule: binary, or over `liveClientMessageMaxBytes` bytes of UTF-8.
 */
export const messageText = (message: string | ArrayBuffer): string | undefined => {
  if (typeof message !== "string") {
    return undefined;
  }
  // A UTF-16 code unit takes at most 3 bytes in UTF-8, so a short text
  // needs no encoding to be measured.
  if (message.length * 3 <= liveClientMessageMaxBytes) {
    return message;
  }
  return new TextEncoder().encode(message).length <= liveClientMessageMaxBytes
    ? message
    : undefined;
};
