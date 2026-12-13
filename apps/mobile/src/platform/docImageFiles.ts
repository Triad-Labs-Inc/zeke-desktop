import { Directory, File, Paths } from "expo-file-system";
import type { DocImageFiles } from "../state/docMedia.ts";

/**
 * Doc images written for the large view and Share, in the cache's
 * `zeke-doc-images` folder: iOS may empty it, and the app wipes it
 * whenever the account or workspace changes or the person signs out
 * (`docMedia.ts`). A name is ids only (`<docId>-<imageId>.<ext>`), never
 * a caption.
 */

const folderName = "zeke-doc-images";

/** A name of ids, dashes and one extension: nothing that could climb out of the folder. */
const safeName = /^[A-Za-z0-9-]+\.(?:png|jpg|gif|webp)$/;

const folder = () => new Directory(Paths.cache, folderName);

export const expoDocImageFiles: DocImageFiles = {
  write: async (name, bytes) => {
    if (!safeName.test(name)) {
      throw new Error("A doc image's file name is not ids only.");
    }
    const root = folder();
    if (!root.exists) {
      root.create({ intermediates: true });
    }
    const file = new File(root, name);
    if (file.exists) {
      file.delete();
    }
    file.create();
    await file.write(bytes);
    return file.uri;
  },
  exists: (uri) => {
    try {
      return Promise.resolve(new File(uri).exists);
    } catch {
      return Promise.resolve(false);
    }
  },
  wipe: () => {
    try {
      const root = folder();
      if (root.exists) {
        root.delete();
      }
    } catch {
      // Whatever is left goes with iOS's own cache cleanup.
    }
    return Promise.resolve();
  },
};
