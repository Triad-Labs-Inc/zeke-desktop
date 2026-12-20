import {
  app,
  BrowserWindow,
  dialog,
  type OpenDialogOptions,
  type SaveDialogOptions,
  shell,
} from "electron";
import { Effect, Layer } from "effect";
import { execFile } from "node:child_process";
import { StudioDirectoryError, StudioFileShell } from "./StudioDirectories.ts";

const toShellIoError =
  (fallback: string) =>
  (_error: unknown): StudioDirectoryError =>
    new StudioDirectoryError({
      code: "io_error",
      message: fallback,
    });

/** VS Code, then Cursor: the editors a folder opens in before falling back to Finder. */
const macEditorBundleIds = ["com.microsoft.VSCode", "com.todesktop.230313mzl4w4u92"] as const;

/**
 * `/usr/bin/open` with fixed arguments (no shell); `true` when it opened
 * something. Folders passed here are absolute, so none reads as an option.
 */
const runOpen = (args: ReadonlyArray<string>): Effect.Effect<boolean> =>
  Effect.callback<boolean>((resume) => {
    const child = execFile("/usr/bin/open", [...args], { timeout: 10_000 }, (error) => {
      resume(Effect.succeed(error === null));
    });
    return Effect.sync(() => {
      child.kill();
    });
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
    openInTerminal: (folder) =>
      process.platform === "darwin"
        ? runOpen(["-a", "Terminal", folder]).pipe(
            Effect.flatMap((opened) =>
              opened
                ? Effect.void
                : Effect.fail(toShellIoError("Could not open Terminal.")(undefined)),
            ),
          )
        : Effect.tryPromise({
            try: () => shell.openPath(folder),
            catch: toShellIoError("Could not open a terminal."),
          }).pipe(Effect.asVoid),
    openInEditor: (folder) =>
      Effect.gen(function* () {
        if (process.platform === "darwin") {
          for (const bundleId of macEditorBundleIds) {
            if (yield* runOpen(["-b", bundleId, folder])) {
              return "editor" as const;
            }
          }
        }
        shell.showItemInFolder(folder);
        return "file_manager" as const;
      }),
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
