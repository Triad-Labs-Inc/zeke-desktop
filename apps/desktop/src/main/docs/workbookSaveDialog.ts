import { writeFile } from "node:fs/promises";
import { BrowserWindow, dialog, type SaveDialogOptions } from "electron";
import { Effect } from "effect";
import { WorkbookCopyNotSaved, type WorkbookSaveCopy } from "./WorkbookExport.ts";

/**
 * A Space document's download saved where the person picks, in Electron's
 * save dialog over the focused window, as Studio's is
 * (`electronStudioFileShell.ts`).
 */
export const electronWorkbookSaveCopy: WorkbookSaveCopy = (fileName, bytes) =>
  Effect.tryPromise({
    try: async () => {
      const parent = BrowserWindow.getFocusedWindow();
      const options: SaveDialogOptions = {
        title: "Download",
        defaultPath: fileName,
        properties: ["createDirectory", "showOverwriteConfirmation"],
      };
      const result =
        parent !== null
          ? await dialog.showSaveDialog(parent, options)
          : await dialog.showSaveDialog(options);
      if (result.canceled || result.filePath === undefined || result.filePath.length === 0) {
        return false;
      }
      await writeFile(result.filePath, bytes);
      return true;
    },
    catch: () => new WorkbookCopyNotSaved(),
  });
