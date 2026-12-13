import {
  BrowserWindow,
  clipboard,
  ClipboardItem,
  dialog,
  nativeImage,
  type OpenDialogOptions,
  type SaveDialogOptions,
} from "electron";
import { Effect, Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { markQuarantined } from "../messageFiles/quarantine.ts";
import { DocMediaShell } from "./DocMedia.ts";
import { DocsListener } from "./Docs.ts";
import { encodeDocsView } from "./docsIpc.ts";
import { DocSyncListener } from "./DocSync.ts";

/** Sends every new docs view, and each change of a doc's comments, to the app's windows. */
export const electronDocsListener = (appPageUrl: string) =>
  Layer.succeed(
    DocsListener,
    DocsListener.of({
      changed: (view) => sendToAppWindows(appPageUrl, IpcChannel.docsChanged, encodeDocsView(view)),
      // Names the doc and nothing else: the window asks for the comments.
      commentsChanged: (change) =>
        sendToAppWindows(appPageUrl, IpcChannel.docCommentsChanged, change),
    }),
  );

/**
 * Sends every event of the open doc to the app's windows: Yjs updates go
 * as raw `Uint8Array`s (structured clone), never encoded as text.
 */
export const electronDocSyncListener = (appPageUrl: string) =>
  Layer.succeed(
    DocSyncListener,
    DocSyncListener.of({
      event: (event) => sendToAppWindows(appPageUrl, IpcChannel.docSessionEvent, event),
    }),
  );

/** What each kind of image is called in the Save dialog's filter. */
const kindNames = { png: "PNG image", jpeg: "JPEG image", gif: "GIF image", webp: "WebP image" };

/** The extensions each kind may be saved with. */
const kindExtensions = { png: ["png"], jpeg: ["jpg", "jpeg"], gif: ["gif"], webp: ["webp"] };

/**
 * The system's side of a doc's images: the open and save dialogs over the
 * focused window, the clipboard, and macOS's quarantine mark.
 */
export const electronDocMediaShell = Layer.succeed(
  DocMediaShell,
  DocMediaShell.of({
    chooseImages: (multiple) =>
      Effect.tryPromise(async () => {
        const options: OpenDialogOptions = {
          properties: multiple ? ["openFile", "multiSelections"] : ["openFile"],
          filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp"] }],
        };
        const window = BrowserWindow.getFocusedWindow();
        const chosen =
          window === null
            ? await dialog.showOpenDialog(options)
            : await dialog.showOpenDialog(window, options);
        return chosen.canceled ? [] : chosen.filePaths;
      }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])),
    chooseSavePath: (name, kind) =>
      Effect.tryPromise(async () => {
        const options: SaveDialogOptions = {
          defaultPath: name,
          filters: [{ name: kindNames[kind], extensions: kindExtensions[kind] }],
          properties: ["createDirectory", "showOverwriteConfirmation"],
        };
        const window = BrowserWindow.getFocusedWindow();
        const chosen =
          window === null
            ? await dialog.showSaveDialog(options)
            : await dialog.showSaveDialog(window, options);
        return chosen.canceled || chosen.filePath === undefined || chosen.filePath === ""
          ? undefined
          : chosen.filePath;
      }).pipe(Effect.orElseSucceed(() => undefined)),
    // As a PNG, which every app pastes: decoded by Electron, never by the window.
    copyImage: (bytes) =>
      Effect.tryPromise(async () => {
        const image = nativeImage.createFromBuffer(Buffer.from(bytes));
        if (image.isEmpty()) {
          return false;
        }
        const png = new Blob([new Uint8Array(image.toPNG())], { type: "image/png" });
        await clipboard.write([new ClipboardItem({ "image/png": png })]);
        return true;
      }).pipe(Effect.orElseSucceed(() => false)),
    markDownloaded: (filePath) =>
      Effect.promise(() => markQuarantined(filePath)).pipe(
        Effect.tap((marked) =>
          marked
            ? Effect.void
            : Effect.logWarning("A saved doc image could not be marked as downloaded."),
        ),
      ),
  }),
);
