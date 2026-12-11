import { Context, type Effect, Layer, type Scope } from "effect";
import {
  abnormalClosure,
  type OpenRawSocket,
  openScopedSocket,
  type ScopedSocket,
} from "../sockets/scopedSocket.ts";

/**
 * The live connection's transport: one WebSocket to a workspace's room,
 * signed in with an account's token (`sockets/scopedSocket.ts`). It is the
 * only module that touches the global `WebSocket`, so another transport
 * later changes this file only. `liveConnection.ts` decides when to open
 * and what an event means, and `ownSignals.ts` what to send about the
 * person.
 *
 * Node's built-in `WebSocket` (undici, in Electron's main process too)
 * takes `headers` as an extension the browser standard does not have.
 */

/** One open (or opening) socket. It closes when the scope it was opened in closes. */
export type LiveSocketConnection = ScopedSocket;

/** Node's global `WebSocket`, with `headers` (undici's extension). */
export const openWebSocket: OpenRawSocket = (url, headers, handlers) => {
  const socket = new WebSocket(url, { headers });
  socket.addEventListener("open", () => handlers.opened());
  socket.addEventListener("message", (event) => {
    // The room sends text only; anything else is not a notice.
    if (typeof event.data === "string") {
      handlers.receivedText(event.data);
    }
  });
  socket.addEventListener("close", (event) => handlers.closed(event.code));
  // An error is followed by `close`, but not always at once: report it now.
  socket.addEventListener("error", () => handlers.closed(abnormalClosure));
  return {
    send: (data) => {
      try {
        socket.send(data);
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
   * Opens a socket to `url`, signed in with `token`. Its events arrive in
   * `events`; it is closed when the scope closes.
   */
  open(url: string, token: string): Effect.Effect<LiveSocketConnection, never, Scope.Scope>;
}

const makeLiveSocket = (openRaw: OpenRawSocket): LiveSocketService => ({
  open: (url, token) => openScopedSocket(openRaw, url, token),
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
