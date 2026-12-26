import {
  openWithinMillis,
  pauseBeforeReconnect,
  pongWithinMillis,
  stableAfterMillis,
} from "@zeke/shared/reconnectTimings";
import type { ApiResult } from "./apiClient.ts";
import { liveSocketUrl } from "./apiClient.ts";
import {
  liveCheckIntervalSeconds,
  liveCloseCodes,
  liveHeartbeatSeconds,
  type LiveNotice,
  livePing,
  type LivePresence,
  liveTypingExpirySeconds,
  readLiveNotice,
} from "./liveNotices.ts";
import type { WorkspaceRole } from "./wire.ts";

/**
 * One workspace's live connection on the phone: the WebSocket to its room,
 * the heartbeat and the regular check that keep it, and what to do after it
 * ends. It follows the desktop app's `liveConnection.ts` and `liveLists.ts`
 * (same timings, same answer to each close code) with one phone rule on
 * top: the connection closes when iOS sends the app to the background, so
 * it never shows the person online from a pocket nor spends battery, and
 * opens again with a catch-up when the app comes back.
 *
 * Plain TypeScript over injected services, so Vitest drives it with a fake
 * socket and a fake clock. Nothing here logs a token or a notice.
 */

/** The socket as the room needs it; `platform/mobileWebSocket.ts` makes React Native's. */
export interface LiveSocket {
  readonly send: (text: string) => void;
  readonly close: (code?: number) => void;
}

export interface LiveSocketHandlers {
  readonly onOpen: () => void;
  readonly onMessage: (text: string) => void;
  /** Called once, when the socket ended for any reason, with its close code (1006 for a failure). */
  readonly onClose: (code: number) => void;
}

/** Opens a socket to `url` with the token in its `Authorization` header, never in the URL. */
export type WebSocketFactory = (
  url: string,
  token: string,
  handlers: LiveSocketHandlers,
) => LiveSocket;

/** iOS's app state, as React Native's `AppState` names it. */
export type AppActivityState = "active" | "inactive" | "background";

export interface AppActivity {
  readonly current: () => AppActivityState;
  readonly subscribe: (listener: (state: AppActivityState) => void) => () => void;
}

/** Runs `callback` after `ms`; the answer cancels it. */
export type SetTimer = (callback: () => void, ms: number) => () => void;

export interface LiveServices {
  readonly openSocket: WebSocketFactory;
  readonly appActivity: AppActivity;
  readonly setTimer: SetTimer;
  /** A number in [0, 1), for the jitter of pauses and checks. */
  readonly random: () => number;
}

/**
 * - `connecting`: the first try, or the one after coming back to the app.
 * - `connected`: the socket is open.
 * - `reconnecting`: it dropped, and a new try is waiting or under way.
 * - `offline`: no try will come by itself (in the background, or the room
 *   refused it); `retry` or coming back to the app tries again where that
 *   makes sense.
 */
export type LiveStatus = "connecting" | "connected" | "reconnecting" | "offline";

export interface LiveRoomSnapshot {
  readonly status: LiveStatus;
  /** What the room last said of each person; {@link othersOffline} says what a missing one is. */
  readonly presence: ReadonlyMap<string, LivePresence>;
  /** Whether this connection's `Hello` came: before it, and without one, `presence` says nothing. */
  readonly presenceKnown: boolean;
  /** The people typing in each channel, by channel id. */
  readonly typing: ReadonlyMap<string, ReadonlyArray<string>>;
}

/**
 * Whether anyone missing from `live.presence` is surely offline. The room
 * names everyone connected, but to a guest only people who share a channel
 * with them, and never says `offline` to one: a guest cannot know.
 */
export const othersOffline = (
  live: Pick<LiveRoomSnapshot, "presenceKnown">,
  role: WorkspaceRole | null,
) => live.presenceKnown && role !== null && role !== "guest";

export interface LiveRoomOptions {
  readonly serverOrigin: string;
  readonly workspaceId: string;
  readonly token: string;
  readonly services: LiveServices;
  readonly now: () => number;
  readonly checkLive: (token: string, workspaceId: string) => Promise<ApiResult<unknown>>;
  /** Every notice but presence and typing, which the room keeps in its snapshot. */
  readonly onNotice: (notice: LiveNotice) => void;
  readonly onChange: (snapshot: LiveRoomSnapshot) => void;
  /** The connection came back after a gap: load what may have been missed. */
  readonly onCatchUp: () => void;
  /** The person's access to the workspace ended: load the workspaces again. */
  readonly onAccessEnded: () => void;
  /** The session ended: check the account before anything else. */
  readonly onSessionEnded: () => void;
}

const heartbeatMillis = liveHeartbeatSeconds * 1000;

/** `checkDelayMillis`: the pause before the next check, 80% to 100% of the interval. */
export const checkDelayMillis = (random: number) =>
  Math.round(liveCheckIntervalSeconds * 1000 * (0.8 + 0.2 * random));

/** What to do after a connection ended (`reactionToClose` in the desktop app). */
type EndReaction =
  "reconnect-now" | "reconnect-later" | "access-ended" | "session-ended" | "too-many-connections";

export const reactionToClose = (code: number): EndReaction => {
  switch (code) {
    case liveCloseCodes.checkAgain:
      return "reconnect-now";
    case liveCloseCodes.accessEnded:
      return "access-ended";
    case liveCloseCodes.sessionEnded:
      return "session-ended";
    case liveCloseCodes.tooManyConnections:
      return "too-many-connections";
    default:
      // A policy violation (a bug in the app), a deploy or a network change.
      return "reconnect-later";
  }
};

/** What a failed check, or the check after a socket that never opened, says to do. */
const reactionToCheck = (result: ApiResult<unknown>): EndReaction | null => {
  if (result.ok) {
    return null;
  }
  if (result.error.kind === "unauthorized") {
    return "session-ended";
  }
  if (result.error.kind === "refused" && result.error.tag === "WorkspaceNotFound") {
    return "access-ended";
  }
  return null;
};

const typingKey = (channelId: string, userId: string) => `${channelId}\n${userId}`;

const emptyPresence: ReadonlyMap<string, LivePresence> = new Map();
const emptyTyping: ReadonlyMap<string, ReadonlyArray<string>> = new Map();

export const createLiveRoom = (options: LiveRoomOptions) => {
  const { services, now } = options;
  const url = liveSocketUrl(options.serverOrigin, options.workspaceId);

  let snapshot: LiveRoomSnapshot = {
    status: "connecting",
    presence: emptyPresence,
    presenceKnown: false,
    typing: emptyTyping,
  };
  let started = false;
  let stopped = false;
  let foreground = true;
  /** Why no try comes by itself, or `null` while the room may connect. */
  let halted: "access-ended" | "session-ended" | "too-many-connections" | null = null;
  /** Grows with every socket and every stop, so a late callback or check answer is dropped. */
  let epoch = 0;
  let socket: LiveSocket | null = null;
  let isOpen = false;
  let openedAt = 0;
  let heardAt = 0;
  let everOpened = false;
  // Catch up on the first open too so changes between initial HTTP reads and
  // the first WebSocket handshake (or an offline launch) are never missed.
  let catchUpOnOpen = true;
  /** Failed tries in a row, for the pause. */
  let attempt = 0;
  /** Timers of the socket in hand: the open deadline, the heartbeat, the check. */
  const socketTimers = new Set<() => void>();
  let cancelReconnect: (() => void) | null = null;
  const typingTimers = new Map<string, () => void>();
  let stopActivity: (() => void) | undefined;

  const scheduleSocketTimer = (fn: () => void, ms: number) => {
    let cancel: (() => void) | undefined;
    cancel = services.setTimer(() => {
      if (cancel !== undefined) {
        socketTimers.delete(cancel);
      }
      fn();
    }, ms);
    socketTimers.add(cancel);
  };

  const publish = (change: Partial<LiveRoomSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    options.onChange(snapshot);
  };

  const setTyping = (channelId: string, userId: string, typing: boolean) => {
    const key = typingKey(channelId, userId);
    typingTimers.get(key)?.();
    typingTimers.delete(key);
    const others = (snapshot.typing.get(channelId) ?? []).filter((id) => id !== userId);
    const people = typing ? [...others, userId] : others;
    if (typing) {
      typingTimers.set(
        key,
        services.setTimer(
          () => setTyping(channelId, userId, false),
          liveTypingExpirySeconds * 1000,
        ),
      );
    }
    const next = new Map(snapshot.typing);
    if (people.length === 0) {
      next.delete(channelId);
    } else {
      next.set(channelId, people);
    }
    publish({ typing: next });
  };

  const clearTyping = () => {
    for (const cancel of typingTimers.values()) {
      cancel();
    }
    typingTimers.clear();
  };

  const heard = (text: string) => {
    heardAt = now();
    const notice = readLiveNotice(text);
    if (notice === undefined) {
      return;
    }
    switch (notice["_tag"]) {
      case "Hello":
        publish({
          presence: new Map(notice.people.map(({ userId, presence }) => [userId, presence])),
          presenceKnown: true,
        });
        // Its counts of who has each document open are for the Spaces.
        options.onNotice(notice);
        return;
      case "Presence": {
        const presence = new Map(snapshot.presence);
        if (notice.presence === "hidden") {
          presence.delete(notice.userId);
        } else {
          presence.set(notice.userId, notice.presence);
        }
        publish({ presence });
        return;
      }
      case "Typing":
        setTyping(notice.channelId, notice.userId, notice.typing);
        return;
      default:
        options.onNotice(notice);
    }
  };

  /** Forgets the socket in hand and everything that belonged to it. */
  const dropSocket = () => {
    epoch += 1;
    for (const cancel of socketTimers) {
      cancel();
    }
    socketTimers.clear();
    const closing = socket;
    socket = null;
    isOpen = false;
    closing?.close(1000);
    clearTyping();
    if (snapshot.presenceKnown || snapshot.presence.size > 0 || snapshot.typing.size > 0) {
      publish({ presence: emptyPresence, presenceKnown: false, typing: emptyTyping });
    }
  };

  const halt = (reason: NonNullable<typeof halted>) => {
    halted = reason;
    publish({ status: "offline" });
    if (reason === "session-ended") {
      options.onSessionEnded();
    } else if (reason === "access-ended") {
      options.onAccessEnded();
    }
  };

  const react = (reaction: EndReaction) => {
    if (reaction !== "reconnect-now" && reaction !== "reconnect-later") {
      halt(reaction);
      return;
    }
    const pause = pauseBeforeReconnect(reaction === "reconnect-now", attempt, services.random());
    attempt += 1;
    // Catch up whenever a connection recovers, including after an offline launch.
    catchUpOnOpen = true;
    publish({ status: "reconnecting" });
    if (pause === 0) {
      connect("reconnecting");
      return;
    }
    cancelReconnect = services.setTimer(() => {
      cancelReconnect = null;
      connect("reconnecting");
    }, pause);
  };

  /** The socket ended after it opened, with `reaction`. */
  const ended = (reaction: EndReaction) => {
    if (now() - openedAt >= stableAfterMillis) {
      attempt = 0;
    }
    dropSocket();
    react(reaction);
  };

  /**
   * The socket never opened. A WebSocket's failure says nothing of the
   * server's answer to the handshake, so the check route is asked: it
   * answers with the usual statuses, in the same order of checks.
   */
  const notOpened = async () => {
    dropSocket();
    publish({ status: "reconnecting" });
    const asked = epoch;
    const result = await options.checkLive(options.token, options.workspaceId);
    if (asked !== epoch || stopped || !foreground) {
      return;
    }
    react(reactionToCheck(result) ?? "reconnect-later");
  };

  const scheduleHeartbeat = (mine: number) => {
    scheduleSocketTimer(() => {
      if (mine !== epoch || socket === null) {
        return;
      }
      const pingedAt = now();
      socket.send(livePing);
      scheduleSocketTimer(() => {
        if (mine === epoch && heardAt < pingedAt) {
          // Asleep, or a dead network: nothing closes by itself.
          ended("reconnect-later");
        }
      }, pongWithinMillis);
      scheduleHeartbeat(mine);
    }, heartbeatMillis);
  };

  const scheduleCheck = (mine: number) => {
    scheduleSocketTimer(() => {
      void options.checkLive(options.token, options.workspaceId).then((result) => {
        if (mine !== epoch) {
          return;
        }
        const reaction = reactionToCheck(result);
        if (reaction === null) {
          scheduleCheck(mine);
        } else {
          ended(reaction);
        }
      });
    }, checkDelayMillis(services.random()));
  };

  const opened = (mine: number) => {
    isOpen = true;
    openedAt = now();
    heardAt = openedAt;
    publish({ status: "connected" });
    const catchUp = catchUpOnOpen;
    everOpened = true;
    catchUpOnOpen = false;
    scheduleHeartbeat(mine);
    scheduleCheck(mine);
    if (catchUp) {
      options.onCatchUp();
    }
  };

  function connect(status: "connecting" | "reconnecting") {
    if (stopped || !foreground || halted !== null || socket !== null) {
      return;
    }
    cancelReconnect?.();
    cancelReconnect = null;
    epoch += 1;
    const mine = epoch;
    publish({ status });
    const openedSocket = services.openSocket(url, options.token, {
      onOpen: () => {
        if (mine === epoch && !isOpen) {
          opened(mine);
        }
      },
      onMessage: (text) => {
        if (mine === epoch) {
          heard(text);
        }
      },
      onClose: (code) => {
        if (mine !== epoch) {
          return;
        }
        if (isOpen) {
          ended(reactionToClose(code));
        } else {
          void notOpened();
        }
      },
    });
    if (mine !== epoch) {
      return;
    }
    socket = openedSocket;
    scheduleSocketTimer(() => {
      if (mine === epoch && !isOpen) {
        void notOpened();
      }
    }, openWithinMillis);
  }

  const goBackground = () => {
    foreground = false;
    cancelReconnect?.();
    cancelReconnect = null;
    dropSocket();
    publish({ status: "offline" });
  };

  const comeBack = () => {
    foreground = true;
    if (halted === "too-many-connections") {
      // The room pushed this phone out for another of the person's apps;
      // coming back to the app is when to take its place again.
      halted = null;
    }
    if (halted !== null) {
      return;
    }
    const shouldCatchUp = everOpened || attempt > 0;
    attempt = 0;
    if (shouldCatchUp) {
      // Load what was missed at once, without waiting for the socket.
      options.onCatchUp();
    }
    catchUpOnOpen = !shouldCatchUp;
    connect("connecting");
  };

  const onActivity = (state: AppActivityState) => {
    if (stopped) {
      return;
    }
    // `inactive` is a passing state on iOS (Control Center, a call
    // banner, the app switcher): only `background` closes the connection.
    if (state === "background" && foreground) {
      goBackground();
    } else if (state === "active" && !foreground) {
      comeBack();
    }
  };

  return {
    getSnapshot: () => snapshot,

    /** Connects now if the app is on screen, and follows the app's state from then on. */
    start: () => {
      if (started) {
        return;
      }
      started = true;
      stopActivity = services.appActivity.subscribe(onActivity);
      if (services.appActivity.current() === "background") {
        foreground = false;
        publish({ status: "offline" });
        return;
      }
      connect("connecting");
    },

    /** Sends `text` on the open socket; `false` when none is open, and nothing is sent. */
    send: (text: string): boolean => {
      if (socket === null || !isOpen) {
        return false;
      }
      socket.send(text);
      return true;
    },

    /** Tries again at once: after `tooManyConnections`, `session-ended`, or to skip a waiting pause. */
    retry: () => {
      if (stopped || !foreground || halted === "access-ended") {
        return;
      }
      if (halted === "session-ended") {
        options.onSessionEnded();
        return;
      }
      halted = null;
      attempt = 0;
      if (socket === null) {
        connect(everOpened ? "reconnecting" : "connecting");
      }
    },

    /**
     * Resumes after `/api/me` confirmed the session is still valid following a
     * `session-ended` close. Clears the halt even if backgrounded (so foreground
     * return reconnects), and uses backoff in the foreground so a disagreeing
     * room cannot tight-loop.
     */
    resumeSession: () => {
      if (stopped || halted !== "session-ended") {
        return;
      }
      halted = null;
      if (foreground && socket === null) {
        react("reconnect-later");
      }
    },

    /** Closes the connection for good. */
    stop: () => {
      stopped = true;
      stopActivity?.();
      stopActivity = undefined;
      cancelReconnect?.();
      cancelReconnect = null;
      dropSocket();
    },
  };
};

export type LiveRoom = ReturnType<typeof createLiveRoom>;
