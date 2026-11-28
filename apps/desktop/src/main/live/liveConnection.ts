import {
  type LiveNotice,
  livePing,
  liveSocketUrl,
  NotSignedIn,
  readLiveNotice,
  WorkspaceNotFound,
} from "@zeke/shared";
import { Clock, Effect, Queue, Random, Ref, Result, type Scope } from "effect";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { ServerApi } from "../ServerApi.ts";
import {
  type CloseReaction,
  checkDelayMillis,
  type ConnectionStatus,
  heartbeatMillis,
  openWithinMillis,
  pauseBeforeReconnect,
  pongWithinMillis,
  reactionToClose,
  stableAfterMillis,
} from "./liveLists.ts";
import type { LiveSocket, LiveSocketConnection } from "./LiveSocket.ts";

/**
 * One live connection's life, from opening its socket to deciding what to
 * do after it ended, and again, until it is told to stop (its fiber is
 * interrupted) or the server refuses it. `Live` runs one of these per
 * connection and hears about it through {@link ConnectionHooks}; this file
 * keeps no state of its own besides the try in progress.
 *
 * A try opens a socket, waits for it to open, and then races three loops
 * until one of them ends it: reading the socket, the heartbeat, and the
 * regular check. After the try, the close code (or the check route, when the
 * socket never opened) decides what comes next (`reactionToClose`).
 *
 * Nothing here logs a token, an id or a notice: every log line is a fixed
 * sentence, with at most a failure's name.
 */

/** What a connection is for: the workspace whose room it reaches, and the token it signs in with. */
export interface ConnectionTarget {
  readonly workspaceId: string;
  readonly token: string;
}

/** How `Live` hears about one connection, and acts for it. */
export interface ConnectionHooks {
  /** The connection is not open, and stands at `status`. */
  readonly down: (status: Exclude<ConnectionStatus, "open">) => Effect.Effect<void>;
  /**
   * The socket opened. It runs in the try's scope: what it acquires is
   * released when the socket ends.
   */
  readonly opened: (socket: LiveSocketConnection) => Effect.Effect<void, never, Scope.Scope>;
  /** The room sent `notice`. It must not wait for long: the socket is not read meanwhile. */
  readonly heard: (notice: LiveNotice) => Effect.Effect<void>;
  /** A regular check passed: the room keeps the connection for another deadline. */
  readonly checked: Effect.Effect<void>;
  /** The server refused the token. The connection ends after this. */
  readonly refused: Effect.Effect<void>;
  /**
   * The room or the check said the person's access ended. Answers whether
   * the connection is still wanted after looking again; it ends if not.
   */
  readonly stillWanted: Effect.Effect<boolean>;
}

/** How the open part of a connection ended. */
type OpenEnd =
  | { readonly kind: "closed"; readonly code: number }
  | { readonly kind: "lost" }
  | { readonly kind: "refused" }
  | { readonly kind: "access-ended" };

/** How one try went: the socket never opened, or it opened and ended after `upMillis`. */
type TryOutcome =
  | { readonly kind: "not-opened" }
  | { readonly kind: "ended"; readonly end: OpenEnd; readonly upMillis: number };

const reactionToEnd = (end: OpenEnd): CloseReaction => {
  if (end.kind === "closed") {
    return reactionToClose(end.code);
  }
  if (end.kind === "refused") {
    return "session-ended";
  }
  if (end.kind === "access-ended") {
    return "access-ended";
  }
  return "reconnect-later";
};

/**
 * Sends `ping` every `heartbeatMillis`, and ends as `lost` when nothing
 * arrives within `pongWithinMillis` after it. A sleeping laptop or a
 * dead network closes nothing, and a close the server starts can reach
 * the app late, so this is how the app notices.
 *
 * The wait for the answer is part of the interval, not added to it, so a
 * ping goes out exactly every `heartbeatMillis`: the room counts its
 * silence from the last ping (`heartbeatSilenceMilliseconds` in the
 * server's `roomRouting.ts`).
 */
const heartbeat = (socket: LiveSocketConnection, heard: Ref.Ref<number>): Effect.Effect<OpenEnd> =>
  Effect.gen(function* () {
    yield* Effect.sleep(heartbeatMillis);
    for (;;) {
      const pingedAt = yield* Clock.currentTimeMillis;
      yield* socket.send(livePing);
      yield* Effect.sleep(pongWithinMillis);
      if ((yield* Ref.get(heard)) < pingedAt) {
        return { kind: "lost" } as const;
      }
      yield* Effect.sleep(heartbeatMillis - pongWithinMillis);
    }
  });

/** Reads the socket until it closes, keeping `heard` at the time anything last arrived. */
const readSocket = (
  socket: LiveSocketConnection,
  heard: Ref.Ref<number>,
  hooks: ConnectionHooks,
): Effect.Effect<OpenEnd> =>
  Effect.gen(function* () {
    for (;;) {
      const event = yield* Queue.take(socket.events);
      if (event.kind === "closed") {
        return { kind: "closed", code: event.code } as const;
      }
      if (event.kind === "message") {
        yield* Ref.set(heard, yield* Clock.currentTimeMillis);
        // `pong`, and kinds this version does not know, read as nothing.
        const notice = readLiveNotice(event.text);
        if (notice !== undefined) {
          yield* hooks.heard(notice);
        }
      }
    }
  });

/**
 * Makes the runner of one connection over the server's routes and the
 * socket transport, for the server at `address`.
 */
export const makeConnectionRunner = (options: {
  readonly server: ServerApi["Service"];
  readonly liveSocket: LiveSocket["Service"];
  readonly address: string;
}) => {
  const { server, liveSocket, address } = options;

  /**
   * Calls the check route every `checkDelayMillis` (the room closes a
   * connection not checked for `liveCheckDeadlineSeconds`). Ends when the
   * answer says the session or the person's access ended.
   */
  const checkRegularly = (
    target: ConnectionTarget,
    hooks: ConnectionHooks,
  ): Effect.Effect<OpenEnd> =>
    Effect.gen(function* () {
      for (;;) {
        yield* Effect.sleep(checkDelayMillis(yield* Random.next));
        const answer = yield* server
          .checkLive(target.token, target.workspaceId)
          .pipe(Effect.result);
        if (Result.isSuccess(answer)) {
          yield* hooks.checked;
          continue;
        }
        const failure = answer.failure;
        yield* Effect.logWarning(`Checking a live connection failed: ${describeFailure(failure)}`);
        if (failure instanceof NotSignedIn) {
          return { kind: "refused" } as const;
        }
        if (failure instanceof WorkspaceNotFound) {
          return { kind: "access-ended" } as const;
        }
      }
    });

  /** One try: opens a socket, and reads it until it ends. Its scope closes the socket. */
  const tryOnce = (target: ConnectionTarget, hooks: ConnectionHooks): Effect.Effect<TryOutcome> =>
    Effect.scoped(
      Effect.gen(function* () {
        const socket = yield* liveSocket.open(
          liveSocketUrl(address, target.workspaceId),
          target.token,
        );
        const first = yield* Queue.take(socket.events).pipe(
          Effect.timeoutOrElse({
            duration: openWithinMillis,
            orElse: () => Effect.undefined,
          }),
        );
        if (first?.kind !== "open") {
          return { kind: "not-opened" } as const;
        }
        const openedAt = yield* Clock.currentTimeMillis;
        yield* hooks.opened(socket);
        const heard = yield* Ref.make(openedAt);
        const end = yield* Effect.raceAll([
          readSocket(socket, heard, hooks),
          heartbeat(socket, heard),
          checkRegularly(target, hooks),
        ]);
        const upMillis = (yield* Clock.currentTimeMillis) - openedAt;
        return { kind: "ended", end, upMillis } as const;
      }),
    );

  /**
   * Why a socket did not open. A WebSocket's error says nothing about the
   * server's answer to the handshake, so the check route is asked: it
   * answers with the usual statuses, in the same order of checks.
   */
  const whyNotOpened = (target: ConnectionTarget) =>
    Effect.gen(function* () {
      const answer = yield* server.checkLive(target.token, target.workspaceId).pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        yield* Effect.logWarning("A live connection did not open, though its check worked.");
        return "reconnect-later" as const;
      }
      const failure = answer.failure;
      yield* Effect.logWarning(
        `A live connection did not open; its check failed: ${describeFailure(failure)}`,
      );
      if (failure instanceof NotSignedIn) {
        return "session-ended" as const;
      }
      if (failure instanceof WorkspaceNotFound) {
        return "access-ended" as const;
      }
      return "reconnect-later" as const;
    });

  /** The connection's life: tries, and decides after each how long to wait. */
  const runConnection = (target: ConnectionTarget, hooks: ConnectionHooks): Effect.Effect<void> =>
    Effect.gen(function* () {
      // Failed tries in a row, for the pause.
      let attempt = 0;
      for (;;) {
        yield* hooks.down("opening");
        const outcome = yield* tryOnce(target, hooks);
        let reaction: CloseReaction;
        if (outcome.kind === "not-opened") {
          reaction = yield* whyNotOpened(target);
        } else {
          if (outcome.upMillis >= stableAfterMillis) {
            attempt = 0;
          }
          reaction = reactionToEnd(outcome.end);
        }
        if (reaction === "session-ended") {
          yield* hooks.down("stopped");
          yield* hooks.refused;
          return;
        }
        if (reaction === "stopped") {
          // `Live.refresh` starts it again when the window gets focus.
          yield* Effect.logInfo("The room closed a live connection to make room for another.");
          yield* hooks.down("stopped");
          return;
        }
        if (reaction === "access-ended") {
          yield* hooks.down("stopped");
          if (!(yield* hooks.stillWanted)) {
            return;
          }
          reaction = "reconnect-later";
        }
        const pause = pauseBeforeReconnect(reaction, attempt, yield* Random.next);
        attempt += 1;
        yield* hooks.down("waiting");
        yield* Effect.sleep(pause);
      }
    });

  return runConnection;
};
