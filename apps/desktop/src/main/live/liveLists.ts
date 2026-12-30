import {
  type LiveHello,
  liveCheckIntervalSeconds,
  liveCloseCodes,
  liveHeartbeatSeconds,
  type LivePresence,
  type LivePresenceChange,
  liveTypingExpirySeconds,
  type WorkspaceLiveView,
  type WorkspacesView,
} from "@zeke/shared";
import type { SignedInSession } from "../accounts/Accounts.ts";
import type { Position } from "../cache/messageRuns.ts";
import { activeAccountIdOf } from "../workspaces/workspaceLists.ts";

/**
 * What the app knows about its live connections, and the rules `Live`
 * follows, as plain values and pure functions. The effects live elsewhere:
 * `Live.ts` keeps the connections and tells the window after every change,
 * `liveConnection.ts` runs each socket, and `ownSignals.ts` sends what the
 * person does.
 *
 * Rules:
 *
 * - There is one connection per workspace of the active confirmed account
 *   only (strict account-scoped mode): switching accounts closes the
 *   previous account's connections and opens the new active account's
 *   connections. Only a token the server confirmed this run
 *   is used (`wantedConnections`, over `Accounts.liveSessions`): a
 *   `signed-in` one, or one being checked again after it was, so that
 *   checking every account after one 401 does not close the other
 *   accounts' connections and blink them offline for everyone else. A
 *   check that drops the token, finds it someone else's or cannot reach
 *   the server ends them.
 * - A connection that drops reconnects by itself after a pause that grows
 *   from one second, doubling up to thirty, each with up to half of it
 *   added or taken away at random, so a thousand apps that lost the server
 *   together do not come back together (`reconnectDelayMillis` in
 *   `@zeke/shared/reconnectTimings`). A connection that stayed up for
 *   `stableAfterMillis` starts the pauses again from the shortest.
 * - When the network comes back, or the computer wakes, every connection is
 *   looked at once ({@link afterNetworkReturn}), so nobody waits out a pause
 *   that grew while there was no network. A server that closes everyone's
 *   connections causes no such event, so those pauses keep their randomness.
 * - Each close code has its own answer (`reactionToClose`); see the code
 *   list in `packages/shared/src/Live.ts`.
 * - A token the server refused (401, or the room's "session ended") is not
 *   used again by itself (`refusedTokens`): `Accounts`, the one place that
 *   drops a token, checks it again, and if the server confirms it the
 *   connection would otherwise reconnect, be refused again, and loop when
 *   the server disagrees with itself. Only the window's refresh (when it
 *   gets focus) uses it again.
 * - Presence is what the room said last: the latest `Hello` snapshot,
 *   which replaces everything known (the room sends one when the socket
 *   opens and again after every passed check, so a lost change is put
 *   right then), and each `Presence` change after it; someone the room
 *   says is `hidden` is forgotten. It is all forgotten whenever the
 *   connection drops, so the window never shows a stale dot. A guest sees
 *   dots only for people who are connected: the room never tells a guest
 *   `offline`, and `liveForView` leaves it out for a guest anyway.
 * - A connection that is `stopped` never shows "Reconnecting…": nothing
 *   is trying to reconnect it.
 * - Typing lasts `liveTypingExpirySeconds` after the last `typing: true`,
 *   until `typing: false`, or until a message from that person lands after
 *   it started. Typing in a thread (`ThreadTyping`) is kept apart from
 *   typing in the channel, by its parent (`TypingPlace`), so neither ever
 *   shows as the other. It is never stored anywhere else, nor logged.
 */

/** A connection's key: one account's view of one workspace. */
export const connectionKey = (accountId: string, workspaceId: string) =>
  `${accountId} ${workspaceId}`;

/** A connection the app should hold, with the token to open it with. */
export interface WantedConnection {
  readonly key: string;
  readonly accountId: string;
  readonly workspaceId: string;
  readonly token: string;
}

/**
 * The connections the app should hold: every workspace of the active account
 * only, when that account has a confirmed session in `sessions`
 * (`Accounts.liveSessions`) whose token the server has not refused.
 */
export const wantedConnections = (
  workspaces: WorkspacesView,
  sessions: ReadonlyArray<SignedInSession>,
  refusedTokens: ReadonlySet<string>,
): ReadonlyArray<WantedConnection> => {
  const activeAccountId = activeAccountIdOf(workspaces);
  if (activeAccountId === null) {
    return [];
  }
  const session = sessions.find((candidate) => candidate.accountId === activeAccountId);
  if (session === undefined || refusedTokens.has(session.token)) {
    return [];
  }
  const list = workspaces.accounts.find((account) => account.accountId === activeAccountId);
  return (list?.workspaces ?? []).map((workspace) => ({
    key: connectionKey(session.accountId, workspace.id),
    accountId: session.accountId,
    workspaceId: workspace.id,
    token: session.token,
  }));
};

/**
 * The pause before the next call to the check route: between 80% and 100%
 * of `liveCheckIntervalSeconds`, at random, so the connections of one app
 * do not check together, and each checks well before the room's deadline.
 */
export const checkDelayMillis = (random: number) =>
  Math.round(liveCheckIntervalSeconds * 1000 * (0.8 + 0.2 * random));

/** How often the app sends `ping`: the room counts an app silent for a few of these as gone. */
export const heartbeatMillis = liveHeartbeatSeconds * 1000;

/**
 * How long a connection may be down before the window says
 * "Reconnecting…": a quick reconnect, or the first connection at start-up,
 * shows nothing.
 */
export const reconnectingAfterMillis = 5000;

/**
 * The longest random wait before the app acts on the network's return: an
 * office's Wi-Fi brings everyone back at the same moment. Half a second
 * spreads a hundred apps to some twenty per tenth of a second, and is
 * still too short to notice. It also makes one of the reports of several
 * windows and of the computer waking, which come together.
 */
export const networkReturnSpreadMillis = 500;

/**
 * How often the app may act on the network's return: at most
 * `networkReturnLimit` times in any `networkReturnWindowMillis`, since each
 * time cuts the pauses short. A return past the limit waits until the
 * window allows it and is never dropped; the pauses go on meanwhile.
 */
export const networkReturnLimit = 2;
export const networkReturnWindowMillis = 30_000;

/**
 * The wait before acting on the network's return at `now`, after having
 * acted at the times in `acted` (oldest first). `random` is between 0 and 1.
 * Never longer than the window, also when the clock was set back.
 */
export const networkReturnDelayMillis = (
  acted: ReadonlyArray<number>,
  now: number,
  random: number,
) => {
  const oldest = acted.at(-networkReturnLimit);
  const allowedIn =
    oldest === undefined
      ? 0
      : Math.min(networkReturnWindowMillis, Math.max(0, oldest + networkReturnWindowMillis - now));
  return allowedIn + Math.round(networkReturnSpreadMillis * random);
};

/**
 * How long the room may hold a socket that died unseen: three heartbeats
 * (`heartbeatSilenceMilliseconds` in the server's `roomRouting.ts`).
 */
const roomHoldsDeadMillis = 3 * liveHeartbeatSeconds * 1000;

/** `opens` (when a connection's sockets opened) without those the room must have let go of by `now`. */
export const recentOpens = (opens: ReadonlyArray<number>, now: number) =>
  opens.filter((at) => at <= now && now - at < roomHoldsDeadMillis);

/**
 * How many recent opens a connection may have for the network's return to
 * still touch it. Every socket a flapping network kills unseen keeps a place
 * in the room, and past ten places the room closes the person's idle
 * computer, which then stays away until someone uses it. So a return cuts
 * a pause short only until the second open, and the pauses after it grow
 * with every open: no more opens than the pauses alone allow at worst.
 */
const flappingOpens = 2;

/**
 * How long an open socket has to answer the `ping` sent when the network
 * came back: a socket may outlive a short outage, or be dead with nothing
 * closing it. Shorter than `pongWithinMillis`, since here it is likely
 * dead, and still several round trips of a slow network with a lost packet.
 */
export const networkReturnPongMillis = 5000;

/**
 * After that wait, how long an answer that already arrived gets to be
 * read: a main thread that was blocked runs the timer before the input.
 */
export const networkReturnReadMillis = 50;

/**
 * How long before the report of a return a try may have begun and still
 * use the new network: the window's focus and the computer waking come at
 * the same moment, in any order. An older try may hang until its deadline.
 */
const sameMomentMillis = 250;

/**
 * What the network's return does to a connection:
 *
 * - `restart`: it waits out a pause, or its try began before the return and
 *   may hang until its deadline.
 * - `ping`: it is open. A healthy one must not reconnect or load again, so
 *   it only has to answer.
 * - `keep-trying`: its try began with the return or after it. It goes on,
 *   with short pauses should it fail.
 * - `leave`: it keeps opening and dropping (`flappingOpens`), or it is
 *   `stopped`. The network did not stop that one: a refused token stays
 *   refused, and two apps that push each other out would start again. Only
 *   the window's focus tries it.
 */
export const afterNetworkReturn = (
  connection: {
    readonly status: ConnectionStatus;
    readonly triedAt: number;
    readonly opens: ReadonlyArray<number>;
  },
  reportedAt: number,
  now: number,
): "restart" | "ping" | "keep-trying" | "leave" => {
  if (
    connection.status === "stopped" ||
    recentOpens(connection.opens, now).length >= flappingOpens
  ) {
    return "leave";
  }
  if (connection.status === "open") {
    return "ping";
  }
  // A try from the future began before the clock was set back.
  return connection.status === "opening" &&
    connection.triedAt <= now &&
    connection.triedAt >= reportedAt - sameMomentMillis
    ? "keep-trying"
    : "restart";
};

/** How long the app waits for the channel on screen to settle before sending `Viewing`. */
export const viewingSettleMillis = 300;

/**
 * What the app does after the room closed a connection with `code`:
 *
 * - `reconnect-now`: the room's check deadline passed. Reconnect at once,
 *   which checks again; only a repeat in a row waits.
 * - `access-ended`: the person left, was removed, or their guest access
 *   ended. Load the workspaces again to be sure, and reconnect only if the
 *   workspace is still there.
 * - `session-ended`: the session ended. `Accounts` checks it; the token is
 *   not used again by itself.
 * - `stopped`: the room closed it to make room for another connection of
 *   the person's. Do not reconnect by itself, or two apps of the same
 *   person would push each other out in a loop, each reload of the screen
 *   after the other; the window's refresh (it got focus) tries again.
 * - `reconnect-later`: anything else, a policy violation included (a bug
 *   in the app): reconnect after the growing pause.
 */
export type CloseReaction =
  "reconnect-now" | "access-ended" | "session-ended" | "stopped" | "reconnect-later";

export const reactionToClose = (code: number): CloseReaction => {
  switch (code) {
    case liveCloseCodes.checkAgain:
      return "reconnect-now";
    case liveCloseCodes.accessEnded:
      return "access-ended";
    case liveCloseCodes.sessionEnded:
      return "session-ended";
    case liveCloseCodes.tooManyConnections:
      return "stopped";
    default:
      return "reconnect-later";
  }
};

/** `map` without `key`. */
export const withoutKey = <V>(map: ReadonlyMap<string, V>, key: string): ReadonlyMap<string, V> => {
  const next = new Map(map);
  next.delete(key);
  return next;
};

/** Each person's presence, by user id. */
export type PresenceMap = ReadonlyMap<string, LivePresence>;

/**
 * The presence the `Hello` snapshot gives, in place of anything known
 * before. Anyone missing is offline or not visible.
 */
export const presenceFromHello = (hello: LiveHello): PresenceMap =>
  new Map(hello.people.map((person) => [person.userId, person.presence]));

/**
 * `presence` with one person's new presence, or without them when the room
 * says the person may no longer see them (`hidden`): a dot of any colour
 * would still say something about them.
 */
export const withPresence = (
  presence: PresenceMap,
  userId: string,
  value: LivePresenceChange,
): PresenceMap => {
  const next = new Map(presence);
  if (value === "hidden") {
    next.delete(userId);
  } else {
    next.set(userId, value);
  }
  return next;
};

/**
 * Where someone types: a channel's own text box (`parentMessageId: null`),
 * or the text box of the thread of `parentMessageId` in it.
 */
export interface TypingPlace {
  readonly channelId: string;
  readonly parentMessageId: string | null;
}

/** Whether two places are the same text box. */
export const isSamePlace = (left: TypingPlace, right: TypingPlace) =>
  left.channelId === right.channelId && left.parentMessageId === right.parentMessageId;

/** Someone typing somewhere. Times are epoch milliseconds. */
export interface TypingEntry extends TypingPlace {
  readonly userId: string;
  readonly expiresAt: number;
  /**
   * How far the app knew the channel when they started typing, by
   * position (`Messages.newestLoadedIn`): a message from them past it ends
   * their typing. Infinity when
   * the app did not know, so only time or `typing: false` ends it.
   */
  readonly sincePosition: Position;
}

/**
 * `userId` is typing in `place` at `now`: their entry lasts another
 * `liveTypingExpirySeconds`, and keeps the position it started at.
 */
export const startTyping = (
  entries: ReadonlyArray<TypingEntry>,
  place: TypingPlace,
  userId: string,
  now: number,
  sincePosition: Position,
): ReadonlyArray<TypingEntry> => {
  const existing = entries.find((entry) => isSamePlace(entry, place) && entry.userId === userId);
  const expiresAt = now + liveTypingExpirySeconds * 1000;
  if (existing !== undefined) {
    return entries.map((entry) => (entry === existing ? { ...entry, expiresAt } : entry));
  }
  return [
    ...entries,
    {
      channelId: place.channelId,
      parentMessageId: place.parentMessageId,
      userId,
      expiresAt,
      sincePosition,
    },
  ];
};

/** `userId` stopped typing in `place`. */
export const stopTyping = (
  entries: ReadonlyArray<TypingEntry>,
  place: TypingPlace,
  userId: string,
): ReadonlyArray<TypingEntry> =>
  entries.filter((entry) => !isSamePlace(entry, place) || entry.userId !== userId);

/** The entries still typing at `now`. */
export const withoutExpired = (
  entries: ReadonlyArray<TypingEntry>,
  now: number,
): ReadonlyArray<TypingEntry> => entries.filter((entry) => entry.expiresAt > now);

/**
 * The entries of `channelId`, in it or one of its threads, whose person
 * has not posted in the text box they type in since they started: a
 * message of the main list ends typing in the channel's own box, a reply
 * (also one sent to the main list too) typing in its thread's.
 * `newestPosts` is each author's newest loaded message there, by text box
 * and user id (`Messages.newestPostsIn`).
 */
export const withoutTypersWhoPosted = (
  entries: ReadonlyArray<TypingEntry>,
  channelId: string,
  newestPosts: ReadonlyMap<string | null, ReadonlyMap<string, Position>>,
): ReadonlyArray<TypingEntry> =>
  entries.filter(
    (entry) =>
      entry.channelId !== channelId ||
      (newestPosts.get(entry.parentMessageId)?.get(entry.userId) ?? Number.NEGATIVE_INFINITY) <=
        entry.sincePosition,
  );

/**
 * Who is typing in `place`, oldest first, never the person themselves
 * (`selfId`): in the channel's own text box, or in one thread's.
 */
export const typersIn = (
  entries: ReadonlyArray<TypingEntry>,
  place: TypingPlace,
  selfId: string,
): ReadonlyArray<string> =>
  entries
    .filter((entry) => isSamePlace(entry, place) && entry.userId !== selfId)
    .map((entry) => entry.userId);

/** Who is typing in each thread of `channelId`, one entry per thread, never `selfId`. */
const threadTypersIn = (entries: ReadonlyArray<TypingEntry>, channelId: string, selfId: string) => {
  const threads = new Set(
    entries
      .filter((entry) => entry.channelId === channelId && entry.userId !== selfId)
      .flatMap((entry) => (entry.parentMessageId === null ? [] : [entry.parentMessageId])),
  );
  return [...threads].map((parentMessageId) => ({
    parentMessageId,
    userIds: typersIn(entries, { channelId, parentMessageId }, selfId),
  }));
};

/**
 * Where one connection stands.
 *
 * - `opening`: a socket is opening.
 * - `open`: the socket is open.
 * - `waiting`: paused before the next try.
 * - `stopped`: not trying, until the workspaces or the account say more,
 *   or the window gets focus.
 */
export type ConnectionStatus = "opening" | "open" | "waiting" | "stopped";

/** One connection, as `Live` keeps it. */
export interface LiveConnection extends WantedConnection {
  readonly status: ConnectionStatus;
  /** Whether it has not been open for longer than `reconnectingAfterMillis`. */
  readonly downForLong: boolean;
  /** What the room said about presence; `undefined` until its `Hello`. */
  readonly presence: PresenceMap | undefined;
  readonly typing: ReadonlyArray<TypingEntry>;
}

/** A new connection, not open yet. */
export const newConnection = (wanted: WantedConnection): LiveConnection => ({
  ...wanted,
  status: "opening",
  downForLong: false,
  presence: undefined,
  typing: [],
});

/**
 * The connection with its socket gone: presence and typing are forgotten,
 * since nothing keeps them up to date any more.
 */
export const connectionDown = <Connection extends LiveConnection>(
  connection: Connection,
  status: Exclude<ConnectionStatus, "open">,
): Connection => ({ ...connection, status, presence: undefined, typing: [] });

/**
 * The live state of the selected workspace, as the window sees it. `null`
 * when nothing is selected, or no connection is held for it (no server,
 * an account the server has not confirmed this run, or a refused token).
 */
export const liveForView = (
  connection: LiveConnection | undefined,
  options: {
    /** The person's role there: a guest hears about fewer people. */
    readonly isGuest: boolean;
    /** The channel on screen, if it is in this workspace. */
    readonly channelOnScreen: string | undefined;
  },
): WorkspaceLiveView | null => {
  if (connection === undefined) {
    return null;
  }
  const isOpen = connection.status === "open";
  const { presence } = connection;
  const { channelOnScreen, isGuest } = options;
  // Nothing tries to reconnect a stopped connection (see
  // `ConnectionStatus`), so it never says "Reconnecting…".
  const reconnecting = connection.status !== "stopped" && connection.downForLong;
  return {
    accountId: connection.accountId,
    workspaceId: connection.workspaceId,
    connection: isOpen ? "connected" : reconnecting ? "reconnecting" : "connecting",
    presence:
      isOpen && presence !== undefined
        ? [...presence]
            // A guest sees dots only for people who are connected: whether
            // they heard someone go offline would depend on when they
            // connected (the room tells a guest `hidden` instead).
            .filter(([, value]) => !isGuest || value !== "offline")
            .map(([userId, value]) => ({ userId, presence: value }))
        : null,
    othersOffline: isOpen && presence !== undefined && !isGuest,
    typing:
      channelOnScreen === undefined
        ? null
        : {
            channelId: channelOnScreen,
            // An account id is the person's Better Auth user id, the id
            // the room names people by.
            userIds: isOpen
              ? typersIn(
                  connection.typing,
                  { channelId: channelOnScreen, parentMessageId: null },
                  connection.accountId,
                )
              : [],
            threads: isOpen
              ? threadTypersIn(connection.typing, channelOnScreen, connection.accountId)
              : [],
          },
  };
};
