import { docFormatVersion } from "@zeke/shared/docRules";
import {
  type DocSyncFrame,
  decodeDocSyncFrame,
  docMaxEncodedBytes,
  docSyncProtocolVersion,
  encodeDocSyncFrame,
} from "@zeke/shared/docSyncProtocol";
import type { DocSocketFactory } from "../src/lib/docConnection.ts";

/** One doc socket the app opened, for the test to drive as the room. */
export interface FakeDocSocket {
  readonly url: string;
  readonly token: string;
  readonly sentBinary: Array<Uint8Array>;
  readonly sentText: Array<string>;
  /** The close code this app asked for, or `undefined` while it did not close it. */
  closedWith: number | undefined;
  readonly open: () => void;
  /** One frame from the room. */
  readonly receive: (frame: DocSyncFrame) => void;
  readonly receiveText: (text: string) => void;
  /** The server or the network closed it. */
  readonly drop: (code: number) => void;
  /** The frames this app sent, decoded. */
  readonly sentFrames: () => ReadonlyArray<DocSyncFrame | null>;
}

/**
 * A doc socket factory that keeps every socket it made. With `autoPong`,
 * each `ping` is answered at once, as the runtime does.
 */
export const fakeDocSockets = (options: { readonly autoPong?: boolean } = {}) => {
  const sockets: Array<FakeDocSocket> = [];
  const openSocket: DocSocketFactory = (url, token, handlers) => {
    let ended = false;
    const socket: FakeDocSocket = {
      url,
      token,
      sentBinary: [],
      sentText: [],
      closedWith: undefined,
      open: () => handlers.onOpen(),
      receive: (frame) => handlers.onBinary(encodeDocSyncFrame(frame)),
      receiveText: (text) => handlers.onText(text),
      drop: (code) => {
        if (!ended) {
          ended = true;
          handlers.onClose(code);
        }
      },
      sentFrames: () => socket.sentBinary.map((bytes) => decodeDocSyncFrame(bytes)),
    };
    sockets.push(socket);
    return {
      sendBinary: (bytes) => {
        socket.sentBinary.push(Uint8Array.from(bytes));
      },
      sendText: (text) => {
        socket.sentText.push(text);
        if (options.autoPong === true && text === "ping") {
          handlers.onText("pong");
        }
      },
      close: (code) => {
        socket.closedWith = code ?? 1000;
        if (!ended) {
          ended = true;
          handlers.onClose(code ?? 1000);
        }
      },
    };
  };
  const last = () => {
    const socket = sockets.at(-1);
    if (socket === undefined) {
      throw new Error("No doc socket was opened.");
    }
    return socket;
  };
  return { sockets, openSocket, last };
};

/** The room's `Hello` for `role`, in the current format. */
export const helloFrame = (role: "view" | "comment" | "edit"): DocSyncFrame => ({
  kind: "Hello",
  protocolVersion: docSyncProtocolVersion,
  role,
  formatVersion: docFormatVersion,
  maxDocBytes: docMaxEncodedBytes,
});
