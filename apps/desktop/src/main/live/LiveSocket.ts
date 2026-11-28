import { Context, Effect, Layer, Queue, type Scope } from "effect";

/**
 * The live connection's transport: one WebSocket to a workspace's room,
 * signed in with an account's token. It is the only module that touches the
 * global `WebSocket`, so another transport later changes this file only.
 * `liveConnection.ts` decides when to open and what an event means, and
 * `ownSignals.ts` what to send about the person.
 *
 * The token travels in the `Authorization` header, never in the address:
 * an address ends up in logs and in the room's request. Node's built-in
 * `WebSocket` (undici, in Electron's main process too) takes `headers` as
 * an extension the browser standard does not have.
 */

/** What a socket reports, in order. After `closed`, nothing more. */
export type LiveSocketEvent =
  | { readonly kind: "open" }
  | { readonly kind: "message"; readonly text: string }
  | { readonly kind: "closed"; readonly code: number };

/** One open (or opening) socket. It closes when the scope it was opened in closes. */
export interface LiveSocketConnection {
  /** The socket's events, oldest first. */
  readonly events: Queue.Dequeue<LiveSocketEvent>;
  /** Sends one text message. A socket that is not open drops it. */
  send(text: string): Effect.Effect<void>;
}

/** What the plain socket calls back with; see {@link OpenRawSocket}. */
export interface RawSocketHandlers {
  opened(): void;
  received(text: string): void;
  closed(code: number): void;
}

/** A plain socket, as {@link OpenRawSocket} returns it. */
export interface RawSocket {
  send(text: string): void;
  close(): void;
}

/**
 * Opens a plain socket to `url` with `headers`. The app uses
 * {@link openWebSocket}; tests pass a fake server's sockets.
 */
export type OpenRawSocket = (
  url: string,
  headers: Record<string, string>,
  handlers: RawSocketHandlers,
) => RawSocket;

/** The close code a socket reports when it failed without a close frame. */
const abnormalClosure = 1006;

/** Node's global `WebSocket`, with `headers` (undici's extension). */
export const openWebSocket: OpenRawSocket = (url, headers, handlers) => {
  const socket = new WebSocket(url, { headers });
  socket.addEventListener("open", () => handlers.opened());
  socket.addEventListener("message", (event) => {
    // The room sends text only; anything else is not a notice.
    if (typeof event.data === "string") {
      handlers.received(event.data);
    }
  });
  socket.addEventListener("close", (event) => handlers.closed(event.code));
  // An error is followed by `close`, but not always at once: report it now.
  socket.addEventListener("error", () => handlers.closed(abnormalClosure));
  return {
    send: (text) => {
      try {
        socket.send(text);
      } catch {
        // Sending while the socket is still connecting throws; the
        // message is dropped, like one sent after it closed.
      }
    },
    close: () => socket.close(1000),
  };
};

/** What `LiveSocket` offers. */
interface LiveSocketService {
  /**
   * Opens a socket to `url`, signed in with `token` in the
   * `Authorization: Bearer` header. Its events arrive in `events`; it is
   * closed when the scope closes.
   */
  open(url: string, token: string): Effect.Effect<LiveSocketConnection, never, Scope.Scope>;
}

/** The service over `openRaw`. */
const makeLiveSocket = (openRaw: OpenRawSocket): LiveSocketService => ({
  open: (url, token) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<LiveSocketEvent>();
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => {
          let ended = false;
          // The socket calls back outside any Effect; the queue takes the
          // events in order. After the first `closed`, nothing more.
          const report = (event: LiveSocketEvent) => {
            if (ended) {
              return;
            }
            ended = event.kind === "closed";
            Queue.offerUnsafe(events, event);
          };
          return openRaw(
            url,
            { authorization: `Bearer ${token}` },
            {
              opened: () => report({ kind: "open" }),
              received: (text) => report({ kind: "message", text }),
              closed: (code) => report({ kind: "closed", code }),
            },
          );
        }),
        (raw) => Effect.sync(() => raw.close()).pipe(Effect.andThen(Queue.shutdown(events))),
      );
      return {
        events,
        send: (text) => Effect.sync(() => socket.send(text)),
      } satisfies LiveSocketConnection;
    }),
});

export class LiveSocket extends Context.Service<LiveSocket, LiveSocketService>()(
  "@zeke/desktop/LiveSocket",
) {
  /** The socket the app uses: Node's global `WebSocket`. */
  static readonly layer = Layer.succeed(LiveSocket, makeLiveSocket(openWebSocket));

  /** A socket made with `openRaw`, for tests. */
  static readonly layerWith = (openRaw: OpenRawSocket) =>
    Layer.succeed(LiveSocket, makeLiveSocket(openRaw));
}
