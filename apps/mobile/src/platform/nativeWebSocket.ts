/**
 * What the workspace's live socket (`mobileWebSocket.ts`) and a doc's
 * socket (`docWebSocket.ts`) share of React Native's WebSocket, which
 * takes request headers as a third argument: the session token goes in
 * the upgrade's `Authorization` header, as the server's live routes
 * require, never in the URL.
 */

export interface NativeSocketEvent {
  readonly data?: unknown;
  readonly code?: number;
}

export interface NativeSocket {
  readonly close: (code?: number) => void;
  readonly addEventListener: (
    type: "open" | "message" | "error" | "close",
    listener: (event: NativeSocketEvent) => void,
  ) => void;
}

export type NativeSocketConstructor<S extends NativeSocket> = new (
  url: string,
  protocols: null,
  options: { readonly headers: Readonly<Record<string, string>> },
) => S;

export interface NativeSocketHandlers {
  readonly onOpen: () => void;
  /** One message's data, as the runtime gave it. */
  readonly onMessage: (data: unknown) => void;
  /** Called once, when the socket ended for any reason, with its close code (1006 for a failure). */
  readonly onClose: (code: number) => void;
}

/**
 * Opens `url` with `token` on `NativeWebSocket`. The handlers hear nothing
 * after the socket ended, and `onClose` is called once.
 */
export const openNativeSocket = <S extends NativeSocket>(
  NativeWebSocket: NativeSocketConstructor<S>,
  url: string,
  token: string,
  handlers: NativeSocketHandlers,
) => {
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
    if (!ended) {
      handlers.onMessage(event.data);
    }
  });
  // A failed socket reports an error, and maybe a close after it: one end either way.
  socket.addEventListener("error", () => endOnce(1006));
  socket.addEventListener("close", (event) => endOnce(event.code ?? 1006));
  return {
    socket,
    isEnded: () => ended,
    close: (code?: number) => {
      endOnce(code ?? 1000);
      socket.close(code);
    },
  };
};

/** Where there is no WebSocket, a socket ends as failed right after it was asked for. */
export const failSoon = (onClose: (code: number) => void) => {
  queueMicrotask(() => onClose(1006));
};
