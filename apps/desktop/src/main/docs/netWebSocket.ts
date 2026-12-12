import { net } from "electron";
import { abnormalClosure, type OpenRawSocket } from "../sockets/scopedSocket.ts";

/**
 * A doc's socket over Electron's `net.WebSocket`, which runs on
 * Chromium's network stack (the system's proxy settings and certificates,
 * like the rest of Electron's `net`) and exists only in the main process
 * after `app.whenReady()`; never imported elsewhere, so tests and plain
 * Node never load it. `scripts/electron-check.mjs` checks every option
 * used here in the real binary.
 *
 * - `useSessionCookies: false` (also its default): a doc's room takes the
 *   bearer token only, and no cookie of the window's session rides along.
 * - `binaryType = "arraybuffer"`: frames arrive as `ArrayBuffer`s, copied
 *   into a `Uint8Array` of their own.
 */

export const openNetWebSocket: OpenRawSocket = (url, headers, handlers) => {
  const socket = new net.WebSocket(url, { headers, useSessionCookies: false });
  socket.binaryType = "arraybuffer";
  socket.addEventListener("open", () => handlers.opened());
  // Read by shape, not class: the events are Electron's own objects.
  socket.addEventListener("message", (event: Event) => {
    const data: unknown = "data" in event ? event.data : undefined;
    if (typeof data === "string") {
      handlers.receivedText(data);
    } else if (data instanceof ArrayBuffer) {
      handlers.receivedBinary(new Uint8Array(data));
    } else if (ArrayBuffer.isView(data)) {
      handlers.receivedBinary(
        new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice(),
      );
    }
  });
  socket.addEventListener("close", (event: Event) =>
    handlers.closed(
      "code" in event && typeof event.code === "number" ? event.code : abnormalClosure,
    ),
  );
  // An error is followed by `close`, but not always at once: report it now.
  socket.addEventListener("error", () => handlers.closed(abnormalClosure));
  return {
    send: (data) => {
      try {
        socket.send(data);
      } catch {
        // Sending while the socket is still connecting, or after it
        // closed, throws; the frame is dropped, as the protocol expects
        // (the next sync step carries what it held).
      }
    },
    close: () => socket.close(1000),
  };
};
