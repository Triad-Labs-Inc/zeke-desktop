import { BrowserWindow, dialog, type OpenDialogOptions } from "electron";
import { Effect, Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { AddedFilesListener, AddedFilesShell } from "./AddedFiles.ts";
import { addedFileEndings } from "./readAddedFile.ts";

export const electronAddedFilesListener = (appPageUrl: string) =>
  Layer.succeed(
    AddedFilesListener,
    AddedFilesListener.of({
      changed: (view) => sendToAppWindows(appPageUrl, IpcChannel.addedFilesChanged, view),
    }),
  );

export const electronAddedFilesShell = Layer.succeed(
  AddedFilesShell,
  AddedFilesShell.of({
    chooseFiles: Effect.tryPromise(async () => {
      const options: OpenDialogOptions = {
        buttonLabel: "Add",
        properties: ["openFile", "multiSelections"],
        filters: [{ name: "Word, Excel, CSV, Markdown and text", extensions: addedFileEndings }],
      };
      const window = BrowserWindow.getFocusedWindow();
      const chosen =
        window === null
          ? await dialog.showOpenDialog(options)
          : await dialog.showOpenDialog(window, options);
      return chosen.canceled ? [] : chosen.filePaths;
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])),
  }),
);
