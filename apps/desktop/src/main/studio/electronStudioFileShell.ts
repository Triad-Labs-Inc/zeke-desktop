import { BrowserWindow, dialog, shell } from "electron";
import { Effect, Layer } from "effect";
import { StudioDirectoryError, StudioFileShell } from "./StudioDirectories.ts";

/**
 * Live Electron implementation of `StudioFileShell`, isolated in its own module
 * so pure Node tests importing `studioFileActions.ts` never load Electron.
 */
export const electronStudioFileShell = Layer.succeed(
  StudioFileShell,
  StudioFileShell.of({
    trashItem: (filePath) =>
      Effect.tryPromise({
        try: () => shell.trashItem(filePath),
        catch: (error) =>
          new StudioDirectoryError({
            code: "io_error",
            message:
              error instanceof Error ? error.message : "Could not move Studio folder to Trash.",
          }),
      }),
    showItemInFolder: (filePath) => Effect.sync(() => shell.showItemInFolder(filePath)),
    openPath: (filePath) =>
      Effect.tryPromise({
        try: () => shell.openPath(filePath),
        catch: (error) =>
          new StudioDirectoryError({
            code: "io_error",
            message: error instanceof Error ? error.message : "Could not open file externally.",
          }),
      }),
    pickFiles: () =>
      Effect.tryPromise({
        try: async () => {
          const parent = BrowserWindow.getFocusedWindow();
          const options = {
            title: "Attach files to Studio",
            properties: ["openFile", "multiSelections"] as Array<"openFile" | "multiSelections">,
          };
          const result =
            parent !== null
              ? await dialog.showOpenDialog(parent, options)
              : await dialog.showOpenDialog(options);
          return result.canceled ? [] : result.filePaths;
        },
        catch: (error) =>
          new StudioDirectoryError({
            code: "io_error",
            message: error instanceof Error ? error.message : "Could not open file picker.",
          }),
      }),
    pickSavePath: (defaultName) =>
      Effect.tryPromise({
        try: async () => {
          const parent = BrowserWindow.getFocusedWindow();
          const options = {
            title: "Save a copy",
            defaultPath: defaultName,
            properties: ["createDirectory", "showOverwriteConfirmation"] as Array<
              "createDirectory" | "showOverwriteConfirmation"
            >,
          };
          const result =
            parent !== null
              ? await dialog.showSaveDialog(parent, options)
              : await dialog.showSaveDialog(options);
          return result.canceled || result.filePath === undefined || result.filePath.length === 0
            ? null
            : result.filePath;
        },
        catch: (error) =>
          new StudioDirectoryError({
            code: "io_error",
            message: error instanceof Error ? error.message : "Could not open save dialog.",
          }),
      }),
  }),
);
