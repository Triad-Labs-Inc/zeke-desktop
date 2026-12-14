import { Directory, File, Paths } from "expo-file-system";
import { ImageManipulator, type ImageRef, SaveFormat } from "expo-image-manipulator";
import * as Sharing from "expo-sharing";
import { filePreviewMaxSize } from "@zeke/shared/messageFileRules";
import { downloadsFolder, opensInShareSheet, previewLongestSide } from "../lib/fileModel.ts";
import type { FilePlatform } from "../state/sessionController.ts";
import { protectedShareFileUris, shareIntentCacheFolder } from "./shareIntentFiles.ts";

/**
 * The phone's files through `expo-file-system`: a picked file read a piece
 * at a time for its upload, and downloads kept under the cache's
 * `zeke-files` folder, which iOS may empty and the app wipes on every
 * change of account or workspace (`fileAccess.ts`), with the pickers'
 * copies of files picked to send.
 *
 * A download sends the session in its `authorization` header, never in
 * its address. The server's file routes never redirect.
 *
 * An image's preview is made with `expo-image-manipulator`, decoded
 * already downsampled to the preview's size so a full-size photo is never
 * held whole in memory, and its temporary file deleted at once.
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

/** A file address compared as text: decoded, so `%20` and a space name one file. */
const sameFileKey = (uri: string) => {
  try {
    return decodeURIComponent(uri);
  } catch {
    return uri;
  }
};

/**
 * Removes what `folder` holds but the files at `keep` (by `sameFileKey`),
 * and each folder left empty; answers whether anything stayed.
 */
const removeAllBut = (folder: Directory, keep: ReadonlySet<string>): boolean => {
  let kept = false;
  let entries: ReadonlyArray<Directory | File>;
  try {
    entries = folder.exists ? folder.list() : [];
  } catch {
    return true;
  }
  for (const entry of entries) {
    if (entry instanceof Directory) {
      if (removeAllBut(entry, keep)) {
        kept = true;
      } else {
        removeFolder(entry);
      }
      continue;
    }
    if (keep.has(sameFileKey(entry.uri))) {
      kept = true;
      continue;
    }
    try {
      entry.delete();
    } catch {
      // Whatever is left goes with iOS's own cache cleanup.
    }
  }
  return kept;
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

/** The preview's sizes (of the longest side's fit) and JPEG qualities, tried in order until one fits the cap. */
const previewScales = [1, 0.75, 0.5, 0.35] as const;
const previewQualities = [0.82, 0.7, 0.55] as const;
/** Matches the desktop's 8 s cap so a stuck decode never blocks an upload from completing. */
const previewTimeLimitMillis = 8_000;

/** Saves `image` as a JPEG at `quality` and reads its bytes; the temporary file goes in every case. */
const jpegBytes = async (image: ImageRef, quality: number) => {
  const saved = await image.saveAsync({ compress: quality, format: SaveFormat.JPEG });
  const file = new File(saved.uri);
  try {
    return file.size <= filePreviewMaxSize ? await file.bytes() : null;
  } finally {
    try {
      file.delete();
    } catch {
      // Already gone; iOS empties the cache in time anyway.
    }
  }
};

const renderImagePreview = async (uri: string, deadline: number) => {
  const loaded = ImageManipulator.manipulate(uri, {
    maxWidth: previewLongestSide,
    maxHeight: previewLongestSide,
  });
  const base = await loaded.renderAsync().finally(() => loaded.release());
  try {
    for (const scale of previewScales) {
      if (Date.now() >= deadline) {
        return null;
      }
      let image = base;
      if (scale < 1) {
        const context = ImageManipulator.manipulate(base).resize({
          width: Math.max(1, Math.round(base.width * scale)),
          height: Math.max(1, Math.round(base.height * scale)),
        });
        image = await context.renderAsync().finally(() => context.release());
      }
      try {
        for (const quality of previewQualities) {
          if (Date.now() >= deadline) {
            return null;
          }
          const bytes = await jpegBytes(image, quality);
          if (bytes !== null) {
            return bytes;
          }
        }
      } finally {
        if (image !== base) {
          image.release();
        }
      }
    }
    return null;
  } finally {
    base.release();
  }
};

const makeImagePreview = async (uri: string): Promise<Uint8Array<ArrayBuffer> | null> => {
  const deadline = Date.now() + previewTimeLimitMillis;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const work = renderImagePreview(uri, deadline).catch(() => null);
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), previewTimeLimitMillis);
  });
  try {
    return await Promise.race([work, timedOut]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
};

export const expoFilePlatform: FilePlatform = {
  upload: {
    readBytes: readRange,
    makeImagePreview,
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
      // Sweep stale share copies while preserving files still waiting in `/share`
      // across initial sign-in or workspace switches.
      const shareFolder = new Directory(Paths.cache, shareIntentCacheFolder);
      const protectedShare = protectedShareFileUris();
      if (protectedShare.size === 0) {
        removeFolder(shareFolder);
      } else {
        const keepKeys = new Set<string>();
        for (const uri of protectedShare) {
          keepKeys.add(sameFileKey(uri));
        }
        removeAllBut(shareFolder, keepKeys);
      }
      return Promise.resolve();
    },
    wipeDownloads: (keep) => {
      if (keep.size === 0) {
        removeFolder(downloadsRoot());
        return Promise.resolve();
      }
      const keepKeys = new Set<string>();
      for (const uri of keep) {
        keepKeys.add(sameFileKey(uri));
      }
      removeAllBut(downloadsRoot(), keepKeys);
      return Promise.resolve();
    },
    exists: (uri) => {
      try {
        return new File(uri).exists;
      } catch {
        return false;
      }
    },
    size: (uri) => {
      try {
        const size = new File(uri).size;
        return Number.isFinite(size) && size > 0 ? size : 0;
      } catch {
        return 0;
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
