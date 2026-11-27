import { clipboard } from "electron";
import { Effect, Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { JoinListener } from "./Join.ts";
import { encodeJoinView } from "./joinIpc.ts";
import { Clipboard, CopyFailed, MembersListener } from "./Members.ts";
import { encodeMembersView } from "./membersIpc.ts";

/**
 * The Electron implementations of the members and join services. This is
 * the only members module that imports `electron`; tests provide their own
 * services instead.
 */

/** Sends every new members view to the app's windows. */
export const electronMembersListener = (appPageUrl: string) =>
  Layer.succeed(
    MembersListener,
    MembersListener.of({
      changed: (view) =>
        sendToAppWindows(appPageUrl, IpcChannel.membersChanged, encodeMembersView(view)),
    }),
  );

/** Sends every new join view to the app's windows. */
export const electronJoinListener = (appPageUrl: string) =>
  Layer.succeed(
    JoinListener,
    JoinListener.of({
      changed: (view) => sendToAppWindows(appPageUrl, IpcChannel.joinChanged, encodeJoinView(view)),
    }),
  );

/**
 * The system clipboard. The main process copies the invite link it holds,
 * so the sandboxed window needs no clipboard access of its own.
 */
export const electronClipboard = Layer.succeed(
  Clipboard,
  Clipboard.of({
    writeText: (text) =>
      Effect.tryPromise({ try: () => clipboard.writeText(text), catch: () => new CopyFailed() }),
  }),
);
