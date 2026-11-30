import { BrowserWindow, dialog, type OpenDialogOptions } from "electron";
import { Effect, Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { AttachmentsListener, FileChooser } from "./Attachments.ts";
import { encodeAttachmentsView } from "./attachmentsIpc.ts";

/**
 * The Electron side of attachments: the system's file chooser, and the
 * window, reached through `appWindows.ts`. Tests provide their own.
 */

/** Sends every new view to the app's windows. */
export const electronAttachmentsListener = (appPageUrl: string) =>
  Layer.succeed(
    AttachmentsListener,
    AttachmentsListener.of({
      changed: (view) =>
        sendToAppWindows(appPageUrl, IpcChannel.attachmentsChanged, encodeAttachmentsView(view)),
    }),
  );

/**
 * The system's file chooser, over the focused window: any kind of file,
 * several at once, no folder. It gives paths; `Attachments` checks each.
 */
export const electronFileChooser = Layer.succeed(
  FileChooser,
  FileChooser.of({
    choose: Effect.promise(async () => {
      const options: OpenDialogOptions = { properties: ["openFile", "multiSelections"] };
      const window = BrowserWindow.getFocusedWindow();
      const chosen =
        window === null
          ? await dialog.showOpenDialog(options)
          : await dialog.showOpenDialog(window, options);
      return chosen.canceled ? [] : chosen.filePaths;
    }),
  }),
);
