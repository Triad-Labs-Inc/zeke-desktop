import { Context, type Effect, Layer, type Scope } from "effect";
import {
  type OpenRawSocket,
  openScopedSocket,
  type ScopedSocket,
} from "../sockets/scopedSocket.ts";

/**
 * A doc's live connection's transport: one WebSocket to a doc's room,
 * signed in with an account's token (`sockets/scopedSocket.ts`), carrying
 * binary frames (`docSyncProtocol.ts`) and the text heartbeat. `DocSync.ts`
 * decides when to open and what a frame means; this file only moves
 * bytes, in order.
 *
 * The app opens it with Electron's `net.WebSocket` (`netWebSocket.ts`),
 * which needs the main process after `app.whenReady()`;
 * `scripts/electron-check.mjs` proves in the real binary that it sends the
 * `Authorization` header and no session cookies, carries binary and text
 * frames both ways, and reports the room's own close codes. Tests pass a
 * fake server's sockets ({@link DocSocket.layerWith}).
 */

/** One open (or opening) socket. It closes when the scope it was opened in closes. */
export type DocSocketConnection = ScopedSocket;

/** What `DocSocket` offers. */
interface DocSocketService {
  /**
   * Opens a socket to `url`, signed in with `token`. Its events arrive in
   * `events`; it is closed when the scope closes.
   */
  open(url: string, token: string): Effect.Effect<DocSocketConnection, never, Scope.Scope>;
}

export class DocSocket extends Context.Service<DocSocket, DocSocketService>()(
  "@zeke/desktop/DocSocket",
) {
  /**
   * A socket made with `openRaw`: `openNetWebSocket` in the app (see
   * `index.ts`; it must not be imported outside Electron's main process),
   * a fake server's sockets in tests.
   */
  static readonly layerWith = (openRaw: OpenRawSocket) =>
    Layer.succeed(DocSocket, { open: (url, token) => openScopedSocket(openRaw, url, token) });
}
