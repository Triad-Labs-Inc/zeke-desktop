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
  type WorkspaceRole,
} from "@zeke/shared";
import { Predicate } from "effect";

/**
 * The rules of a workspace's room, as pure functions: plain values in,
 * "send these notices to these connections, close these" out. `Room.ts`
 * holds the state, applies what these functions answer, and stores it so it
 * survives hibernation; these functions never touch Cloudflare, so the tests
 * run them directly.
 *
 * What the room knows about a person (a {@link RoomMember}, the "routing
 * note") comes from Postgres through the Worker, and may be up to
 * `liveCheckDeadlineSeconds` stale. It is a routing hint, never an answer
 * about access: notices carry no message text, and the app reads everything
 * through the server's routes, which check Postgres again. So a stale note
 * can leak at most "something happened in channel X", "someone is typing"
 * or "someone is online", and only until the next check.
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
 *   the people in a renamed channel.
 * - `MembersChanged`: every connection.
 * - `Presence` and the presence in `Hello`: a non-guest hears about
 *   everyone, a guest only about people who share a channel with them (and
 *   themselves).
 *
 * Every function delivers only to a connection that is still live (see
 * {@link closingDue}), so a connection past its deadline hears nothing even
 * before the alarm closes it.
 */

/** What the room knows about one person: their routing note. Times are epoch milliseconds. */
export interface RoomMember {
  readonly userId: string;
  readonly role: WorkspaceRole;
  /** A guest's end date, or `null`. */
  readonly accessEndsAt: number | null;
  /** The channels they are in. */
  readonly channelIds: ReadonlyArray<string>;
}

/** One open WebSocket. Times are epoch milliseconds. */
export interface RoomConnection {
  /** Made by the room when the connection opens. */
  readonly connectionId: string;
  readonly userId: string;
  /** The id of the session it was opened with: never the token. */
  readonly sessionId: string;
  readonly sessionExpiresAt: number;
  /** When the Worker last read this person's note for this session. */
  readonly checkedAt: number;
  /** The channel the app says is on screen. */
  readonly viewing: string | null;
  readonly presence: "online" | "away";
}

/** Everything the room knows. Members are kept only while they have a connection. */
export interface RoomState {
  readonly connections: ReadonlyMap<string, RoomConnection>;
  readonly members: ReadonlyMap<string, RoomMember>;
}

export const emptyRoom: RoomState = { connections: new Map(), members: new Map() };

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
 *   `channelsChangedFor` their channel list changed, and everyone that the
 *   members changed when `membersChanged`.
 * - `AccessEnded`: these people left or were removed: close their
 *   connections and tell everyone else the members changed.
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
      readonly membersChanged: boolean;
    }
  | { readonly kind: "AccessEnded"; readonly userIds: ReadonlyArray<string> }
  | { readonly kind: "SessionEnded"; readonly sessionId: string };

/** What the check route hands the room: the person's note, read again, and the session it checked. */
export interface RoomCheck {
  readonly note: RoomMember;
  readonly sessionId: string;
  readonly sessionExpiresAt: number;
}

const checkDeadlineMilliseconds = liveCheckDeadlineSeconds * 1000;

const closeReasons = {
  accessEnded: "access ended",
  checkAgain: "check again",
  sessionEnded: "session ended",
  policyViolation: "message not allowed",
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
 * When the room must next look at its connections: the earliest guest end
 * date, session expiry or check deadline of any connection, or `undefined`
 * when it has none. The room sets its alarm to it.
 */
export const nextAlarmAt = (state: RoomState): number | undefined => {
  let earliest: number | undefined;
  for (const connection of state.connections.values()) {
    const accessEndsAt = state.members.get(connection.userId)?.accessEndsAt ?? null;
    const times = [connection.sessionExpiresAt, connection.checkedAt + checkDeadlineMilliseconds];
    if (accessEndsAt !== null) {
      times.push(accessEndsAt);
    }
    for (const time of times) {
      earliest = earliest === undefined ? time : Math.min(earliest, time);
    }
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

/** Each person's presence: `online` if any of their live connections is, else `away`. */
const presenceByUser = (state: RoomState, now: number) => {
  const presence = new Map<string, "online" | "away">();
  for (const { connection } of liveConnections(state, now)) {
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

/** The presence of everyone `viewer` may see. */
const visiblePresence = (
  state: RoomState,
  presence: ReadonlyMap<string, "online" | "away">,
  viewer: RoomMember,
) => {
  const visible = new Map<string, "online" | "away">();
  for (const [userId, value] of presence) {
    const subject = state.members.get(userId);
    if (subject !== undefined && maySeePresence(viewer, subject)) {
      visible.set(userId, value);
    }
  }
  return visible;
};

/**
 * The `Presence` notices a change from `before` to `after` causes: for every
 * connection live in both, each person whose visible presence changed,
 * `offline` for someone who left its view. A new connection is left out (it
 * gets `Hello`), and so is one that is closing.
 *
 * It compares whole views, so a change in what a guest may see (they were
 * added to a channel) is covered the same way as someone coming online.
 */
const presenceChanges = (before: RoomState, after: RoomState, now: number): Array<Delivery> => {
  const presenceBefore = presenceByUser(before, now);
  const presenceAfter = presenceByUser(after, now);
  const deliveries: Array<Delivery> = [];
  for (const { connection, member } of liveConnections(after, now)) {
    const memberBefore = before.members.get(member.userId);
    const connectionBefore = before.connections.get(connection.connectionId);
    if (
      memberBefore === undefined ||
      connectionBefore === undefined ||
      closingDue(before, connectionBefore, now) !== undefined
    ) {
      continue;
    }
    const seenBefore = visiblePresence(before, presenceBefore, memberBefore);
    const seenAfter = visiblePresence(after, presenceAfter, member);
    for (const [userId, presence] of seenAfter) {
      if (seenBefore.get(userId) !== presence) {
        deliveries.push({
          connectionId: connection.connectionId,
          notice: { _tag: "Presence", userId, presence },
        });
      }
    }
    for (const userId of seenBefore.keys()) {
      if (!seenAfter.has(userId)) {
        deliveries.push({
          connectionId: connection.connectionId,
          notice: { _tag: "Presence", userId, presence: "offline" },
        });
      }
    }
  }
  return deliveries;
};

/** `state` without the connections `closings` names, and without members left with no connection. */
const withoutConnections = (state: RoomState, closings: ReadonlyArray<Closing>): RoomState => {
  if (closings.length === 0) {
    return state;
  }
  const closed = new Set(closings.map((closing) => closing.connectionId));
  const connections = new Map(
    [...state.connections].filter(([connectionId]) => !closed.has(connectionId)),
  );
  const connectedUsers = new Set([...connections.values()].map((connection) => connection.userId));
  const members = new Map([...state.members].filter(([userId]) => connectedUsers.has(userId)));
  return { connections, members };
};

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
    deliveries: [...presenceChanges(state, after, now), ...deliveries(after)],
    closings,
  };
};

/** Nothing happens. */
const unchanged = (state: RoomState): RoomOutcome => ({ state, deliveries: [], closings: [] });

/**
 * A connection opens, with the person's note as the Worker read it at
 * `now`. It gets `Hello` with everyone it may see; the others hear that the
 * person came online.
 */
export const connect = (
  state: RoomState,
  input: { readonly connection: RoomConnection; readonly member: RoomMember },
  now: number,
): RoomOutcome => {
  const after: RoomState = {
    connections: new Map(state.connections).set(input.connection.connectionId, input.connection),
    members: new Map(state.members).set(input.member.userId, input.member),
  };
  const people: Array<LivePersonPresence> = [
    ...visiblePresence(after, presenceByUser(after, now), input.member),
  ].map(([userId, presence]) => ({ userId, presence }));
  return {
    state: after,
    deliveries: [
      {
        connectionId: input.connection.connectionId,
        notice: { _tag: "Hello", protocolVersion: liveProtocolVersion, people },
      },
      ...presenceChanges(state, after, now),
    ],
    closings: [],
  };
};

/** A connection closed by itself (the app closed it, or it failed). */
export const disconnect = (state: RoomState, connectionId: string, now: number): RoomOutcome => {
  if (!state.connections.has(connectionId)) {
    return unchanged(state);
  }
  const after = withoutConnections(state, [{ connectionId, code: 1000, reason: "" }]);
  return { state: after, deliveries: presenceChanges(state, after, now), closings: [] };
};

/** The room closes one connection itself: it broke the message rules, or its attachment is unreadable. */
export const closeConnection = (state: RoomState, closing: Closing, now: number): RoomOutcome =>
  state.connections.has(closing.connectionId)
    ? closeConnections(state, [closing], now)
    : { state, deliveries: [], closings: [closing] };

/** Connections past their guest end date, session expiry or check deadline at `now` are closed. */
export const expire = (state: RoomState, now: number): RoomOutcome => {
  const closings = [...state.connections.values()]
    .map((connection) => closingDue(state, connection, now))
    .filter((closing) => closing !== undefined);
  return closings.length === 0 ? unchanged(state) : closeConnections(state, closings, now);
};

/** The connections of `userIds`, closed with `code`. */
const closingsOfUsers = (
  state: RoomState,
  userIds: ReadonlyArray<string>,
  code: number,
  reason: string,
): Array<Closing> => {
  const users = new Set(userIds);
  return [...state.connections.values()]
    .filter((connection) => users.has(connection.userId))
    .map((connection) => ({ connectionId: connection.connectionId, code, reason }));
};

/** Replaces the notes of people who have a connection here; notes of anyone else are not kept. */
const withNotes = (state: RoomState, notes: ReadonlyArray<RoomMember>): RoomState => {
  const members = new Map(state.members);
  for (const note of notes) {
    if (members.has(note.userId)) {
      members.set(note.userId, note);
    }
  }
  return { connections: state.connections, members };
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

/** Some people's channel lists changed. */
const channelsChanged = (
  state: RoomState,
  command: Extract<RoomCommand, { readonly kind: "ChannelsChanged" }>,
  now: number,
): RoomOutcome => {
  const users = new Set(command.userIds);
  return {
    state,
    deliveries: deliverTo(
      state,
      now,
      { _tag: "ChannelsChanged" },
      (_connection, member) =>
        users.has(member.userId) ||
        (command.inChannel !== null && member.channelIds.includes(command.inChannel)),
    ),
    closings: [],
  };
};

/** Newer notes from Postgres. */
const notesRefreshed = (
  state: RoomState,
  command: Extract<RoomCommand, { readonly kind: "NotesRefreshed" }>,
  now: number,
): RoomOutcome => {
  const after = withNotes(state, command.notes);
  const users = new Set(command.channelsChangedFor);
  return {
    state: after,
    deliveries: [
      ...presenceChanges(state, after, now),
      ...deliverTo(after, now, { _tag: "ChannelsChanged" }, (_connection, member) =>
        users.has(member.userId),
      ),
      ...(command.membersChanged
        ? deliverTo(after, now, { _tag: "MembersChanged" }, () => true)
        : []),
    ],
    closings: [],
  };
};

/** What the room does with a command from the Worker. */
export const applyCommand = (state: RoomState, command: RoomCommand, now: number): RoomOutcome => {
  if (command.kind === "ChannelMessage") {
    return channelMessage(state, command, now);
  }
  if (command.kind === "ChannelsChanged") {
    return channelsChanged(state, command, now);
  }
  if (command.kind === "NotesRefreshed") {
    return notesRefreshed(state, command, now);
  }
  if (command.kind === "AccessEnded") {
    return closeConnections(
      state,
      closingsOfUsers(state, command.userIds, liveCloseCodes.accessEnded, closeReasons.accessEnded),
      now,
      (after) => deliverTo(after, now, { _tag: "MembersChanged" }, () => true),
    );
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
 * The check route read the person's note again: it replaces the one held,
 * and every connection opened with the checked session counts as checked
 * at `now`, with the session's new expiry. Nothing changes for a person
 * with no connection here.
 */
export const check = (state: RoomState, input: RoomCheck, now: number): RoomOutcome => {
  if (!state.members.has(input.note.userId)) {
    return unchanged(state);
  }
  const connections = new Map(state.connections);
  for (const connection of state.connections.values()) {
    if (connection.userId === input.note.userId && connection.sessionId === input.sessionId) {
      connections.set(connection.connectionId, {
        ...connection,
        checkedAt: now,
        sessionExpiresAt: input.sessionExpiresAt,
      });
    }
  }
  const after = withNotes({ connections, members: state.members }, [input.note]);
  return { state: after, deliveries: presenceChanges(state, after, now), closings: [] };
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
  };
  return { state: after, deliveries: presenceChanges(state, after, now), closings: [] };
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
