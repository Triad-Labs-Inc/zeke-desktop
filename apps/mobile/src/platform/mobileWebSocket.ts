import type { WebSocketFactory } from "../lib/liveRoom.ts";
import {
  failSoon,
  type NativeSocket,
  type NativeSocketConstructor,
  openNativeSocket,
} from "./nativeWebSocket.ts";

/** React Native's WebSocket for the workspace's room, which sends and reads text only. */
interface ReactNativeWebSocket extends NativeSocket {
  readonly send: (text: string) => void;
}

/** The socket factory over a WebSocket class that takes headers; tests pass a fake one. */
export const webSocketFactoryOf =
  (NativeWebSocket: NativeSocketConstructor<ReactNativeWebSocket>): WebSocketFactory =>
  (url, token, handlers) => {
    const opened = openNativeSocket(NativeWebSocket, url, token, {
      onOpen: handlers.onOpen,
      onMessage: (data) => {
        // The room sends text only; anything else is not ours to read.
        if (typeof data === "string") {
          handlers.onMessage(data);
        }
      },
      onClose: handlers.onClose,
    });
    return {
      send: (text) => opened.socket.send(text),
      close: opened.close,
    };
  };

/** React Native's global takes headers; the DOM's type of it does not say so. */
const hasHeadersArgument = (
  value: unknown,
): value is NativeSocketConstructor<ReactNativeWebSocket> => typeof value === "function";

const nativeWebSocket = globalThis.WebSocket;

export const openMobileWebSocket: WebSocketFactory = hasHeadersArgument(nativeWebSocket)
  ? webSocketFactoryOf(nativeWebSocket)
  : (_url, _token, handlers) => {
      failSoon(handlers.onClose);
      return { send: () => undefined, close: () => undefined };
    };
