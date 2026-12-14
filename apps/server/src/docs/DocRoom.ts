import * as Cloudflare from "@alchemy.run/cloudflare";
import { docPing, docPong, docSyncCloseCodes } from "@zeke/shared/docSyncProtocol";
import { Clock, Effect, Option } from "effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { connectDocProjectionWriter } from "./docProjectionQueue.ts";
import {
  type DocCommentMarkRequest,
  type DocFormatChange,
  type DocSeedRequest,
  type DocSocket,
  makeDocRoomCore,
} from "./docRoomCore.ts";
import type { DocRoleNow, DocRolesRead } from "@zeke/db";
import {
  type DocRoomAttachment,
  type DocRoomCheck,
  decodeDocConnectRequest,
  decodeDocRoomAttachment,
  docConnectionHeader,
} from "./docRoomProtocol.ts";
import { type DocSql, makeDocRoomStorage } from "./docRoomStorage.ts";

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
 * `addCommentMark`, `seedSnapshot` and `docDeleted` RPC methods, and the projection consumer's read-only `readSnapshot`.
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

/** Cached decoded attachment per live WebSocket so steady-state messages avoid re-decoding. */
interface CachedAttachment {
  attachment: DocRoomAttachment | undefined;
}

/** The core's view of one socket; `pingedAt` as the runtime noted it. */
const toDocSocket = (
  socket: Cloudflare.WebSocket,
  cache: WeakMap<object, CachedAttachment>,
  pingedAt: () => number | null,
): DocSocket => {
  const readCached = (): CachedAttachment => {
    let entry = cache.get(socket.ws);
    if (entry === undefined) {
      entry = {
        attachment: Option.getOrUndefined(decodeDocRoomAttachment(socket.deserializeAttachment())),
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

export default class DocRoom extends Cloudflare.DurableObject<DocRoom>()(
  "DocRoom",
  Effect.gen(function* () {
    const roomState = yield* Cloudflare.DurableObjectState;
    // Sends nowhere without a database: there is no readable copy to update.
    const sendProjection = yield* connectDocProjectionWriter;

    // Runs each time the object is constructed, a wake from hibernation
    // included, under the runtime's concurrency gate.
    // @effect-diagnostics-next-line returnEffectInGen:off
    return Effect.gen(function* () {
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
      const storage = makeDocRoomStorage(sql);

      // Decoded attachment cache per live WebSocket; survives across events
      // until eviction and stays in sync through `setAttachment`.
      const attachmentCache = new WeakMap<object, CachedAttachment>();
      // The open sockets as of the current event, read once at its start.
      let current: Array<DocSocket> = [];
      const core = makeDocRoomCore({ storage, sockets: () => current });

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
          sockets.push(toDocSocket(socket, attachmentCache, lastPingOf(socket)));
        }
        current = sockets;
      });

      // `ping` is answered by the runtime itself, without waking the room.
      yield* roomState.setWebSocketAutoResponse(new WebSocketRequestResponsePair(docPing, docPong));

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

      let armedAt = yield* roomState.storage.getAlarm();

      /**
       * Moves the alarm earlier when something is due sooner, and deletes it
       * when nothing is due. A later deadline keeps the earlier alarm, which
       * fires, finds nothing and sets the next: one storage write per
       * keystroke would cost more than that wake.
       */
      const rearm = (exact: boolean) =>
        Effect.gen(function* () {
          const next = core.nextAlarmAt();
          if (next === null) {
            if (armedAt !== null) {
              yield* roomState.storage.deleteAlarm();
              armedAt = null;
            }
          } else if (exact || armedAt === null || next < armedAt) {
            yield* roomState.storage.setAlarm(next);
            armedAt = next;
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

      /** After any event: sends a projection job that is due, then rearms. */
      const afterChange = (exact: boolean) =>
        Effect.gen(function* () {
          yield* flushProjection;
          yield* rearm(exact);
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
          const connectRequest = decodeDocConnectRequest(
            request.headers[docConnectionHeader] ?? "",
          );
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
          const [response, socket] = yield* Cloudflare.upgrade();
          // After the upgrade, so the socket just accepted is among them.
          yield* readSockets;
          core.open(
            toDocSocket(socket, attachmentCache, () => null),
            connectRequest.value,
            yield* Clock.currentTimeMillis,
          );
          yield* rearm(false);
          return response;
        }),

        /** The check route's fresh read of one person's access. */
        check: (input: DocRoomCheck) => withSockets((now) => core.check(input, now)),

        /** A write changed these people's roles on the doc. */
        accessChanged: (changes: DocRolesRead<DocRoleNow>) =>
          withSockets((now) => core.accessChanged(changes, now)),

        /** The doc's stored format rose: older connections take it; whether the room holds the doc. */
        formatVersionChanged: (change: DocFormatChange) =>
          withSockets(() => core.formatVersionChanged(change)),

        /** Marks the text of a comment the Worker just stored; whether it did. */
        addCommentMark: (input: DocCommentMarkRequest) =>
          withSockets((now) => core.addCommentMark(input, now)),

        /**
         * Gives a brand-new doc's empty room its first state (a copy of a
         * kept version); refuses any room that already holds state. Its
         * projection job goes out as after an edit.
         */
        seedSnapshot: (input: DocSeedRequest) =>
          withSockets((now) => core.seedSnapshot(input, now)),

        /**
         * The doc was deleted: closes everyone, then deletes the alarm and
         * every byte the room stored, so nothing of the doc outlives it.
         */
        docDeleted: () =>
          Effect.gen(function* () {
            yield* readSockets;
            core.docDeleted();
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
              toDocSocket(socket, attachmentCache, () => null),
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
              toDocSocket(socket, attachmentCache, () => null),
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
              toDocSocket(socket, attachmentCache, () => null),
              now,
            ),
          );
        }),
      };
    });
  }),
) {}
