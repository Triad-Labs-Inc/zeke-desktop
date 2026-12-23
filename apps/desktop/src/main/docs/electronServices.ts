import { BrowserWindow, dialog, type OpenDialogOptions, type SaveDialogOptions } from "electron";
import { Effect, Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { markQuarantined } from "../messageFiles/quarantine.ts";
import { BoardCardsListener } from "./BoardCards.ts";
import { DocMediaShell } from "./DocMedia.ts";
import { DocsListener } from "./Docs.ts";
import { encodeDocsView } from "./docsIpc.ts";
import { DocSyncListener } from "./DocSync.ts";
import { SpacesListener } from "../spaces/Spaces.ts";
import { encodeSpacesView } from "../spaces/spacesIpc.ts";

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

/** Tells the app's windows that a whiteboard's cards may show something else now: channel ids alone. */
export const electronBoardCardsListener = (appPageUrl: string) =>
  Layer.succeed(
    BoardCardsListener,
    BoardCardsListener.of({
      changed: (event) => sendToAppWindows(appPageUrl, IpcChannel.boardCardsChanged, event),
    }),
  );

/** Sends every new Spaces view to the app's windows. */
export const electronSpacesListener = (appPageUrl: string) =>
  Layer.succeed(
    SpacesListener,
    SpacesListener.of({
      changed: (view) =>
        sendToAppWindows(appPageUrl, IpcChannel.spacesChanged, encodeSpacesView(view)),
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
 * focused window, and macOS's quarantine mark.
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
    chooseImportFiles: (multiple) =>
      Effect.tryPromise(async () => {
        const options: OpenDialogOptions = {
          properties: multiple ? ["openFile", "multiSelections"] : ["openFile"],
          filters: [{ name: "Documents", extensions: ["md", "markdown", "html", "htm", "txt"] }],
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
