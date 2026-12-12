import type { DocSocketFactory } from "../lib/docConnection.ts";
import {
  failSoon,
  type NativeSocket,
  type NativeSocketConstructor,
  openNativeSocket,
} from "./nativeWebSocket.ts";

/**
 * React Native's WebSocket for a doc's room: binary Yjs frames both ways
 * (`docSyncProtocol.ts`), and text only for the heartbeat.
 */
interface ReactNativeDocWebSocket extends NativeSocket {
  binaryType: string;
  readonly send: (data: string | ArrayBuffer) => void;
}

/** A frame's bytes as their own `ArrayBuffer`: a view's buffer may hold more than the frame. */
const bufferOf = (bytes: Uint8Array): ArrayBuffer => {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
};

/** A binary message's bytes, copied; `undefined` for text or anything else. */
const bytesOf = (data: unknown): Uint8Array | undefined => {
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data.slice(0));
  }
  if (ArrayBuffer.isView(data)) {
    return Uint8Array.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  return undefined;
};

/** The doc socket factory over a WebSocket class that takes headers; tests pass a fake one. */
export const docSocketFactoryOf =
  (NativeWebSocket: NativeSocketConstructor<ReactNativeDocWebSocket>): DocSocketFactory =>
  (url, token, handlers) => {
    const opened = openNativeSocket(NativeWebSocket, url, token, {
      onOpen: handlers.onOpen,
      onMessage: (data) => {
        if (typeof data === "string") {
          handlers.onText(data);
          return;
        }
        const bytes = bytesOf(data);
        if (bytes !== undefined) {
          handlers.onBinary(bytes);
        }
      },
      onClose: handlers.onClose,
    });
    opened.socket.binaryType = "arraybuffer";
    return {
      sendBinary: (bytes) => {
        if (!opened.isEnded()) {
          opened.socket.send(bufferOf(bytes));
        }
      },
      sendText: (text) => {
        if (!opened.isEnded()) {
          opened.socket.send(text);
        }
      },
      close: opened.close,
    };
  };

/** React Native's global takes headers; the DOM's type of it does not say so. */
const hasHeadersArgument = (
  value: unknown,
): value is NativeSocketConstructor<ReactNativeDocWebSocket> => typeof value === "function";

const nativeWebSocket = globalThis.WebSocket;

export const openDocWebSocket: DocSocketFactory = hasHeadersArgument(nativeWebSocket)
  ? docSocketFactoryOf(nativeWebSocket)
  : (_url, _token, handlers) => {
      failSoon(handlers.onClose);
      return { sendBinary: () => undefined, sendText: () => undefined, close: () => undefined };
    };
