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
import { DocNotFound, NotSignedIn, WorkspaceNotFound } from "@zeke/shared";
import { docPing } from "@zeke/shared/docSyncProtocol";
import { docLiveSocketUrl } from "@zeke/shared/docUrls";
import { withDesktopDocKinds } from "../../desktopDocKinds.ts";
import {
  openWithinMillis,
  pauseBeforeReconnect,
  stableAfterMillis,
} from "@zeke/shared/reconnectTimings";
import { Clock, Effect, Queue, Random, Ref, Result, type Scope } from "effect";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { ServerApi } from "../ServerApi.ts";
import { heartbeat } from "../sockets/connectionTimings.ts";
import type { DocSocket, DocSocketConnection } from "./DocSocket.ts";

/**
 * One open doc's connection to its room, from opening a socket to deciding
 * what to do after it ended, and again, until it is told to stop (its
 * fiber is interrupted) or it ends for good ({@link DocConnectionEnd}).
 * `DocSync` runs one per open doc and hears about it through
 * {@link DocConnectionHooks}; what a frame means is
 * `docSession.ts`'s, in `@zeke/doc-sync`.
 *
 * A try opens a socket, waits for it to open, and then races three loops
 * until one ends it: reading the socket, the heartbeat, and the regular
 * check. After the try, `docConnectionRules.ts` in `@zeke/doc-sync`
 * decides what comes next, asking the check route first when the socket
 * never opened or the room asked to check again.
 *
 * Nothing here logs a token, an id or a frame: fixed sentences, with at
 * most a failure's name.
 */

/** Which doc a connection reaches. */
interface DocTarget {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly docId: string;
}

/** How `DocSync` hears about one connection. */
export interface DocConnectionHooks {
  /** A try starts. */
  readonly connecting: Effect.Effect<void>;
  /**
   * The socket opened. It runs in the try's scope: what it acquires is
   * released when the socket ends.
   */
  readonly opened: (socket: DocSocketConnection) => Effect.Effect<void, never, Scope.Scope>;
  /** One binary frame from the room. It must not wait for long: the socket is not read meanwhile. */
  readonly heard: (bytes: Uint8Array) => Effect.Effect<void>;
  /** The try ended; the next one comes after a pause. */
  readonly down: Effect.Effect<void>;
}

/** Reads the socket until it closes, keeping `heard` at the time anything last arrived. */
const readSocket = (
  socket: DocSocketConnection,
  heard: Ref.Ref<number>,
  hooks: DocConnectionHooks,
): Effect.Effect<DocOpenEnd> =>
  Effect.gen(function* () {
    for (;;) {
      const event = yield* Queue.take(socket.events);
      if (event.kind === "closed") {
        return { kind: "closed", code: event.code } as const;
      }
      yield* Ref.set(heard, yield* Clock.currentTimeMillis);
      // A text message is the heartbeat's `pong`: it counts as heard, nothing more.
      if (event.kind === "binary") {
        yield* hooks.heard(event.bytes);
      }
    }
  });

/** Why a check failed, as the shared rules read it. */
const checkFailureKind = (failure: unknown): DocCheckFailureKind => {
  if (failure instanceof NotSignedIn) {
    return "unauthorized";
  }
  if (failure instanceof DocNotFound || failure instanceof WorkspaceNotFound) {
    return "not-found";
  }
  return "other";
};

/**
 * Makes the runner of one doc's connection, over the server's routes, the
 * socket transport, and `tokenOf` (the account's signed-in token, read
 * again before each try), for the server at `address`.
 */
export const makeDocConnectionRunner = (options: {
  readonly server: ServerApi["Service"];
  readonly docSocket: DocSocket["Service"];
  readonly address: string;
  readonly tokenOf: (accountId: string) => Effect.Effect<string | undefined>;
}) => {
  const { server, docSocket, address, tokenOf } = options;

  /** Asks the check route once: `passed`, or what its failure means. */
  const check = (
    target: DocTarget,
    token: string,
    what: string,
  ): Effect.Effect<"passed" | DocConnectionReaction> =>
    Effect.gen(function* () {
      const answer = yield* server
        .checkDocLive(token, target.workspaceId, target.docId)
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        return "passed";
      }
      yield* Effect.logWarning(`${what}; its check failed: ${describeFailure(answer.failure)}`);
      return docReactionToCheckFailure(checkFailureKind(answer.failure));
    });

  /**
   * Calls the check route about every `docCheckIntervalSeconds` (the room
   * closes a connection not checked within its deadline). Ends when the
   * answer says the session or the person's access ended.
   */
  const checkRegularly = (target: DocTarget, token: string): Effect.Effect<DocOpenEnd> =>
    Effect.gen(function* () {
      for (;;) {
        yield* Effect.sleep(docCheckDelayMillis(yield* Random.next));
        const reaction = yield* check(target, token, "Checking a doc's connection failed");
        if (reaction === "session-ended") {
          return { kind: "refused" } as const;
        }
        if (reaction === "access-ended") {
          return { kind: "access-ended" } as const;
        }
      }
    });

  /** One try: opens a socket, and reads it until it ends. Its scope closes the socket. */
  const tryOnce = (
    target: DocTarget,
    token: string,
    hooks: DocConnectionHooks,
  ): Effect.Effect<DocTryOutcome> =>
    Effect.scoped(
      Effect.gen(function* () {
        const socket = yield* docSocket.open(
          withDesktopDocKinds(docLiveSocketUrl(address, target.workspaceId, target.docId)),
          token,
        );
        const first = yield* Queue.take(socket.events).pipe(
          Effect.timeoutOrElse({ duration: openWithinMillis, orElse: () => Effect.undefined }),
        );
        if (first?.kind !== "open") {
          return { kind: "not-opened" } as const;
        }
        const openedAt = yield* Clock.currentTimeMillis;
        yield* hooks.opened(socket);
        const heard = yield* Ref.make(openedAt);
        const end = yield* Effect.raceAll([
          readSocket(socket, heard, hooks),
          heartbeat(socket, heard, docPing, docHeartbeatMillis),
          checkRegularly(target, token),
        ]);
        const upMillis = (yield* Clock.currentTimeMillis) - openedAt;
        return { kind: "ended", end, upMillis } as const;
      }),
    );

  /** What to do after `outcome`. */
  const reactionTo = (
    target: DocTarget,
    token: string,
    outcome: DocTryOutcome,
  ): Effect.Effect<DocConnectionReaction> => {
    const next = docReactionToTryOutcome(outcome);
    if (next.kind === "react") {
      return Effect.succeed(next.reaction);
    }
    const what =
      next.reason === "not-opened"
        ? "A doc's connection did not open"
        : "A doc's room asked to check again";
    return check(target, token, what).pipe(
      Effect.map((reaction) => (reaction === "passed" ? next.whenPassed : reaction)),
    );
  };

  /** The connection's life: tries, and decides after each what comes next. */
  return (target: DocTarget, hooks: DocConnectionHooks): Effect.Effect<DocConnectionEnd> =>
    Effect.gen(function* () {
      // Failed tries in a row, for the pause.
      let attempt = 0;
      for (;;) {
        const token = yield* tokenOf(target.accountId);
        if (token === undefined) {
          return "no-session";
        }
        yield* hooks.connecting;
        const outcome = yield* tryOnce(target, token, hooks);
        if (outcome.kind === "ended" && outcome.upMillis >= stableAfterMillis) {
          attempt = 0;
        }
        const reaction = yield* reactionTo(target, token, outcome);
        if (reaction !== "reconnect-now" && reaction !== "reconnect-later") {
          return reaction;
        }
        yield* hooks.down;
        const pause = pauseBeforeReconnect(
          reaction === "reconnect-now",
          attempt,
          yield* Random.next,
        );
        attempt += 1;
        yield* Effect.sleep(pause);
      }
    });
};
