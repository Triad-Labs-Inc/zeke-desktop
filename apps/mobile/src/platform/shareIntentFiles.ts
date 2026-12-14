import {
  isBlockedFileName,
  maxFileSize,
  maxFilesPerMessage,
  previewSourceMaxSize,
} from "@zeke/shared/messageFileRules";
import { Directory, File, Paths } from "expo-file-system";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import { type PickedFile, safeFileName } from "../lib/fileModel.ts";
import {
  fallbackShareFileName,
  type IncomingShareFile,
  isHeicImage,
  isImageShareFile,
  normalizeLocalFileUri,
  replaceExtension,
} from "../lib/shareModel.ts";
import type { PreparedShareFiles, SharePlatform } from "../state/shareController.ts";

/**
 * Copies shared files from iOS's App Group container or Android's content
 * provider into the app's cache (`ShareIntent/<batchId>/`) so:
 * - `fileTransfer.ts` can read them chunk-by-chunk for multipart upload and
 *   delete them via `discardPicked` / `wipe` when sent, canceled, or switched;
 * - Android `content://` permissions expiring after the intent never break
 *   an upload in flight;
 * - HEIC photos normalize to JPEG so every Zeke app draws them cleanly.
 */

export const shareIntentCacheFolder = "ShareIntent";

/**
 * Local copies currently held by `shareController` (waiting across sign-in or
 * a workspace switch on `/share`). `fileTransfer.wipe()` preserves these while
 * sweeping any stale copies left behind by earlier sessions.
 */
const protectedUris = new Set<string>();

/** A snapshot of shared file URIs still waiting to be delivered to a channel. */
export const protectedShareFileUris = (): ReadonlySet<string> => new Set(protectedUris);

const shareIntentRoot = () => new Directory(Paths.cache, shareIntentCacheFolder);

const isInsideShareCache = (uri: string): boolean => {
  const root = shareIntentRoot();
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

const safeBatchId = (batchId: string): string => {
  const cleaned = batchId.replace(/[^A-Za-z0-9_-]/g, "");
  return cleaned === "" ? `batch-${String(Date.now())}` : cleaned;
};

const positiveInt = (value: number | null | undefined): number | null =>
  value !== null && value !== undefined && Number.isInteger(value) && value > 0 ? value : null;

const readSize = (uri: string, reported: number | null | undefined): number => {
  try {
    const actual = new File(uri).size;
    if (Number.isInteger(actual) && actual > 0) {
      return actual;
    }
  } catch {
    // Fall back to what the native share module reported.
  }
  return positiveInt(reported) ?? 0;
};

/** Converts a local HEIC photo inside `batchDir` to JPEG; falls back to the original on error. */
const maybeConvertHeic = async (
  copied: File,
  displayName: string,
  mimeType: string | null,
  size: number,
  batchDir: Directory,
  slotPrefix: string,
): Promise<{
  readonly uri: string;
  readonly name: string;
  readonly mimeType: string | null;
  readonly size: number;
  readonly width: number | null;
  readonly height: number | null;
}> => {
  if (!isHeicImage(displayName, mimeType) || size <= 0 || size > previewSourceMaxSize) {
    return { uri: copied.uri, name: displayName, mimeType, size, width: null, height: null };
  }
  const context = ImageManipulator.manipulate(copied.uri);
  try {
    const rendered = await context.renderAsync();
    try {
      const saved = await rendered.saveAsync({ compress: 0.9, format: SaveFormat.JPEG });
      const jpegName = replaceExtension(displayName, "jpg");
      const target = new File(batchDir, `${slotPrefix}-${safeFileName(jpegName)}`);
      const temp = new File(saved.uri);
      protectedUris.add(target.uri);
      try {
        await temp.move(target, { overwrite: true });
      } catch (error) {
        protectedUris.delete(target.uri);
        try {
          if (temp.exists) {
            temp.delete();
          }
        } catch {
          // Ignore temp cleanup failure.
        }
        throw error;
      }
      protectedUris.delete(copied.uri);
      try {
        if (copied.exists) {
          copied.delete();
        }
      } catch {
        // Best-effort cleanup of the HEIC copy.
      }
      return {
        uri: target.uri,
        name: jpegName,
        mimeType: "image/jpeg",
        size: readSize(target.uri, size),
        width: positiveInt(saved.width),
        height: positiveInt(saved.height),
      };
    } finally {
      rendered.release();
    }
  } catch {
    return { uri: copied.uri, name: displayName, mimeType, size, width: null, height: null };
  } finally {
    context.release();
  }
};

const prepareSharedFiles = async (
  incoming: ReadonlyArray<IncomingShareFile>,
  batchId: string,
): Promise<PreparedShareFiles> => {
  const folder = new Directory(shareIntentRoot(), safeBatchId(batchId));
  let folderReady = false;
  const ensureFolder = () => {
    if (!folderReady) {
      if (!folder.exists) {
        folder.create({ intermediates: true });
      }
      folderReady = true;
    }
  };

  const files: Array<PickedFile> = [];
  const copiedUris: Array<string> = [];
  let copiedCount = 0;

  for (let index = 0; index < incoming.length; index += 1) {
    const entry = incoming[index];
    if (entry === undefined) {
      continue;
    }
    const sourceUri = normalizeLocalFileUri(entry.path);
    if (sourceUri === null) {
      continue;
    }
    const mimeType = entry.mimeType?.trim() || null;
    const rawName = entry.fileName?.trim() || fallbackShareFileName(sourceUri, mimeType, index);
    const initialSize = readSize(sourceUri, entry.size);
    const isImage = isImageShareFile(rawName, mimeType);
    const width = isImage ? positiveInt(entry.width) : null;
    const height = isImage ? positiveInt(entry.height) : null;

    // Skip copying files we already know will be rejected (empty local file, >1 GB,
    // blocked program name, or past the 10-file message cap) while still keeping
    // their metadata so `checkPickedFiles` reports the exact refusal copy. Android
    // `content://` providers may omit `SIZE` before the stream is copied.
    const unknownContentSize = initialSize === 0 && sourceUri.startsWith("content://");
    const shouldCopy =
      copiedCount < maxFilesPerMessage &&
      (initialSize > 0 || unknownContentSize) &&
      initialSize <= maxFileSize &&
      !isBlockedFileName(rawName);

    if (!shouldCopy) {
      files.push({
        uri: sourceUri,
        name: rawName,
        size: initialSize,
        mimeType,
        width,
        height,
        isImage,
      });
      continue;
    }

    let target: File | null = null;
    try {
      ensureFolder();
      const slotPrefix = String(index + 1).padStart(2, "0");
      target = new File(folder, `${slotPrefix}-${safeFileName(rawName)}`);
      // Protect before copying so a concurrent sign-in/workspace-switch wipe
      // never removes a file still being prepared.
      protectedUris.add(target.uri);
      await new File(sourceUri).copy(target, { overwrite: true });

      const actualSize = readSize(target.uri, initialSize);
      if (actualSize <= 0 || actualSize > maxFileSize) {
        protectedUris.delete(target.uri);
        try {
          if (target.exists) {
            target.delete();
          }
        } catch {
          // Best-effort cleanup of rejected copy.
        }
        files.push({
          uri: sourceUri,
          name: rawName,
          size: actualSize,
          mimeType,
          width,
          height,
          isImage,
        });
        continue;
      }

      copiedCount += 1;
      const normalized = await maybeConvertHeic(
        target,
        rawName,
        mimeType,
        actualSize,
        folder,
        slotPrefix,
      );
      copiedUris.push(normalized.uri);
      files.push({
        uri: normalized.uri,
        name: normalized.name,
        size: normalized.size,
        mimeType: normalized.mimeType,
        width: normalized.width ?? width,
        height: normalized.height ?? height,
        isImage,
      });
    } catch {
      if (target !== null) {
        protectedUris.delete(target.uri);
        try {
          if (target.exists) {
            target.delete();
          }
        } catch {
          // Best-effort cleanup of partial copy.
        }
      }
      // Unreadable file: report as size 0 so the UI tells the person calmly.
      files.push({
        uri: sourceUri,
        name: rawName,
        size: 0,
        mimeType,
        width: null,
        height: null,
        isImage,
      });
    }
  }

  return { files, copiedUris };
};

const releaseShareProtection = (uris: ReadonlyArray<string>): void => {
  for (const uri of uris) {
    protectedUris.delete(uri);
  }
};

const cleanupSharedFiles = (uris: ReadonlyArray<string>, batchId?: string): void => {
  releaseShareProtection(uris);
  for (const uri of uris) {
    try {
      if (!isInsideShareCache(uri)) {
        continue;
      }
      const file = new File(uri);
      if (file.exists) {
        file.delete();
      }
    } catch {
      // Best-effort cleanup; cache wipe removes anything left.
    }
  }
  if (batchId !== undefined) {
    try {
      const folder = new Directory(shareIntentRoot(), safeBatchId(batchId));
      if (folder.exists && folder.list().length === 0) {
        folder.delete();
      }
    } catch {
      // Ignore if still in use or already deleted.
    }
  }
};

let batchCounter = 0;

export const expoSharePlatform: SharePlatform = {
  prepareFiles: prepareSharedFiles,
  cleanupFiles: cleanupSharedFiles,
  releaseProtection: releaseShareProtection,
  newBatchId: () => {
    batchCounter += 1;
    return `${String(Date.now())}-${String(batchCounter)}`;
  },
};
