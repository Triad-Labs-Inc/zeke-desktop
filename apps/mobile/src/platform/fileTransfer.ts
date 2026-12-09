import { Directory, File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { downloadsFolder, opensInShareSheet } from "../lib/fileModel.ts";
import type { FilePlatform } from "../state/sessionController.ts";

/**
 * The phone's files through `expo-file-system`: a picked file read a piece
 * at a time for its upload, and downloads kept under the cache's
 * `zeke-files` folder, which iOS may empty and the app wipes on every
 * change of account or workspace (`fileAccess.ts`), with the pickers'
 * copies of files picked to send.
 *
 * A download sends the session in its `authorization` header, never in
 * its address. The server's file routes never redirect.
 */

const downloadsRoot = () => new Directory(Paths.cache, downloadsFolder);

/**
 * The cache folders the pickers copy picked files into. `expo-image-picker`
 * may also copy straight into the cache itself; those copies go one by one
 * (`discardPicked`) when their file is removed or sent, or the session ends.
 */
const pickerFolders = ["ImagePicker", "DocumentPicker"] as const;

/** Whether `uri` sits inside the folder `root`, with no part climbing out of it. */
const isInside = (root: Directory, uri: string) => {
  const prefix = root.uri.endsWith("/") ? root.uri : `${root.uri}/`;
  if (!uri.startsWith(prefix)) {
    return false;
  }
  let rest: string;
  try {
    rest = decodeURIComponent(uri.slice(prefix.length));
  } catch {
    return false;
  }
  const parts = rest.split("/");
  return rest !== "" && !parts.includes("..") && !parts.includes(".");
};

/** Whether `uri` sits inside the downloads folder: a last guard after `downloadPlaceOf`. */
const isInsideDownloads = (uri: string) => isInside(downloadsRoot(), uri);

const removeFolder = (folder: Directory) => {
  try {
    if (folder.exists) {
      folder.delete();
    }
  } catch {
    // Whatever is left goes with iOS's own cache cleanup.
  }
};

const readRange = async (uri: string, offset: number, length: number) => {
  const handle = new File(uri).open();
  try {
    handle.offset = offset;
    return await handle.readBytes(length);
  } finally {
    handle.close();
  }
};

export const expoFilePlatform: FilePlatform = {
  upload: {
    readBytes: readRange,
    discardPicked: (uri) => {
      try {
        // Only a file in the app's cache: never one the picker read in place.
        if (!isInside(Paths.cache, uri) || isInsideDownloads(uri)) {
          return;
        }
        const file = new File(uri);
        if (file.exists) {
          file.delete();
        }
      } catch {
        // Already gone; iOS empties the cache in time anyway.
      }
    },
  },
  transfer: {
    download: async (request, place, options) => {
      const folder = new Directory(downloadsRoot(), ...place.folders);
      const target = new File(folder, place.fileName);
      if (!isInsideDownloads(target.uri)) {
        throw new Error("A download would land outside its folder.");
      }
      if (!folder.exists) {
        folder.create({ intermediates: true });
      }
      if (target.exists) {
        target.delete();
      }
      const saved = await File.downloadFileAsync(request.url, target, {
        headers: { ...request.headers },
        idempotent: true,
        signal: options.signal,
        ...(options.onProgress === undefined
          ? {}
          : {
              onProgress: ({ bytesWritten, totalBytes }) =>
                options.onProgress?.(bytesWritten, totalBytes),
            }),
      });
      return saved.uri;
    },
    readHead: async (uri, length) => {
      const file = new File(uri);
      return readRange(uri, 0, Math.min(length, file.size));
    },
    remove: (uri) => {
      try {
        const file = new File(uri);
        if (isInsideDownloads(uri) && file.exists) {
          file.delete();
        }
      } catch {
        // Already gone, or never written.
      }
      return Promise.resolve();
    },
    wipe: () => {
      removeFolder(downloadsRoot());
      for (const folder of pickerFolders) {
        removeFolder(new Directory(Paths.cache, folder));
      }
      return Promise.resolve();
    },
    exists: (uri) => {
      try {
        return new File(uri).exists;
      } catch {
        return false;
      }
    },
  },
};

/**
 * Opens a downloaded file in Quick Look, which has its own Share button;
 * a file Quick Look cannot show, or one it would run in WebKit (HTML,
 * SVG: `opensInShareSheet`), opens the share sheet instead. Resolves
 * `false` when neither can.
 */
export const openDownloadedFile = async (uri: string): Promise<boolean> => {
  if (opensInShareSheet(uri)) {
    return shareDownloadedFile(uri);
  }
  try {
    const file = new File(uri);
    if (await file.canPreview()) {
      await file.preview();
      return true;
    }
  } catch {
    // Fall back to the share sheet.
  }
  return shareDownloadedFile(uri);
};

/** The share sheet (Save Image, Save to Files, AirDrop…) for a downloaded file. */
export const shareDownloadedFile = async (uri: string): Promise<boolean> => {
  try {
    if (!(await Sharing.isAvailableAsync())) {
      return false;
    }
    await Sharing.shareAsync(uri);
    return true;
  } catch {
    return false;
  }
};
