import {
  type DocCheckFailureKind,
  docCheckDelayMillis,
  type DocConnectionEnd,
  type DocConnectionReaction,
  docHeartbeatMillis,
  type DocOpenEnd,
  docReactionToCheckFailure,
  docReactionToTryOutcome,
  type DocTryOutcome,
} from "@zeke/doc-sync";
import { docPing } from "@zeke/shared/docSyncProtocol";
import {
  openWithinMillis,
  pauseBeforeReconnect,
  pongWithinMillis,
  stableAfterMillis,
} from "@zeke/shared/reconnectTimings";
import type { ApiResult } from "./apiClient.ts";
import { mobileDocLiveSocketUrl } from "./docKindsRoutes.ts";
import type { AppActivity, AppActivityState, SetTimer } from "./liveRoom.ts";

/**
 * One open doc's connection to its room on the phone, from opening a
 * socket to deciding what to do after it ended, and again, until it is
 * stopped or ends for good ({@link DocConnectionEnd}). It follows the
 * desktop app's `docConnection.ts`: a try opens a socket and, once open,
 * keeps it with a heartbeat and the regular check; after the try,
 * `docConnectionRules.ts` in `@zeke/doc-sync` decides what comes next,
 * asking the check route first when the socket never opened or the room
 * asked to check again.
 *
 * On top of that, the phone rule of `liveRoom.ts`: the socket closes when
 * iOS sends the app to the background, and a new try starts at once when
 * the app comes back. What a frame means is `docSession.ts`'s; the doc's
 * sync (`state/docSyncController.ts`) hears about each step through
 * {@link DocConnectionHooks}.
 *
 * Plain TypeScript over injected services, so Vitest drives it with a fake
 * socket and a fake clock. Nothing here logs a token, an id or a frame.
 */

/** A doc's socket: binary frames both ways, text only for the heartbeat. */
export interface DocSocket {
  readonly sendBinary: (bytes: Uint8Array) => void;
  readonly sendText: (text: string) => void;
  readonly close: (code?: number) => void;
}

export interface DocSocketHandlers {
  readonly onOpen: () => void;
  readonly onBinary: (bytes: Uint8Array) => void;
  /** A text message: the heartbeat's `pong`. */
  readonly onText: (text: string) => void;
  /** Called once, when the socket ended for any reason, with its close code (1006 for a failure). */
  readonly onClose: (code: number) => void;
}

/** Opens a socket to `url` with the token in its `Authorization` header, never in the URL. */
export type DocSocketFactory = (
  url: string,
  token: string,
  handlers: DocSocketHandlers,
) => DocSocket;

export interface DocConnectionServices {
  readonly openSocket: DocSocketFactory;
  readonly appActivity: AppActivity;
  readonly setTimer: SetTimer;
  /** A number in [0, 1), for the jitter of pauses and checks. */
  readonly random: () => number;
  readonly now: () => number;
}

/** How the doc's sync hears about one connection. */
export interface DocConnectionHooks {
  /** A try starts. */
  readonly connecting: () => void;
  /** The socket opened; {@link DocConnection.send} works from now on. */
  readonly opened: () => void;
  /** One binary frame from the room. */
  readonly heard: (bytes: Uint8Array) => void;
  /** The connection is down: a try ended and the next waits, or the app went to the background. */
  readonly down: () => void;
  /** The connection ended for good; nothing reconnects. */
  readonly ended: (end: DocConnectionEnd) => void;
}

export interface DocConnectionOptions {
  readonly serverOrigin: string;
  readonly workspaceId: string;
  readonly docId: string;
  /** The account's signed-in token, read again before each try; `undefined` once signed out. */
  readonly tokenOf: () => Promise<string | undefined>;
  /** The check route (`checkDocLive` of the API client). */
  readonly checkDocLive: (
    token: string,
    workspaceId: string,
    docId: string,
  ) => Promise<ApiResult<unknown>>;
  readonly services: DocConnectionServices;
  readonly hooks: DocConnectionHooks;
}

/** Why a check failed, as the shared rules read it; `null` when it passed. */
export const docCheckFailureKind = (result: ApiResult<unknown>): DocCheckFailureKind | null => {
  if (result.ok) {
    return null;
  }
  if (result.error.kind === "unauthorized") {
    return "unauthorized";
  }
  if (
    result.error.kind === "refused" &&
    (result.error.tag === "DocNotFound" || result.error.tag === "WorkspaceNotFound")
  ) {
    return "not-found";
  }
  return "other";
};

export const createDocConnection = (options: DocConnectionOptions) => {
  const { services, hooks } = options;
  const url = mobileDocLiveSocketUrl(options.serverOrigin, options.workspaceId, options.docId);

  let started = false;
  let stopped = false;
  /** Ended for good: nothing tries again. */
  let finished = false;
  let foreground = true;
  /** Grows with every try and every stop, so a late callback or answer is dropped. */
  let epoch = 0;
  let socket: DocSocket | null = null;
  let isOpen = false;
  let openedAt = 0;
  let heardAt = 0;
  /** Failed tries in a row, for the pause. */
  let attempt = 0;
  /** Timers of the try in hand: the open deadline, the heartbeat, the check. */
  const tryTimers = new Set<() => void>();
  let cancelPause: (() => void) | null = null;
  let stopActivity: (() => void) | undefined;

  /** Runs `fn` after `ms`, unless the try `mine` is over by then. */
  const schedule = (mine: number, fn: () => void, ms: number) => {
    let cancel: (() => void) | undefined;
    cancel = services.setTimer(() => {
      if (cancel !== undefined) {
        tryTimers.delete(cancel);
      }
      if (mine === epoch) {
        fn();
      }
    }, ms);
    tryTimers.add(cancel);
  };

  /** Forgets the try in hand and closes its socket. */
  const dropTry = () => {
    epoch += 1;
    for (const cancel of tryTimers) {
      cancel();
    }
    tryTimers.clear();
    const closing = socket;
    socket = null;
    isOpen = false;
    closing?.close(1000);
  };

  /** A check that never rejects: a throw reads as the network's failure. */
  const check = (token: string): Promise<ApiResult<unknown>> =>
    options
      .checkDocLive(token, options.workspaceId, options.docId)
      .catch(() => ({ ok: false, error: { kind: "offline", reason: "network" } }) as const);

  const finish = (end: DocConnectionEnd) => {
    finished = true;
    stopActivity?.();
    stopActivity = undefined;
    cancelPause?.();
    cancelPause = null;
    dropTry();
    hooks.ended(end);
  };

  const react = (reaction: DocConnectionReaction) => {
    if (reaction !== "reconnect-now" && reaction !== "reconnect-later") {
      finish(reaction);
      return;
    }
    hooks.down();
    const pause = pauseBeforeReconnect(reaction === "reconnect-now", attempt, services.random());
    attempt += 1;
    if (pause === 0) {
      void tryOnce();
      return;
    }
    cancelPause = services.setTimer(() => {
      cancelPause = null;
      void tryOnce();
    }, pause);
  };

  /** What to do after `outcome` of a try with `token`; its socket is already dropped. */
  const afterTry = async (outcome: DocTryOutcome, token: string) => {
    if (outcome.kind === "ended" && outcome.upMillis >= stableAfterMillis) {
      attempt = 0;
    }
    const next = docReactionToTryOutcome(outcome);
    if (next.kind === "react") {
      react(next.reaction);
      return;
    }
    const asked = epoch;
    const kind = docCheckFailureKind(await check(token));
    if (asked !== epoch || stopped || finished || !foreground) {
      return;
    }
    react(kind === null ? next.whenPassed : docReactionToCheckFailure(kind));
  };

  const endTry = (mine: number, token: string, end: DocOpenEnd) => {
    if (mine !== epoch) {
      return;
    }
    const upMillis = services.now() - openedAt;
    dropTry();
    void afterTry({ kind: "ended", end, upMillis }, token);
  };

  const notOpened = (mine: number, token: string) => {
    if (mine !== epoch) {
      return;
    }
    dropTry();
    void afterTry({ kind: "not-opened" }, token);
  };

  /** A ping every `docHeartbeatMillis`; a try that hears nothing within `pongWithinMillis` of one is lost. */
  const scheduleHeartbeat = (mine: number, token: string) => {
    schedule(
      mine,
      () => {
        const pingedAt = services.now();
        socket?.sendText(docPing);
        schedule(
          mine,
          () => {
            if (heardAt < pingedAt) {
              // Asleep, or a dead network: nothing closes by itself.
              endTry(mine, token, { kind: "lost" });
            }
          },
          pongWithinMillis,
        );
        scheduleHeartbeat(mine, token);
      },
      docHeartbeatMillis,
    );
  };

  /** The regular check, which the room needs within its deadline; ends the try when it refuses. */
  const scheduleCheck = (mine: number, token: string) => {
    schedule(
      mine,
      () => {
        void check(token).then((result) => {
          if (mine !== epoch) {
            return;
          }
          const kind = docCheckFailureKind(result);
          const reaction = kind === null ? null : docReactionToCheckFailure(kind);
          if (reaction === "session-ended") {
            endTry(mine, token, { kind: "refused" });
          } else if (reaction === "access-ended") {
            endTry(mine, token, { kind: "access-ended" });
          } else {
            scheduleCheck(mine, token);
          }
        });
      },
      docCheckDelayMillis(services.random()),
    );
  };

  const opened = (mine: number, token: string) => {
    isOpen = true;
    openedAt = services.now();
    heardAt = openedAt;
    hooks.opened();
    if (mine !== epoch) {
      return;
    }
    scheduleHeartbeat(mine, token);
    scheduleCheck(mine, token);
  };

  async function tryOnce() {
    if (stopped || finished || !foreground || socket !== null) {
      return;
    }
    cancelPause?.();
    cancelPause = null;
    epoch += 1;
    const mine = epoch;
    let token: string | undefined;
    try {
      token = await options.tokenOf();
    } catch {
      // The Keychain could not be read just now; only an `undefined` token means signed out.
      if (mine === epoch && !stopped && !finished && foreground) {
        react("reconnect-later");
      }
      return;
    }
    if (mine !== epoch || stopped || finished || !foreground) {
      return;
    }
    if (token === undefined) {
      finish("no-session");
      return;
    }
    hooks.connecting();
    if (mine !== epoch) {
      return;
    }
    const made = services.openSocket(url, token, {
      onOpen: () => {
        if (mine === epoch && !isOpen) {
          opened(mine, token);
        }
      },
      onBinary: (bytes) => {
        if (mine === epoch && isOpen) {
          heardAt = services.now();
          hooks.heard(bytes);
        }
      },
      onText: () => {
        // The heartbeat's `pong`: it counts as heard, nothing more.
        if (mine === epoch) {
          heardAt = services.now();
        }
      },
      onClose: (code) => {
        if (mine !== epoch) {
          return;
        }
        if (isOpen) {
          endTry(mine, token, { kind: "closed", code });
        } else {
          notOpened(mine, token);
        }
      },
    });
    if (mine !== epoch) {
      made.close(1000);
      return;
    }
    socket = made;
    schedule(
      mine,
      () => {
        if (!isOpen) {
          notOpened(mine, token);
        }
      },
      openWithinMillis,
    );
  }

  const goBackground = () => {
    foreground = false;
    cancelPause?.();
    cancelPause = null;
    dropTry();
    if (!finished) {
      hooks.down();
    }
  };

  const comeBack = () => {
    foreground = true;
    attempt = 0;
    void tryOnce();
  };

  const onActivity = (state: AppActivityState) => {
    if (stopped || finished) {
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
    /** Connects now if the app is on screen, and follows the app's state from then on. */
    start: () => {
      if (started) {
        return;
      }
      started = true;
      stopActivity = services.appActivity.subscribe(onActivity);
      if (services.appActivity.current() === "background") {
        foreground = false;
        hooks.down();
        return;
      }
      void tryOnce();
    },

    /** Sends one binary frame on the open socket; `false` when none is open, and nothing is sent. */
    send: (bytes: Uint8Array): boolean => {
      if (socket === null || !isOpen) {
        return false;
      }
      socket.sendBinary(bytes);
      return true;
    },

    /** Closes the connection for good, without telling the hooks. */
    stop: () => {
      stopped = true;
      stopActivity?.();
      stopActivity = undefined;
      cancelPause?.();
      cancelPause = null;
      dropTry();
    },
  };
};

export type DocConnection = ReturnType<typeof createDocConnection>;
