import type { WorkspacesUnavailable } from "@zeke/shared/Server";
import { Context, Duration, Effect, Option } from "effect";
import * as Headers from "effect/http/Headers";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import type * as HttpServerResponse from "effect/http/HttpServerResponse";
import {
  type DocRoomAccessChange,
  type DocRoomCheck,
  type DocRoomConnectRequest,
  docConnectionHeader,
  encodeDocConnectRequest,
} from "./docs/docRoomProtocol.ts";
import type {
  DocCommentMarkRequest,
  DocFormatChange,
  DocRoomSnapshot,
  DocSeedRequest,
} from "./docs/docRoomCore.ts";
import type {
  DocAgentCallAnswer,
  DocAgentCallRequest,
  DocAgentCallHeld,
  DocAgentCallState,
  DocAgentUndoAnswer,
  DocAgentUndoRequest,
  DocAgentWorkSettledNotice,
} from "./docs/docRoomAgentRuns.ts";
import { liveUnavailable } from "./Rooms.ts";

/** How long a doc's room may take to accept a WebSocket. */
const connectTimeout = Duration.seconds(10);

/** How long a check may wait for the room: the app is waiting for its answer. */
const checkTimeout = Duration.seconds(2);

/** How long the projection may wait for a room's editing copy. */
const snapshotTimeout = Duration.seconds(10);

/** How long seeding a new doc's room may take: it stores up to `docMaxEncodedBytes`. */
const seedTimeout = Duration.seconds(10);

/** How long a room may take over an agent's change or an Undo, which read the whole doc. */
const agentTimeout = Duration.seconds(10);

/** How long one notice to a room may take before it is given up. */
const tellTimeout = Duration.seconds(2);

/**
 * How long a write's background work for the doc rooms (reading roles
 * again, then telling each room) may take: under the 30 seconds a Worker
 * keeps running after its answer. What it misses, the rooms' check
 * deadline closes (`docCheckDeadlineSeconds`).
 */
const backgroundTimeout = Duration.seconds(25);

/** How many doc rooms one write's background work tells at once. */
export const docRoomsAtOnce = 8;

/**
 * How a {@link DocRooms} reaches the doc rooms: `Server.ts` builds one over
 * the Durable Object namespace (`docs/cloudflareDocRooms.ts`), tests build
 * their own. Every effect may fail or hang; {@link DocRooms.make} bounds
 * and absorbs that.
 */
export interface DocRoomTransport {
  readonly forward: (
    docId: string,
    request: HttpServerRequest,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, unknown>;
  readonly check: (docId: string, input: DocRoomCheck) => Effect.Effect<void, unknown>;
  readonly accessChanged: (
    docId: string,
    changes: DocRoomAccessChange,
  ) => Effect.Effect<void, unknown>;
  readonly docDeleted: (docId: string) => Effect.Effect<void, unknown>;
  readonly formatVersionChanged: (change: DocFormatChange) => Effect.Effect<boolean, unknown>;
  readonly addCommentMark: (input: DocCommentMarkRequest) => Effect.Effect<boolean, unknown>;
  readonly seedSnapshot: (input: DocSeedRequest) => Effect.Effect<boolean, unknown>;
  readonly applyAgentCall: (
    input: DocAgentCallRequest,
  ) => Effect.Effect<DocAgentCallAnswer, unknown>;
  readonly agentCallsDone: (
    docId: string,
    callIds: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<DocAgentCallHeld>, unknown>;
  readonly agentCallState: (
    docId: string,
    callId: string,
    userId: string,
  ) => Effect.Effect<DocAgentCallState, unknown>;
  readonly undoAgentRun: (input: DocAgentUndoRequest) => Effect.Effect<DocAgentUndoAnswer, unknown>;
  readonly agentWorkSettled: (
    docId: string,
    work: DocAgentWorkSettledNotice,
  ) => Effect.Effect<void, unknown>;
  readonly readSnapshot: (docId: string) => Effect.Effect<DocRoomSnapshot | null, unknown>;
  /** Runs `effect` after the current request without delaying its answer (a Worker's `waitUntil`). */
  readonly inBackground: (effect: Effect.Effect<void>) => Effect.Effect<void>;
}

/**
 * The headers of the upgrade a doc's room gets: the client's, without its
 * credentials and without anything that could pass for the checked
 * access, plus the access the Worker read. The room never sees a token.
 */
const forwardedHeaders = (headers: Headers.Headers, connectRequest: string) => {
  let forwarded = headers;
  for (const name of Object.keys(headers)) {
    if (name === "authorization" || name === "cookie" || name.startsWith("x-zeke-")) {
      forwarded = Headers.remove(forwarded, name);
    }
  }
  return Headers.set(forwarded, docConnectionHeader, connectRequest);
};

/**
 * `call` bounded by `timeout`; a failure or a timeout is logged as a fixed
 * sentence and dropped.
 */
const bounded = (call: Effect.Effect<void, unknown>, timeout: Duration.Input, what: string) =>
  call.pipe(
    Effect.timeoutOption(timeout),
    Effect.flatMap((done) =>
      Option.isNone(done) ? Effect.logWarning(`${what} failed: it timed out.`) : Effect.void,
    ),
    // A fixed sentence, never the cause: it could hold an id.
    Effect.catchCause(() => Effect.logWarning(`${what} failed.`)),
  );

/**
 * `call` bounded by `timeout`; a failure or a timeout is logged as the
 * fixed `sentence` and fails with `WorkspacesUnavailable` (503).
 */
const reach = <A>(call: Effect.Effect<A, unknown>, timeout: Duration.Input, sentence: string) =>
  call.pipe(
    Effect.timeout(timeout),
    Effect.catchCause(() =>
      Effect.logWarning(sentence).pipe(Effect.andThen(Effect.fail(liveUnavailable))),
    ),
  );

/**
 * The docs' rooms, which hold each doc's editing copy and its live
 * connections (`docs/DocRoom.ts`). The doc routes and the writes that
 * change who has a doc use this service; it names no vendor.
 *
 * Only ever pass a doc id read from our rows or checked by `Docs.accessOf`:
 * each id names a room, and an id from a request would create rooms at will.
 *
 * Nothing here logs an id: a failure is logged as a fixed sentence.
 */
export class DocRooms extends Context.Service<
  DocRooms,
  {
    /**
     * Hands the current request, a WebSocket upgrade, to the doc's room
     * with the person's checked access, and answers the room's response.
     * Fails with `WorkspacesUnavailable` when the room cannot be reached.
     */
    readonly connect: (
      input: DocRoomConnectRequest,
    ) => Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      WorkspacesUnavailable,
      HttpServerRequest
    >;

    /**
     * Hands the room one person's fresh access after a check, and waits for
     * it (at most two seconds). Fails with `WorkspacesUnavailable` when the
     * room cannot be reached.
     */
    readonly check: (
      docId: string,
      input: DocRoomCheck,
    ) => Effect.Effect<void, WorkspacesUnavailable>;

    /**
     * Tells the room these people's roles now; never fails (two seconds,
     * then logged and dropped: the room's check deadline catches up).
     */
    readonly accessChanged: (docId: string, changes: DocRoomAccessChange) => Effect.Effect<void>;

    /**
     * Tells the room its doc's stored format rose (a first image or link
     * preview), so connections of an older format turn read-only at once;
     * never fails (two seconds, then logged and dropped: each app's next
     * check reads the format again).
     */
    readonly formatVersionChanged: (change: DocFormatChange) => Effect.Effect<void>;

    /**
     * Asks the room to mark the text of a comment just stored (only the
     * comment's mark, never another change). Answers whether it did; never
     * fails: a room it cannot reach (two seconds) answers `false`, and the
     * comment stands on the doc as a whole.
     */
    readonly addCommentMark: (input: DocCommentMarkRequest) => Effect.Effect<boolean>;

    /**
     * Gives a brand-new doc's empty room its first state, for "Open as a
     * new doc" from a kept version. Answers whether the room took it: it
     * refuses any room that already holds state, so it never overwrites a
     * live doc. Fails with `WorkspacesUnavailable` when the room cannot be
     * reached (ten seconds).
     */
    readonly seedSnapshot: (input: DocSeedRequest) => Effect.Effect<boolean, WorkspacesUnavailable>;

    /**
     * Has the room apply an agent's operations to a prose doc or a
     * whiteboard its person may edit. `WorkspacesUnavailable` (ten seconds) leaves open whether it did:
     * the same call sent again is done once.
     */
    readonly applyAgentCall: (
      input: DocAgentCallRequest,
    ) => Effect.Effect<DocAgentCallAnswer, WorkspacesUnavailable>;

    /** Asks the room which of agents' calls whose answer was lost it did, oldest first. */
    readonly agentCallsDone: (
      docId: string,
      callIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<DocAgentCallHeld>, WorkspacesUnavailable>;

    /** Asks the room what became of one agent's call of `userId`. */
    readonly agentCallState: (
      docId: string,
      callId: string,
      userId: string,
    ) => Effect.Effect<DocAgentCallState, WorkspacesUnavailable>;

    /** Has the room take back an agent's run; a repeat is answered as {@link applyAgentCall}'s is. */
    readonly undoAgentRun: (
      input: DocAgentUndoRequest,
    ) => Effect.Effect<DocAgentUndoAnswer, WorkspacesUnavailable>;

    /** Tells the room what Postgres has of agents' work; never fails (the next Undo tells it again). */
    readonly agentWorkSettled: (
      docId: string,
      work: DocAgentWorkSettledNotice,
    ) => Effect.Effect<void>;

    /**
     * Tells the room its doc was deleted; never fails. A room it could not
     * reach (two seconds) is handed to the `retryDocDeleted` that
     * `DocRooms.make` was given, which leaves a `delete` job on the
     * doc projection queue, so the room's bytes are still wiped.
     */
    readonly docDeleted: (docId: string) => Effect.Effect<void>;

    /**
     * Tells the room its doc was deleted and waits for it to wipe itself,
     * for the queue's `delete` job. Fails with `WorkspacesUnavailable`
     * when the room cannot be reached (two seconds).
     */
    readonly wipeDeletedDoc: (docId: string) => Effect.Effect<void, WorkspacesUnavailable>;

    /**
     * The room's editing copy, read without changing it, for the doc
     * projection queue's consumer: `null` for a room that never held the
     * doc or whose doc was deleted. Fails with `WorkspacesUnavailable`
     * when the room cannot be reached (ten seconds).
     */
    readonly readSnapshot: (
      docId: string,
    ) => Effect.Effect<DocRoomSnapshot | null, WorkspacesUnavailable>;

    /**
     * Runs `work` after the current request, without delaying its answer.
     * It returns at once and never fails; `work` has 25 seconds, and
     * anything that goes wrong in it is logged as a fixed sentence and
     * dropped, so a committed write never answers 500 because of it.
     */
    readonly inBackground: (work: Effect.Effect<void, unknown>) => Effect.Effect<void>;
  }
>()("@zeke/server/DocRooms") {
  /** For a server without doc rooms: connecting and checking answer 503; telling does nothing. */
  static readonly none = DocRooms.of({
    connect: () => Effect.fail(liveUnavailable),
    check: () => Effect.fail(liveUnavailable),
    accessChanged: () => Effect.void,
    formatVersionChanged: () => Effect.void,
    docDeleted: () => Effect.void,
    addCommentMark: () => Effect.succeed(false),
    seedSnapshot: () => Effect.fail(liveUnavailable),
    applyAgentCall: () => Effect.fail(liveUnavailable),
    agentCallsDone: () => Effect.fail(liveUnavailable),
    agentCallState: () => Effect.fail(liveUnavailable),
    undoAgentRun: () => Effect.fail(liveUnavailable),
    agentWorkSettled: () => Effect.void,
    wipeDeletedDoc: () => Effect.fail(liveUnavailable),
    readSnapshot: () => Effect.fail(liveUnavailable),
    inBackground: () => Effect.void,
  });

  /**
   * The rooms `transport` reaches, with the timeouts, the logging and the
   * background work. `retryDocDeleted` leaves a doc whose room a delete
   * could not reach for a later, durable try; it must never fail.
   */
  static readonly make = (
    transport: DocRoomTransport,
    retryDocDeleted?: (docId: string) => Effect.Effect<void>,
  ) =>
    DocRooms.of({
      connect: (input) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest;
          const forwarded = request.modify({
            headers: forwardedHeaders(request.headers, encodeDocConnectRequest(input)),
          });
          return yield* reach(
            transport.forward(input.docId, forwarded),
            connectTimeout,
            "Opening a doc's live connection failed.",
          );
        }),

      check: (docId, input) =>
        reach(
          transport.check(docId, input),
          checkTimeout,
          "Checking a doc's live connections failed.",
        ),

      accessChanged: (docId, changes) =>
        changes.roles.length === 0
          ? Effect.void
          : bounded(
              transport.accessChanged(docId, changes),
              tellTimeout,
              "Telling a doc's room about access",
            ),

      formatVersionChanged: (change) =>
        bounded(
          transport.formatVersionChanged(change),
          tellTimeout,
          "Telling a doc's room about its format",
        ),

      docDeleted: (docId) =>
        reach(
          transport.docDeleted(docId),
          tellTimeout,
          "Telling a doc's room it was deleted failed.",
        ).pipe(Effect.catch(() => retryDocDeleted?.(docId) ?? Effect.void)),

      addCommentMark: (input) =>
        transport.addCommentMark(input).pipe(
          Effect.timeoutOption(tellTimeout),
          Effect.map((done) => Option.getOrElse(done, () => false)),
          // A fixed sentence, never the cause: it could hold an id.
          Effect.catchCause(() =>
            Effect.logWarning("Marking a doc comment failed.").pipe(Effect.as(false)),
          ),
        ),

      seedSnapshot: (input) =>
        reach(transport.seedSnapshot(input), seedTimeout, "Seeding a new doc's room failed."),

      applyAgentCall: (input) =>
        reach(transport.applyAgentCall(input), agentTimeout, "An agent's change to a doc failed."),

      agentCallsDone: (docId, callIds) =>
        reach(
          transport.agentCallsDone(docId, callIds),
          tellTimeout,
          "Asking a doc's room for agents' changes failed.",
        ),

      agentCallState: (docId, callId, userId) =>
        reach(
          transport.agentCallState(docId, callId, userId),
          tellTimeout,
          "Asking a doc's room for an agent's change failed.",
        ),

      undoAgentRun: (input) =>
        reach(transport.undoAgentRun(input), agentTimeout, "Undoing an agent's changes failed."),

      agentWorkSettled: (docId, work) =>
        bounded(
          transport.agentWorkSettled(docId, work),
          tellTimeout,
          "Telling a doc's room what is on record",
        ),

      wipeDeletedDoc: (docId) =>
        reach(transport.docDeleted(docId), tellTimeout, "Wiping a deleted doc's room failed."),

      readSnapshot: (docId) =>
        reach(
          transport.readSnapshot(docId),
          snapshotTimeout,
          "Reading a doc's editing copy failed.",
        ),

      inBackground: (work) =>
        transport.inBackground(bounded(work, backgroundTimeout, "Doc room work after a write")),
    });
}
