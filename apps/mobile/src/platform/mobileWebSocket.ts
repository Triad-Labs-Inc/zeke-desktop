import type { WebSocketFactory } from "../lib/liveRoom.ts";

/**
 * React Native's WebSocket, which takes request headers as a third
 * argument: the session token goes in the upgrade's `Authorization`
 * header, as the server's live route requires, never in the URL.
 */
interface ReactNativeWebSocket {
  readonly send: (text: string) => void;
  readonly close: (code?: number) => void;
  readonly addEventListener: (
    type: "open" | "message" | "error" | "close",
    listener: (event: { readonly data?: unknown; readonly code?: number }) => void,
  ) => void;
}

type ReactNativeWebSocketConstructor = new (
  url: string,
  protocols: null,
  options: { readonly headers: Readonly<Record<string, string>> },
) => ReactNativeWebSocket;

/** The socket factory over a WebSocket class that takes headers; tests pass a fake one. */
export const webSocketFactoryOf =
  (NativeWebSocket: ReactNativeWebSocketConstructor): WebSocketFactory =>
  (url, token, handlers) => {
    const socket = new NativeWebSocket(url, null, {
      headers: { Authorization: `Bearer ${token}`, "X-Zeke-Client": "mobile" },
    });
    let ended = false;
    const endOnce = (code: number) => {
      if (!ended) {
        ended = true;
        handlers.onClose(code);
      }
    };
    socket.addEventListener("open", () => {
      if (!ended) {
        handlers.onOpen();
      }
    });
    socket.addEventListener("message", (event) => {
      // The room sends text only; anything else is not ours to read.
      if (!ended && typeof event.data === "string") {
        handlers.onMessage(event.data);
      }
    });
    // A failed socket reports an error, and maybe a close after it: one end either way.
    socket.addEventListener("error", () => endOnce(1006));
    socket.addEventListener("close", (event) => endOnce(event.code ?? 1006));
    return {
      send: (text) => socket.send(text),
      close: (code) => {
        endOnce(code ?? 1000);
        socket.close(code);
      },
    };
  };

/** React Native's global takes headers; the DOM's type of it does not say so. */
const hasHeadersArgument = (value: unknown): value is ReactNativeWebSocketConstructor =>
  typeof value === "function";

const nativeWebSocket = globalThis.WebSocket;

export const openMobileWebSocket: WebSocketFactory = hasHeadersArgument(nativeWebSocket)
  ? webSocketFactoryOf(nativeWebSocket)
  : (_url, _token, handlers) => {
      queueMicrotask(() => handlers.onClose(1006));
      return { send: () => undefined, close: () => undefined };
    };
