import { clipboard } from "electron";
import { Effect, Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { Clipboard, CopyFailed, MembersListener } from "./Members.ts";
import { encodeMembersView } from "./membersIpc.ts";

/**
 * The Electron implementations of the members services. This is the only
 * members module that imports `electron`; tests provide their own services
 * instead.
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

/**
 * The system clipboard. The main process copies the invite link it holds,
 * so the sandboxed window needs no clipboard access of its own.
 */
export const electronClipboard = Layer.succeed(
  Clipboard,
  Clipboard.of({
    writeText: (text) =>
      // Electron 45's `clipboard.writeText` returns a Promise, like the
      // browser's `navigator.clipboard.writeText` it is modelled on.
      Effect.tryPromise({ try: () => clipboard.writeText(text), catch: () => new CopyFailed() }),
  }),
);
