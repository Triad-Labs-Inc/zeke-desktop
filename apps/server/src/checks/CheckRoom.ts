import * as Cloudflare from "@alchemy.run/cloudflare";
import { Effect, Option, Schema } from "effect";

/**
 * THROWAWAY first-days check, not product code. Delete it once the real room
 * exists.
 *
 * It answers one question: does an Effect-style Alchemy Durable Object with
 * hibernatable WebSockets work as documented? It broadcasts each message to
 * the other sockets in the room, and rebuilds its list of sockets from
 * `state.getWebSockets()` every time the object is constructed, so a room
 * that was evicted from memory still reaches everyone after it wakes.
 *
 * Messages from a client are plain text:
 * - `whoami` answers only the sender with this instance's id. A new id after
 *   the same sockets were already connected means the object was rebuilt.
 * - anything else is sent to every other socket in the room.
 */

/** What we store on each socket. It survives hibernation; memory does not. */
const SessionAttachment = Schema.Struct({ sessionId: Schema.String });

export default class CheckRoom extends Cloudflare.DurableObject<CheckRoom>()(
  "CheckRoom",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;

    // This inner Effect runs every time the object is constructed, including
    // when a hibernated object wakes up for a WebSocket message.
    return Effect.gen(function* () {
      const instanceId = crypto.randomUUID();
      const sessions = new Map<string, Cloudflare.WebSocket>();

      for (const socket of yield* state.getWebSockets()) {
        const attachment = yield* socket.getAttachment(SessionAttachment).pipe(Effect.option);
        if (Option.isSome(attachment)) {
          sessions.set(attachment.value.sessionId, socket);
        }
      }
      const restoredSessions = sessions.size;
      yield* Effect.log(
        `CheckRoom constructed: instance ${instanceId}, restored ${restoredSessions} sessions`,
      );

      return {
        fetch: Effect.gen(function* () {
          const [response, socket] = yield* Cloudflare.upgrade();
          const sessionId = crypto.randomUUID();
          // Encoding a struct of one string cannot fail, so a failure is a bug.
          yield* socket.setAttachment(SessionAttachment, { sessionId }).pipe(Effect.orDie);
          sessions.set(sessionId, socket);
          return response;
        }),

        webSocketMessage: Effect.fn(function* (
          socket: Cloudflare.WebSocket,
          message: string | ArrayBuffer,
        ) {
          const attachment = yield* socket.getAttachment(SessionAttachment).pipe(Effect.option);
          if (Option.isNone(attachment)) {
            yield* socket.close(1008, "Socket has no session");
            return;
          }
          const sender = attachment.value.sessionId;
          const text = typeof message === "string" ? message : new TextDecoder().decode(message);

          if (text === "whoami") {
            yield* socket.send(
              JSON.stringify({
                type: "whoami",
                instanceId,
                sessionId: sender,
                restoredSessions,
                connectedSessions: sessions.size,
              }),
            );
            return;
          }

          const broadcast = JSON.stringify({ type: "message", from: sender, text, instanceId });
          for (const [sessionId, peer] of sessions) {
            if (sessionId !== sender) {
              yield* peer.send(broadcast);
            }
          }
        }),

        webSocketClose: Effect.fn(function* (
          socket: Cloudflare.WebSocket,
          code: number,
          reason: string,
        ) {
          yield* forgetSocket(sessions, socket);
          yield* socket.close(code, reason);
        }),

        webSocketError: Effect.fn(function* (socket: Cloudflare.WebSocket) {
          // The runtime closes the socket after this handler.
          yield* forgetSocket(sessions, socket);
        }),
      };
    });
  }),
) {}

const forgetSocket = (sessions: Map<string, Cloudflare.WebSocket>, socket: Cloudflare.WebSocket) =>
  socket.getAttachment(SessionAttachment).pipe(
    Effect.map((attachment) => {
      sessions.delete(attachment.sessionId);
    }),
    Effect.ignore,
  );
