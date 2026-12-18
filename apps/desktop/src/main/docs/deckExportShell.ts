import { app, shell } from "electron";
import { Effect } from "effect";
import type { DeckExportShell } from "./DeckExport.ts";

/** A Space deck's exports go to the Downloads folder and show in Finder, as Studio's do. */
export const electronDeckExportShell: DeckExportShell = {
  downloadsFolder: Effect.sync(() => {
    try {
      return app.getPath("downloads");
    } catch {
      return undefined;
    }
  }),
  revealPath: (filePath) => Effect.sync(() => shell.showItemInFolder(filePath)),
};
