import * as Cloudflare from "@alchemy.run/cloudflare";
import type { RuntimeContext } from "alchemy";
import { docPing, docPong, docSyncCloseCodes } from "@zeke/shared/docSyncProtocol";
import { Clock, Duration, Effect, Exit, Option, Semaphore } from "effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { connectDocProjectionWriter, type SendDocProjection } from "./docProjectionQueue.ts";
import type {
  DocCommentMarkRequest,
  DocFormatChange,
  DocSeedRequest,
  DocSocket,
} from "./docRoomCore.ts";
import type {
  DocAgentCallRequest,
  DocAgentUndoRequest,
  DocAgentWorkSettledNotice,
} from "./docRoomAgentRuns.ts";
import type { RoomCommand } from "../live/roomProtocol.ts";
import Room from "../live/Room.ts";
import type { DocRoomAccessChange, DocRoomAttachment, DocRoomCheck } from "./docRoomProtocol.ts";
import type { DocSql } from "./docRoomStorage.ts";

/**
 * A doc's room: one Durable Object per doc, named by its id, holding the
 * doc's editing copy in its own SQLite storage (`docRoomStorage.ts`) and
 * the WebSockets of everyone who has it open. What it does is in
 * `docRoomCore.ts`; this is the Cloudflare shell around it.
 *
 * It uses the hibernation API, as the workspace's `Room` does: between
 * events the runtime may evict it while the WebSockets stay open. Each
 * WebSocket's attachment (`DocRoomAttachment`) and the SQLite rows survive;
 * the rate windows in memory reset. The alarm is set only while a
 * connection is open or updates wait to be compacted, so a quiet doc
 * sleeps without one.
 *
 * Only the Worker reaches it: the upgrade it forwards with the checked
 * `DocRoomConnectRequest`, the `check`, `accessChanged`, `formatVersionChanged`,
 * `addCommentMark`, `seedSnapshot`, agents' (`applyAgentCall`,
 * `agentCallsDone`, `agentCallState`, `undoAgentRun`, `agentWorkSettled`) and `docDeleted` RPC methods, and the projection consumer's read-only `readSnapshot`.
 * For a doc in a Space it tells the workspace's room (`live/Room.ts`,
 * through its `tell`) how many people have it open (`docRoomSpaceCount.ts`).
 * After edits it sends a job to the doc projection queue
 * (`docProjectionQueue.ts`), whose producer binding it declares here, on
 * a Worker with a database only. It never logs a doc's content or an id.
 */

/** A close code a WebSocket's `close` accepts, for echoing a close the client started. */
const echoableCloseCode = (code: number) =>
  code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;

/** `WebSocketRequestResponsePair`, a workerd global the server's TypeScript settings do not declare. */
declare const WebSocketRequestResponsePair: new (
  request: string,
  response: string,
) => NonNullable<
  Parameters<Cloudflare.DurableObjectState["Service"]["setWebSocketAutoResponse"]>[0]
>;

/** The bytes of `value` in an `ArrayBuffer` of their own, the BLOB binding Cloudflare's SQL takes. */
const ownBuffer = (value: Uint8Array): ArrayBuffer => {
  const copy = new Uint8Array(value.length);
  copy.set(value);
  return copy.buffer;
};

/** How long telling the workspace's room a head count may take. */
const spaceCountTellTimeout = Duration.seconds(2);

/** Cached decoded attachment per live WebSocket so steady-state messages avoid re-decoding. */
interface CachedAttachment {
  attachment: DocRoomAttachment | undefined;
}

/** The core's view of one socket; `pingedAt` as the runtime noted it. */
const toDocSocket = (
  socket: Cloudflare.WebSocket,
  cache: WeakMap<object, CachedAttachment>,
  pingedAt: () => number | null,
  decodeAttachment: (raw: unknown) => Option.Option<DocRoomAttachment>,
): DocSocket => {
  const readCached = (): CachedAttachment => {
    let entry = cache.get(socket.ws);
    if (entry === undefined) {
      entry = {
        attachment: Option.getOrUndefined(decodeAttachment(socket.deserializeAttachment())),
      };
      cache.set(socket.ws, entry);
    }
    return entry;
  };
  return {
    send: (frame) => socket.ws.send(frame),
    close: (code, reason) => socket.ws.close(code, reason),
    attachment: () => readCached().attachment,
    setAttachment: (attachment: DocRoomAttachment) => {
      socket.serializeAttachment(attachment);
      cache.set(socket.ws, { attachment });
    },
    lastPingAt: pingedAt,
  };
};

/** Host hooks `DocRoom` needs from Cloudflare (or a workerd-like test fake). */
export interface DocRoomHost {
  readonly roomState: Cloudflare.DurableObjectState["Service"];
  readonly sendProjection: SendDocProjection;
  readonly tellWorkspaceRoom: (
    workspaceId: string,
    command: RoomCommand,
  ) => Effect.Effect<void, unknown, RuntimeContext>;
  readonly upgrade: () => Effect.Effect<
    readonly [HttpServerResponse.HttpServerResponse, Cloudflare.WebSocket],
    never,
    RuntimeContext
  >;
  readonly setAutoResponse: () => Effect.Effect<void, never, RuntimeContext>;
}

/**
 * Builds one `DocRoom` instance over `host`: everything the Durable Object
 * does on wake, upgrade, RPC, alarm and WebSocket events. Exported so tests
 * drive the real room shell over a strict fake `DurableObjectState`.
 */
export const makeDocRoom = ({
  roomState,
  sendProjection,
  tellWorkspaceRoom,
  upgrade,
  setAutoResponse,
}: DocRoomHost) =>
  Effect.gen(function* () {
    const nativeStorage = roomState.raw.storage;
    const sql: DocSql = {
      exec: (query, ...bindings) =>
        nativeStorage.sql
          .exec(
            query,
            ...bindings.map((value) => (value instanceof Uint8Array ? ownBuffer(value) : value)),
          )
          .toArray(),
      transaction: (run) => nativeStorage.transactionSync(run),
    };
    // Loaded lazily so Cloudflare's script-startup CPU budget does not pay for
    // Yjs/Tiptap/agent-edit modules before a DocRoom wakes.
    const [
      { makeDocRoomCore },
      { decodeDocConnectRequest, decodeDocRoomAttachment, docConnectionHeader },
      { makeDocRoomStorage },
    ] = yield* Effect.promise(() =>
      Promise.all([
        import("./docRoomCore.ts"),
        import("./docRoomProtocol.ts"),
        import("./docRoomStorage.ts"),
      ]),
    );
    const storage = makeDocRoomStorage(sql);

    // Decoded attachment cache per live WebSocket; survives across events
    // until eviction and stays in sync through `setAttachment`.
    const attachmentCache = new WeakMap<object, CachedAttachment>();
    // The open sockets as of the current event, read once at its start.
    let current: Array<DocSocket> = [];

    const lastPingOf = (socket: Cloudflare.WebSocket): (() => number | null) => {
      let cached: number | null | undefined;
      return () => {
        if (cached === undefined) {
          const pingedAt = roomState.raw.getWebSocketAutoResponseTimestamp(socket.ws);
          cached = pingedAt === null ? null : pingedAt.getTime();
        }
        return cached;
      };
    };

    const readSockets = Effect.gen(function* () {
      const sockets: Array<DocSocket> = [];
      for (const socket of yield* roomState.getWebSockets()) {
        sockets.push(
          toDocSocket(socket, attachmentCache, lastPingOf(socket), decodeDocRoomAttachment),
        );
      }
      current = sockets;
    });

    // `ping` is answered by the runtime itself, without waking the room.
    yield* setAutoResponse();

    // A socket whose attachment cannot be read: its app reconnects.
    for (const socket of yield* roomState.getWebSockets()) {
      const decoded = Option.getOrUndefined(
        decodeDocRoomAttachment(socket.deserializeAttachment()),
      );
      attachmentCache.set(socket.ws, { attachment: decoded });
      if (decoded === undefined) {
        yield* socket
          .close(docSyncCloseCodes.checkAgain, "check again")
          .pipe(Effect.catchDefect(() => Effect.void));
      }
    }

    // Read before the core is made: one that wakes from hibernation with
    // people here starts from their sockets (`docRoomSpaceCount.ts`).
    yield* readSockets;
    const core = makeDocRoomCore({ storage, sockets: () => current });

    let armedAt = yield* roomState.storage.getAlarm();

    /**
     * Moves the alarm earlier when something is due sooner, and deletes it
     * when nothing is due. A later deadline keeps the earlier alarm, which
     * fires, finds nothing and sets the next: one storage write per
     * keystroke would cost more than that wake. A deadline already due (now
     * or earlier, including `0`) arms for now: workerd rejects `<= 0`, and
     * comparing the clamped time keeps `armedAt` equal to what was set
     * without rewriting an already-due alarm on every event.
     */
    const rearm = (exact: boolean) =>
      Effect.gen(function* () {
        const next = core.nextAlarmAt();
        if (next === null) {
          if (armedAt !== null) {
            yield* roomState.storage.deleteAlarm();
            armedAt = null;
          }
          return;
        }
        const target = Math.max(next, yield* Clock.currentTimeMillis, 1);
        if (exact || armedAt === null || target < armedAt) {
          yield* roomState.storage.setAlarm(target);
          armedAt = target;
        }
      });

    /**
     * Sends the projection job that is due, if one is, and records
     * whether it went: an edit is covered only by a job that was sent.
     */
    const flushProjection = Effect.gen(function* () {
      const due = core.takeProjection(yield* Clock.currentTimeMillis);
      if (due === null) {
        return;
      }
      const sent = yield* sendProjection({
        kind: "project",
        workspaceId: due.workspaceId,
        docId: due.docId,
      }).pipe(
        Effect.as(true),
        // A fixed sentence, never the cause: it could hold an id.
        Effect.catchCause(() =>
          Effect.logWarning("A doc projection job could not be sent.").pipe(Effect.as(false)),
        ),
      );
      core.projectionDone(due, sent, yield* Clock.currentTimeMillis);
    });

    // One head count told at a time, in order: a caller that finds one on
    // its way waits for it, so the deleted doc's `0` is never skipped.
    const spaceCountTurn = yield* Semaphore.make(1);

    /**
     * Tells the workspace's room the head count that is due, if one is,
     * and records whether it was told; one not told is tried again later.
     * `immediate` tells a change without the wait between reports. The
     * report is always settled, even when the telling is interrupted, so
     * the next one is never held back for good.
     */
    const flushSpaceCount = (immediate: boolean) =>
      Semaphore.withPermit(
        spaceCountTurn,
        Effect.acquireUseRelease(
          Effect.map(Clock.currentTimeMillis, (now) => core.takeSpaceCount(now, immediate)),
          (due) =>
            due === null
              ? Effect.succeed(false)
              : tellWorkspaceRoom(due.workspaceId, {
                  kind: "SpaceDocPresence",
                  docId: due.docId,
                  spaceId: due.spaceId,
                  previousSpaceId: due.previousSpaceId,
                  count: due.count,
                }).pipe(
                  Effect.timeout(spaceCountTellTimeout),
                  Effect.as(true),
                  // A fixed sentence, never the cause: it could hold an id.
                  Effect.catchCause(() =>
                    Effect.logWarning("A doc's head count could not be told.").pipe(
                      Effect.as(false),
                    ),
                  ),
                ),
          (due, exit) =>
            due === null
              ? Effect.void
              : Effect.map(Clock.currentTimeMillis, (now) =>
                  core.spaceCountDone(due, Exit.isSuccess(exit) && exit.value, now),
                ),
        ),
      );

    /**
     * Tells a due head count in the background, then rearms for its retry
     * or repeat: opening or closing a doc never waits on the workspace's
     * room.
     */
    const flushSpaceCountLater = roomState.waitUntil(
      Effect.gen(function* () {
        yield* flushSpaceCount(false);
        yield* rearm(false);
      }),
    );

    /** After any event: sends a projection job and a head count that are due, then rearms. */
    const afterChange = (exact: boolean) =>
      Effect.gen(function* () {
        yield* flushProjection;
        yield* rearm(exact);
        yield* flushSpaceCountLater;
      });

    /** Reads the open sockets, runs `use` with them, then settles ({@link afterChange}). */
    const withSockets = <A>(use: (now: number) => A) =>
      Effect.gen(function* () {
        yield* readSockets;
        const result = use(yield* Clock.currentTimeMillis);
        yield* afterChange(false);
        return result;
      });

    return {
      /** The upgrade the Worker forwards, with the connecting person's checked access. */
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const connectRequest = decodeDocConnectRequest(request.headers[docConnectionHeader] ?? "");
        if (Option.isNone(connectRequest)) {
          return HttpServerResponse.text("Bad request", { status: 400 });
        }
        if ((request.headers["upgrade"] ?? "").toLowerCase() !== "websocket") {
          return HttpServerResponse.text("Upgrade required", { status: 426 });
        }
        const admitted = core.admit(connectRequest.value, yield* Clock.currentTimeMillis);
        if (admitted.kind === "refused") {
          return HttpServerResponse.text("Not found", { status: 404 });
        }
        const [response, socket] = yield* upgrade();
        // After the upgrade, so the socket just accepted is among them.
        yield* readSockets;
        core.open(
          toDocSocket(socket, attachmentCache, () => null, decodeDocRoomAttachment),
          connectRequest.value,
          yield* Clock.currentTimeMillis,
        );
        yield* rearm(false);
        yield* flushSpaceCountLater;
        return response;
      }),

      /** The check route's fresh read of one person's access. */
      check: (input: DocRoomCheck) => withSockets((now) => core.check(input, now)),

      /** A write changed these people's roles on the doc. */
      accessChanged: (changes: DocRoomAccessChange) =>
        withSockets((now) => core.accessChanged(changes, now)),

      /** The doc's stored format rose: older connections take it; whether the room holds the doc. */
      formatVersionChanged: (change: DocFormatChange) =>
        withSockets(() => core.formatVersionChanged(change)),

      /** Marks the text of a comment the Worker just stored; whether it did. */
      addCommentMark: (input: DocCommentMarkRequest) =>
        withSockets((now) => core.addCommentMark(input, now)),

      /** Applies an agent's operations, for a person who may edit the doc (`docRoomAgentRuns.ts`). */
      applyAgentCall: (input: DocAgentCallRequest) =>
        withSockets((now) => core.agentRuns.applyCall(input, now)),

      /** Which of agents' calls whose answer was lost were done; changes nothing. */
      agentCallsDone: (callIds: ReadonlyArray<string>) =>
        Effect.sync(() => core.agentRuns.callsDone(callIds)),

      /** What became of one agent's call of `userId`; changes nothing. */
      agentCallState: (callId: string, userId: string) =>
        Effect.sync(() => core.agentRuns.callState(callId, userId)),

      /** Takes back what an agent's run changed, for a person who may edit the doc. */
      undoAgentRun: (input: DocAgentUndoRequest) =>
        withSockets((now) => core.agentRuns.undoRun(input, now)),

      /** Postgres has what agents and Undos did. */
      agentWorkSettled: (work: DocAgentWorkSettledNotice) =>
        Effect.map(Clock.currentTimeMillis, (now) => core.agentRuns.settled(work, now)),

      /**
       * Gives a brand-new doc's empty room its first state (a copy of a
       * kept version); refuses any room that already holds state. Its
       * projection job goes out as after an edit.
       */
      seedSnapshot: (input: DocSeedRequest) => withSockets((now) => core.seedSnapshot(input, now)),

      /**
       * The doc was deleted: closes everyone, then deletes the alarm and
       * every byte the room stored, so nothing of the doc outlives it.
       */
      docDeleted: () =>
        Effect.gen(function* () {
          yield* readSockets;
          core.docDeleted();
          // Its Space's members see nobody here any more, now: the room's
          // storage and alarm go next, so a later report would never go.
          // A `0` that times out is still cleared by `DocsChanged` and the
          // workspace room's sweep of counts no longer repeated.
          yield* flushSpaceCount(true);
          yield* roomState.storage.deleteAlarm();
          armedAt = null;
          yield* roomState.storage.deleteAll();
        }),

      /**
       * The editing copy for the projection consumer, read without
       * changing it; `null` before the first connection or after a delete.
       */
      readSnapshot: () => Effect.sync(() => core.readSnapshot()),

      /** A deadline came, updates waited long enough, or a projection job is due. */
      alarm: () =>
        Effect.gen(function* () {
          // The alarm that just fired is spent.
          armedAt = null;
          yield* readSockets;
          core.alarm(yield* Clock.currentTimeMillis);
          yield* afterChange(true);
        }),

      webSocketMessage: Effect.fn(function* (
        socket: Cloudflare.WebSocket,
        message: string | ArrayBuffer,
      ) {
        yield* withSockets((now) =>
          core.receive(
            toDocSocket(socket, attachmentCache, () => null, decodeDocRoomAttachment),
            message,
            now,
          ),
        );
      }),

      webSocketClose: Effect.fn(function* (
        socket: Cloudflare.WebSocket,
        code: number,
        reason: string,
      ) {
        // The last connection gone sends a waiting projection job at once.
        yield* withSockets((now) =>
          core.socketClosed(
            toDocSocket(socket, attachmentCache, () => null, decodeDocRoomAttachment),
            now,
          ),
        );
        // Complete the closing handshake the client started.
        yield* socket
          .close(echoableCloseCode(code), reason)
          .pipe(Effect.catchDefect(() => Effect.void));
      }),

      webSocketError: Effect.fn(function* (socket: Cloudflare.WebSocket) {
        // The runtime closes the socket after this handler.
        yield* withSockets((now) =>
          core.socketClosed(
            toDocSocket(socket, attachmentCache, () => null, decodeDocRoomAttachment),
            now,
          ),
        );
      }),
    };
  });

export default class DocRoom extends Cloudflare.DurableObject<DocRoom>()(
  "DocRoom",
  Effect.gen(function* () {
    const roomState = yield* Cloudflare.DurableObjectState;
    // Sends nowhere without a database: there is no readable copy to update.
    const sendProjection = yield* connectDocProjectionWriter;
    // The workspaces' rooms, told a Space doc's head count.
    const rooms = yield* Room;

    // Runs each time the object is constructed, a wake from hibernation
    // included, under the runtime's concurrency gate.
    // @effect-diagnostics-next-line returnEffectInGen:off
    return makeDocRoom({
      roomState,
      sendProjection,
      tellWorkspaceRoom: (workspaceId, command) => rooms.getByName(workspaceId).tell(command),
      upgrade: () =>
        Cloudflare.upgrade().pipe(Effect.provideService(Cloudflare.DurableObjectState, roomState)),
      setAutoResponse: () =>
        roomState.setWebSocketAutoResponse(new WebSocketRequestResponsePair(docPing, docPong)),
    });
  }),
) {}
