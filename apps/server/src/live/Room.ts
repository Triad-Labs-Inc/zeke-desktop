import * as Cloudflare from "@alchemy.run/cloudflare";
import { liveCloseCodes, livePing, livePong, writeLiveNotice } from "@zeke/shared";
import { Clock, Effect, Option } from "effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { ConnectionAttachment, connectionHeader, decodeConnectRequest } from "./roomProtocol.ts";
import {
  applyCommand,
  check,
  closeConnection,
  connect,
  disconnect,
  emptyRoom,
  expire,
  type MessageLimiter,
  nextAlarmAt,
  policyClosing,
  readClientMessage,
  receive,
  type RoomCheck,
  type RoomCommand,
  type RoomConnection,
  type RoomMember,
  type RoomOutcome,
  type RoomState,
} from "./roomRouting.ts";

/**
 * A workspace's room: one Durable Object per workspace, named by its id,
 * holding the WebSockets of everyone connected to it (see "Live delivery on
 * the server" in AGENTS.md). It stores no message and decides no access: it
 * routes short notices with the rules in `roomRouting.ts`, from routing
 * notes the Worker read from Postgres.
 *
 * It uses the hibernation API: between events the runtime may evict it from
 * memory while the WebSockets stay open, and construct it again for the
 * next event. So everything it needs survives in two places, and is read
 * back each time it is constructed:
 *
 * - each WebSocket's attachment: the connection (`ConnectionAttachment`);
 * - the room's own storage: one routing note per connected person, under
 *   `member:<userId>`, since a channel list outgrows the attachment's 2,048
 *   bytes. A note is deleted when its person's last connection closes, and
 *   notes without a connection are dropped on construction.
 *
 * The rate limits live in memory only; hibernation just resets them.
 *
 * Only the Worker reaches a room: the upgrade it forwards, and the `tell`
 * and `check` RPC methods. Nothing here logs a message's text, an id or a
 * notice.
 */

/** Where a person's routing note is stored. */
const memberKey = (userId: string) => `member:${userId}`;
const memberKeyPrefix = "member:";

/** A close code a WebSocket's `close` accepts, for echoing a close the client started. */
const echoableCloseCode = (code: number) =>
  code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;

/**
 * `WebSocketRequestResponsePair`, a workerd global the server's TypeScript
 * settings do not declare: a request text and the response the runtime
 * sends to it by itself.
 */
declare const WebSocketRequestResponsePair: new (
  request: string,
  response: string,
) => NonNullable<
  Parameters<Cloudflare.DurableObjectState["Service"]["setWebSocketAutoResponse"]>[0]
>;

/** The connection id a socket's attachment names, if it is readable. */
const connectionIdOf = (socket: Cloudflare.WebSocket) =>
  socket.getAttachment(ConnectionAttachment).pipe(
    Effect.map((attachment) => attachment.connectionId),
    Effect.option,
  );

export default class Room extends Cloudflare.DurableObject<Room>()(
  "Room",
  Effect.gen(function* () {
    const roomState = yield* Cloudflare.DurableObjectState;

    // Runs each time the object is constructed, a wake from hibernation
    // included, under the runtime's concurrency gate. Returning it unrun is
    // Alchemy's shape for a Durable Object.
    // @effect-diagnostics-next-line returnEffectInGen:off
    return Effect.gen(function* () {
      const sockets = new Map<string, Cloudflare.WebSocket>();
      const limiters = new Map<string, MessageLimiter>();
      let state: RoomState = emptyRoom;

      // `ping` is answered by the runtime itself, without waking the room.
      yield* roomState.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair(livePing, livePong),
      );

      // Rebuild the state from the attachments and the stored notes.
      const storedMembers = yield* roomState.storage.list<RoomMember>({ prefix: memberKeyPrefix });
      const connections = new Map<string, RoomConnection>();
      for (const socket of yield* roomState.getWebSockets()) {
        const attachment = yield* socket.getAttachment(ConnectionAttachment).pipe(Effect.option);
        const member = Option.isSome(attachment)
          ? storedMembers.get(memberKey(attachment.value.userId))
          : undefined;
        if (Option.isNone(attachment) || member === undefined) {
          // Unreadable, or its note was lost: the app reconnects, which
          // reads everything again.
          yield* socket
            .close(liveCloseCodes.checkAgain, "check again")
            .pipe(Effect.catchDefect(() => Effect.void));
          continue;
        }
        sockets.set(attachment.value.connectionId, socket);
        connections.set(attachment.value.connectionId, attachment.value);
      }
      const connectedUsers = new Set(
        [...connections.values()].map((connection) => connection.userId),
      );
      const members = new Map<string, RoomMember>();
      for (const [key, member] of storedMembers) {
        if (connectedUsers.has(member.userId)) {
          members.set(member.userId, member);
        } else {
          yield* roomState.storage.delete(key);
        }
      }
      state = { connections, members };
      if (connections.size > 0) {
        // Only a room that was evicted and woke up again starts with open
        // connections, so this line is how to see hibernation work.
        yield* Effect.log(`A room woke up with ${connections.size} open connections.`);
      }

      /**
       * Makes `outcome` real: stores what changed (notes in storage,
       * connections in their attachments), sends the notices, closes the
       * connections, and sets the alarm for the next deadline.
       */
      const applyOutcome = (outcome: RoomOutcome) =>
        Effect.gen(function* () {
          const before = state;
          state = outcome.state;
          if (state !== before) {
            for (const [userId, member] of state.members) {
              if (before.members.get(userId) !== member) {
                yield* roomState.storage.put(memberKey(userId), member);
              }
            }
            for (const userId of before.members.keys()) {
              if (!state.members.has(userId)) {
                yield* roomState.storage.delete(memberKey(userId));
              }
            }
            for (const [connectionId, connection] of state.connections) {
              if (before.connections.get(connectionId) !== connection) {
                yield* (
                  sockets.get(connectionId)?.setAttachment(ConnectionAttachment, connection) ??
                  Effect.void
                ).pipe(Effect.ignore);
              }
            }
          }
          for (const delivery of outcome.deliveries) {
            const socket = sockets.get(delivery.connectionId);
            if (socket !== undefined) {
              // A socket closing at this moment throws; it is gone either way.
              yield* socket
                .send(writeLiveNotice(delivery.notice))
                .pipe(Effect.catchDefect(() => Effect.void));
            }
          }
          for (const closing of outcome.closings) {
            const socket = sockets.get(closing.connectionId);
            sockets.delete(closing.connectionId);
            limiters.delete(closing.connectionId);
            if (socket !== undefined) {
              yield* socket
                .close(closing.code, closing.reason)
                .pipe(Effect.catchDefect(() => Effect.void));
            }
          }
          if (state !== before) {
            const alarmAt = nextAlarmAt(state);
            yield* alarmAt === undefined
              ? roomState.storage.deleteAlarm()
              : roomState.storage.setAlarm(alarmAt);
          }
        });

      /** The connection closed by itself: forget it. */
      const forget = (socket: Cloudflare.WebSocket) =>
        Effect.gen(function* () {
          const connectionId = yield* connectionIdOf(socket);
          if (Option.isSome(connectionId)) {
            sockets.delete(connectionId.value);
            limiters.delete(connectionId.value);
            yield* applyOutcome(
              disconnect(state, connectionId.value, yield* Clock.currentTimeMillis),
            );
          }
        });

      return {
        /** The upgrade the Worker forwards, with the connecting person's note. */
        fetch: Effect.gen(function* () {
          const request = yield* HttpServerRequest;
          const connectRequest = decodeConnectRequest(request.headers[connectionHeader] ?? "");
          if (Option.isNone(connectRequest)) {
            return HttpServerResponse.text("Bad request", { status: 400 });
          }
          const { note, sessionId, sessionExpiresAt } = connectRequest.value;
          const now = yield* Clock.currentTimeMillis;
          const connection: RoomConnection = {
            connectionId: crypto.randomUUID(),
            userId: note.userId,
            sessionId,
            sessionExpiresAt,
            checkedAt: now,
            viewing: null,
            presence: "online",
          };
          const [response, socket] = yield* Cloudflare.upgrade();
          sockets.set(connection.connectionId, socket);
          yield* applyOutcome(connect(state, { connection, member: note }, now));
          return response;
        }),

        /** A command from the Worker after a write. */
        tell: (command: RoomCommand) =>
          Effect.gen(function* () {
            yield* applyOutcome(applyCommand(state, command, yield* Clock.currentTimeMillis));
          }),

        /** The check route's fresh note for one person and session. */
        check: (input: RoomCheck) =>
          Effect.gen(function* () {
            yield* applyOutcome(check(state, input, yield* Clock.currentTimeMillis));
          }),

        /** The earliest guest end date, session expiry or check deadline came. */
        alarm: () =>
          Effect.gen(function* () {
            yield* applyOutcome(expire(state, yield* Clock.currentTimeMillis));
          }),

        webSocketMessage: Effect.fn(function* (
          socket: Cloudflare.WebSocket,
          message: string | ArrayBuffer,
        ) {
          const now = yield* Clock.currentTimeMillis;
          const connectionId = yield* connectionIdOf(socket);
          if (Option.isNone(connectionId) || !state.connections.has(connectionId.value)) {
            // A connection the room already closed or cannot read.
            yield* socket
              .close(liveCloseCodes.checkAgain, "check again")
              .pipe(Effect.catchDefect(() => Effect.void));
            return;
          }
          const id = connectionId.value;
          const read = readClientMessage(limiters.get(id), message, now);
          limiters.set(id, read.limiter);
          if (read.verdict.kind === "close") {
            yield* applyOutcome(closeConnection(state, policyClosing(id), now));
          } else if (read.verdict.kind === "receive") {
            yield* applyOutcome(
              receive(
                state,
                {
                  connectionId: id,
                  message: read.verdict.message,
                  typingAllowed: read.verdict.typingAllowed,
                },
                now,
              ),
            );
          }
        }),

        webSocketClose: Effect.fn(function* (
          socket: Cloudflare.WebSocket,
          code: number,
          reason: string,
        ) {
          yield* forget(socket);
          // Complete the closing handshake the client started.
          yield* socket
            .close(echoableCloseCode(code), reason)
            .pipe(Effect.catchDefect(() => Effect.void));
        }),

        webSocketError: Effect.fn(function* (socket: Cloudflare.WebSocket) {
          // The runtime closes the socket after this handler.
          yield* forget(socket);
        }),
      };
    });
  }),
) {}
