import { Effect, Queue, type Scope } from "effect";

/**
 * One WebSocket to a room, signed in with an account's token, as an
 * Effect value: its events in order on a queue, and closed with the scope
 * it was opened in. The live connection (`live/LiveSocket.ts`) and a
 * doc's (`docs/DocSocket.ts`) both open theirs here, each over its own
 * plain socket ({@link OpenRawSocket}); what a frame means is theirs.
 *
 * The token travels in the `Authorization` header, never in the address:
 * an address ends up in logs and in the room's request. Nothing here logs.
 */

/** What a socket reports, in order. After `closed`, nothing more. */
export type SocketEvent =
  | { readonly kind: "open" }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "binary"; readonly bytes: Uint8Array }
  | { readonly kind: "closed"; readonly code: number };

/** One open (or opening) socket. It closes when the scope it was opened in closes. */
export interface ScopedSocket {
  /** The socket's events, oldest first. */
  readonly events: Queue.Dequeue<SocketEvent>;
  /** Sends one text message. A socket that is not open drops it. */
  sendText(text: string): Effect.Effect<void>;
  /** Sends one binary frame. A socket that is not open drops it. */
  sendBinary(bytes: Uint8Array): Effect.Effect<void>;
}

/** What the plain socket calls back with; see {@link OpenRawSocket}. */
export interface RawSocketHandlers {
  opened(): void;
  receivedText(text: string): void;
  receivedBinary(bytes: Uint8Array): void;
  closed(code: number): void;
}

/** A plain socket, as {@link OpenRawSocket} returns it. Sending when it is not open drops the data. */
export interface RawSocket {
  send(data: string | Uint8Array): void;
  close(): void;
}

/** Opens a plain socket to `url` with `headers`: the app's WebSocket, or a fake room's in tests. */
export type OpenRawSocket = (
  url: string,
  headers: Record<string, string>,
  handlers: RawSocketHandlers,
) => RawSocket;

/** The close code a socket reports when it failed without a close frame. */
export const abnormalClosure = 1006;

/**
 * Opens a socket to `url` with `openRaw`, signed in with `token` in the
 * `Authorization: Bearer` header. Its events arrive in `events`; it is
 * closed when the scope closes.
 */
export const openScopedSocket = (
  openRaw: OpenRawSocket,
  url: string,
  token: string,
): Effect.Effect<ScopedSocket, never, Scope.Scope> =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<SocketEvent>();
    const socket = yield* Effect.acquireRelease(
      Effect.sync(() => {
        let ended = false;
        // The socket calls back outside any Effect; the queue takes the
        // events in order. After the first `closed`, nothing more.
        const report = (event: SocketEvent) => {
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
            receivedText: (text) => report({ kind: "text", text }),
            receivedBinary: (bytes) => report({ kind: "binary", bytes }),
            closed: (code) => report({ kind: "closed", code }),
          },
        );
      }),
      (raw) => Effect.sync(() => raw.close()).pipe(Effect.andThen(Queue.shutdown(events))),
    );
    return {
      events,
      sendText: (text) => Effect.sync(() => socket.send(text)),
      sendBinary: (bytes) => Effect.sync(() => socket.send(bytes)),
    } satisfies ScopedSocket;
  });
