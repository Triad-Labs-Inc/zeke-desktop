import {
  app,
  BrowserWindow,
  dialog,
  type OpenDialogOptions,
  type SaveDialogOptions,
  shell,
} from "electron";
import { Effect, Layer } from "effect";
import { StudioDirectoryError, StudioFileShell } from "./StudioDirectories.ts";

const toShellIoError =
  (fallback: string) =>
  (_error: unknown): StudioDirectoryError =>
    new StudioDirectoryError({
      code: "io_error",
      message: fallback,
    });

/**
 * Live Electron implementation of `StudioFileShell`, isolated in its own module
 * so pure Node tests importing `StudioDirectories.ts` never load Electron.
 */
export const electronStudioFileShell = Layer.succeed(
  StudioFileShell,
  StudioFileShell.of({
    trashItem: (filePath) =>
      Effect.tryPromise({
        try: () => shell.trashItem(filePath),
        catch: toShellIoError("Could not move Studio folder to Trash."),
      }),
    showItemInFolder: (filePath) => Effect.sync(() => shell.showItemInFolder(filePath)),
    openPath: (filePath) =>
      Effect.tryPromise({
        try: () => shell.openPath(filePath),
        catch: toShellIoError("Could not open file externally."),
      }),
    pickFiles: Effect.tryPromise({
      try: async () => {
        const parent = BrowserWindow.getFocusedWindow();
        const options: OpenDialogOptions = {
          title: "Attach files to Studio",
          properties: ["openFile", "multiSelections"],
        };
        const result =
          parent !== null
            ? await dialog.showOpenDialog(parent, options)
            : await dialog.showOpenDialog(options);
        return result.canceled ? [] : result.filePaths;
      },
      catch: toShellIoError("Could not open file picker."),
    }),
    pickFolder: Effect.tryPromise({
      try: async () => {
        const parent = BrowserWindow.getFocusedWindow();
        const options: OpenDialogOptions = {
          title: "Choose a folder",
          buttonLabel: "Choose",
          properties: ["openDirectory"],
        };
        const result =
          parent !== null
            ? await dialog.showOpenDialog(parent, options)
            : await dialog.showOpenDialog(options);
        return result.canceled ? null : (result.filePaths[0] ?? null);
      },
      catch: toShellIoError("Could not open folder picker."),
    }),
    pickSavePath: (defaultName) =>
      Effect.tryPromise({
        try: async () => {
          const parent = BrowserWindow.getFocusedWindow();
          const options: SaveDialogOptions = {
            title: "Save a copy",
            defaultPath: defaultName,
            properties: ["createDirectory", "showOverwriteConfirmation"],
          };
          const result =
            parent !== null
              ? await dialog.showSaveDialog(parent, options)
              : await dialog.showSaveDialog(options);
          return result.canceled || result.filePath === undefined || result.filePath.length === 0
            ? null
            : result.filePath;
        },
        catch: toShellIoError("Could not open save dialog."),
      }),
    downloadsFolder: Effect.sync(() => {
      try {
        return app.getPath("downloads");
      } catch {
        return undefined;
      }
    }),
  }),
);
