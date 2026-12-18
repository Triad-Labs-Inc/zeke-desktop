import {
  isSafeLibraryAssetFileId,
  type StudioLibraryFile,
  type StudioLibraryFileVersion,
  type StudioScope,
} from "@zeke/shared";
import {
  type DocImageContentType,
  docImageContentTypeOf,
  docImageKindOf,
  docImageMaxBytes,
  isDocImageSize,
} from "@zeke/shared/docImageRules";
import { imageSizeOf } from "@zeke/shared/imageSizes";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { StudioAnswer, StudioDocImageImport } from "../../studioIpc.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import { readFileBytesNoFollowAsync, resolveContainedLibraryFile } from "./studioContainedFile.ts";
import { importAttachmentsToLibrary } from "./studioFileImport.ts";
import { cleanupUncommittedDir, type StudioLibraryFileLock } from "./studioLibraryPromotion.ts";
import type { StudioProjection } from "./studioProjection.ts";

/**
 * Images moving between Studio's library and a Space document, the same
 * for every kind: a publish's images (`studioPublish.ts`) and a private
 * copy's (`studioPrivateCopy.ts`). Each is judged by its own bytes, as the
 * server judges a doc's: PNG, JPEG, GIF or WebP within `docImageRules.ts`,
 * never SVG or markup, whatever a name or a stored type says.
 */

/** What a doc image's bytes are. */
export interface CheckedDocImage {
  readonly mimeType: DocImageContentType;
  readonly width: number;
  readonly height: number;
}

/** What `bytes` are as a doc's image, or `null` when a doc does not take them. */
export const checkDocImage = (bytes: Uint8Array): CheckedDocImage | null => {
  const kind = bytes.byteLength > 0 ? docImageKindOf(bytes) : null;
  const size = kind === null ? null : imageSizeOf(bytes);
  if (
    kind === null ||
    size === null ||
    !isDocImageSize(bytes.byteLength, size.width, size.height)
  ) {
    return null;
  }
  return { mimeType: docImageContentTypeOf(kind), width: size.width, height: size.height };
};

/** SHA-256 hex of `bytes`. */
export const sha256Hex = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

/**
 * The latest bytes of the library file `libraryFileId` in `scope`, read
 * without following a link and only inside Studio's own folder, at most
 * `docImageMaxBytes`; `null` for a file that is gone, unreadable or not a
 * doc image.
 */
export const readLibraryDocImage = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly libraryFileId: string;
}): Effect.Effect<Uint8Array | null> =>
  Effect.gen(function* () {
    if (!isSafeLibraryAssetFileId(args.libraryFileId)) {
      return null;
    }
    const resolved = yield* resolveContainedLibraryFile({
      store: args.store,
      directories: args.directories,
      scope: args.scope,
      fileId: args.libraryFileId,
    });
    if (!resolved.ok) {
      return null;
    }
    const read = yield* Effect.promise(() =>
      readFileBytesNoFollowAsync(
        resolved.data.absolutePath,
        docImageMaxBytes,
        args.directories.studioRoot,
      ),
    );
    return read.ok && checkDocImage(read.bytes) !== null ? read.bytes : null;
  });

/** One image {@link importDocImagesToLibrary} added. */
export interface ImportedDocImage {
  readonly libraryFileId: string;
  readonly mimeType: DocImageContentType;
  readonly width: number;
  readonly height: number;
}

const extensionOf: Record<DocImageContentType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

/**
 * Removes the library files `fileIds` an operation just added, rows and
 * folders, as if they had never been added. Never fails: what it cannot
 * remove is logged, without an id.
 */
export const purgeLibraryFiles = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly fileIds: ReadonlyArray<string>;
}): Effect.Effect<void> =>
  Effect.forEach(
    args.fileIds,
    (fileId) =>
      args.store.purgeLibraryFile(args.scope, fileId).pipe(
        Effect.catch(() => Effect.logWarning("An added Studio library file could not be removed.")),
        Effect.andThen(
          Effect.sync(() => {
            cleanupUncommittedDir(
              args.directories.importsRootDir(args.scope),
              args.directories.importPaths(args.scope, fileId).importDir,
            );
            cleanupUncommittedDir(
              args.directories.libraryRootDir(args.scope),
              args.directories.libraryFilePaths(args.scope, fileId).fileDir,
            );
          }),
        ),
      ),
    { discard: true },
  );

/**
 * Adds `images` to the library of `scope` through the attachment import
 * every file takes (`importAttachmentsToLibrary`: a copy under Studio's
 * own folder, verified, promoted with its row in one SQLite transaction),
 * named `image-<n>.<ext>` by their bytes: all of them, or none. Each is
 * checked first; when one is refused or fails, the ones already added are
 * removed ({@link purgeLibraryFiles}). The window is not told: the caller
 * keeps or removes them ({@link purgeLibraryFiles}) once it knows.
 */
export const importDocImagesToLibrary = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly images: ReadonlyArray<Uint8Array>;
  readonly fileLock?: StudioLibraryFileLock;
  readonly onStoreError?: (scope: StudioScope, error: StudioStoreError) => void;
  readonly onVersionCommitted?: (
    scope: StudioScope,
    file: StudioLibraryFile,
    version: StudioLibraryFileVersion,
  ) => void;
}): Effect.Effect<StudioAnswer<ReadonlyArray<ImportedDocImage>>> =>
  Effect.gen(function* () {
    const imported: Array<ImportedDocImage> = [];
    const notAdded = {
      ok: false as const,
      error: "storage_error" as const,
      message: "Could not add the images to your Studio library.",
    };
    const added = yield* Effect.gen(function* () {
      for (const [index, bytes] of args.images.entries()) {
        const checked = checkDocImage(bytes);
        if (checked === null) {
          return {
            ok: false as const,
            error: "invalid_request" as const,
            message: "An image is not a PNG, JPEG, GIF or WebP a document can show.",
          };
        }
        const fileName = `image-${index + 1}.${extensionOf[checked.mimeType]}`;
        // The import copies from a path: the checked bytes go to a private folder first.
        const answer = yield* Effect.acquireUseRelease(
          Effect.tryPromise(() => mkdtemp(path.join(tmpdir(), "zeke-doc-image-"))),
          (folder) =>
            Effect.gen(function* () {
              const sourcePath = path.join(folder, fileName);
              yield* Effect.tryPromise(() => writeFile(sourcePath, bytes, { mode: 0o600 }));
              return yield* importAttachmentsToLibrary({
                store: args.store,
                directories: args.directories,
                scope: args.scope,
                chatId: null,
                filePaths: [sourcePath],
                ...(args.fileLock !== undefined ? { fileLock: args.fileLock } : {}),
                ...(args.onStoreError !== undefined ? { onStoreError: args.onStoreError } : {}),
                ...(args.onVersionCommitted !== undefined
                  ? { onVersionCommitted: args.onVersionCommitted }
                  : {}),
              });
            }),
          (folder) =>
            Effect.promise(() => rm(folder, { recursive: true, force: true })).pipe(Effect.ignore),
        ).pipe(Effect.catch(() => Effect.succeed(notAdded)));
        const record = answer.ok ? answer.data[0] : undefined;
        if (record === undefined) {
          return answer.ok ? notAdded : answer;
        }
        imported.push({ libraryFileId: record.file.fileId, ...checked });
      }
      const data: ReadonlyArray<ImportedDocImage> = imported;
      return { ok: true as const, data };
    }).pipe(
      // A stop part way (an interruption) removes what was added, as a failure does.
      Effect.onInterrupt(() =>
        purgeLibraryFiles({ ...args, fileIds: imported.map((image) => image.libraryFileId) }),
      ),
    );
    if (!added.ok) {
      yield* purgeLibraryFiles({ ...args, fileIds: imported.map((image) => image.libraryFileId) });
    }
    return added;
  });

/** `name` with the extension `mimeType` calls for, so the library files it as what it is. */
const docImageFileName = (name: string, mimeType: DocImageContentType) => {
  const stem = path
    .basename(name.replaceAll("\\", "/"))
    .replace(/\.[^.]*$/, "")
    .replaceAll(/[^\p{L}\p{N} _-]+/gu, "")
    .trim()
    .slice(0, 80);
  return `${stem.length > 0 ? stem : "image"}.${extensionOf[mimeType]}`;
};

/**
 * One image for a private doc, from a file picker, a drop or a paste, added
 * to the library through the attachment import (`importAttachmentsToLibrary`)
 * and shown in the window's library at once. Taken only when its bytes are
 * a PNG, JPEG, GIF or WebP a doc can show ({@link checkDocImage}), whatever
 * its name says.
 */
export const importDocImageToLibrary = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly fileLock?: StudioLibraryFileLock;
  readonly projection?: StudioProjection;
  readonly onStoreError?: (scope: StudioScope, error: StudioStoreError) => void;
  readonly onVersionCommitted?: (
    scope: StudioScope,
    file: StudioLibraryFile,
    version: StudioLibraryFileVersion,
  ) => void;
}): Effect.Effect<StudioAnswer<StudioDocImageImport>> =>
  Effect.gen(function* () {
    const checked = args.bytes.byteLength > docImageMaxBytes ? null : checkDocImage(args.bytes);
    if (checked === null) {
      return {
        ok: false as const,
        error: "invalid_request" as const,
        message: "Only a PNG, JPEG, GIF or WebP image within the size limits can go in a doc.",
      };
    }
    const notAdded = {
      ok: false as const,
      error: "storage_error" as const,
      message: "Could not add the image to your Studio library.",
    };
    const fileName = docImageFileName(args.name, checked.mimeType);
    return yield* Effect.acquireUseRelease(
      Effect.tryPromise(() => mkdtemp(path.join(tmpdir(), "zeke-doc-image-"))),
      (folder) =>
        Effect.gen(function* () {
          const sourcePath = path.join(folder, fileName);
          yield* Effect.tryPromise(() => writeFile(sourcePath, args.bytes, { mode: 0o600 }));
          const imported = yield* importAttachmentsToLibrary({
            store: args.store,
            directories: args.directories,
            scope: args.scope,
            chatId: null,
            filePaths: [sourcePath],
            ...(args.fileLock !== undefined ? { fileLock: args.fileLock } : {}),
            ...(args.projection !== undefined ? { projection: args.projection } : {}),
            ...(args.onStoreError !== undefined ? { onStoreError: args.onStoreError } : {}),
            ...(args.onVersionCommitted !== undefined
              ? { onVersionCommitted: args.onVersionCommitted }
              : {}),
          });
          if (!imported.ok) {
            return imported;
          }
          const record = imported.data[0];
          if (record === undefined) {
            return notAdded;
          }
          return {
            ok: true as const,
            data: { libraryFileId: record.file.fileId, ...checked },
          };
        }),
      (folder) =>
        Effect.promise(() => rm(folder, { recursive: true, force: true })).pipe(Effect.ignore),
    ).pipe(Effect.catch(() => Effect.succeed(notAdded)));
  });
