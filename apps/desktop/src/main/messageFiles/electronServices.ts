import { messageFileScheme } from "@zeke/shared";
import { app, protocol, shell } from "electron";
import { Effect, Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { DownloadsFolder, MessageFilesListener } from "./MessageFiles.ts";
import { encodeMessageFilesView } from "./messageFilesIpc.ts";
import { markQuarantined } from "./quarantine.ts";

/**
 * The Electron side of the files of saved messages: the app's own scheme
 * for their pictures, the Downloads folder and Finder, and the window,
 * reached through `appWindows.ts`. Tests provide their own.
 */

/**
 * Declares the scheme of message pictures before the app is ready, as
 * Electron requires: standard (its addresses parse like `https:`), secure
 * (a page may show it under its policy, which names it in `img-src`, and
 * in `media-src` for a video's or a sound's player) and streamed (a whole
 * image, a video or a sound is answered as it arrives; a player's range
 * needs it too). Not `bypassCSP`, not
 * `supportFetchAPI` and not `corsEnabled`: the page may only show one in
 * an `<img>`, never read it with `fetch`.
 */
export const declareMessageFileScheme = () =>
  protocol.registerSchemesAsPrivileged([
    { scheme: messageFileScheme, privileges: { standard: true, secure: true, stream: true } },
  ]);

/**
 * Answers the scheme with `answer`, on the default session: the one the
 * app's window uses, and the only one. Once the app is ready.
 */
export const answerMessageFileScheme = (answer: (request: Request) => Promise<Response>) =>
  protocol.handle(messageFileScheme, answer);

/** Sends every new view to the app's windows. */
export const electronMessageFilesListener = (appPageUrl: string) =>
  Layer.succeed(
    MessageFilesListener,
    MessageFilesListener.of({
      changed: (view) =>
        sendToAppWindows(appPageUrl, IpcChannel.messageFilesChanged, encodeMessageFilesView(view)),
    }),
  );

/** The system's Downloads folder, Finder, and macOS's quarantine mark. */
export const electronDownloadsFolder = Layer.succeed(
  DownloadsFolder,
  DownloadsFolder.of({
    folder: Effect.sync(() => {
      try {
        return app.getPath("downloads");
      } catch {
        return undefined;
      }
    }),
    showInFolder: (filePath) => Effect.sync(() => shell.showItemInFolder(filePath)),
    markDownloaded: (filePath) =>
      Effect.promise(() => markQuarantined(filePath)).pipe(
        Effect.tap((marked) =>
          marked
            ? Effect.void
            : Effect.logWarning("A download could not be marked as downloaded from the Internet."),
        ),
      ),
  }),
);
