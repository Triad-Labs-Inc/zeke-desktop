import type { StudioLibraryFile, StudioLibraryFileVersion, StudioScope } from "@zeke/shared";
import { Effect } from "effect";
import { randomUUID } from "node:crypto";
import { closeSync, constants, createReadStream } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { lstatIfExists, openFileNoFollow, studioMaxFileBytes } from "../../studio/fsHelpers.ts";
import { assertContainedPath } from "../../studio/pathContainment.ts";
import type { StudioAnswer, StudioSaveLibraryFileCopyResult } from "../../studioIpc.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import { runStoreAnswer } from "./studioProjection.ts";

/**
 * Low-level containment-verified (`O_NOFOLLOW`, regular-file) Studio library
 * file resolution, bounded reads, and atomic non-clobbering external export
 * writes shared by preview reading, document ops, and slides exports.
 */

export interface ResolvedContainedLibraryFile {
  readonly file: StudioLibraryFile;
  readonly version: StudioLibraryFileVersion | null;
  readonly absolutePath: string;
  readonly isLatest: boolean;
}

export const readFileBytesNoFollowAsync = async (
  filePath: string,
  maxBytes: number,
  containmentRoot: string,
): Promise<
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly reason: "too_large" | "io_error" }
> => {
  let fd: number;
  try {
    const opened = openFileNoFollow(filePath, { containmentRoot });
    fd = opened.fd;
    if (opened.stat.size > maxBytes) {
      closeSync(fd);
      return { ok: false, reason: "too_large" };
    }
  } catch {
    return { ok: false, reason: "io_error" };
  }

  let stream: ReturnType<typeof createReadStream>;
  try {
    stream = createReadStream("", { fd, autoClose: true, highWaterMark: 64 * 1024 });
  } catch {
    try {
      closeSync(fd);
    } catch {
      // Already closed.
    }
    return { ok: false, reason: "io_error" };
  }

  const chunks: Array<Uint8Array> = [];
  let total = 0;
  try {
    for await (const chunk of stream) {
      const buf: Uint8Array =
        chunk instanceof Uint8Array ? chunk : Buffer.from(String(chunk), "utf8");
      total += buf.byteLength;
      if (total > maxBytes) {
        stream.destroy();
        return { ok: false, reason: "too_large" };
      }
      chunks.push(buf);
    }
  } catch {
    return { ok: false, reason: "io_error" };
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const part of chunks) {
    combined.set(part, offset);
    offset += part.byteLength;
  }
  return { ok: true, bytes: combined };
};

export const resolveContainedLibraryFile = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly fileId: string;
  readonly versionNumber?: number;
  readonly onStoreError?: (error: StudioStoreError) => void;
}): Effect.Effect<StudioAnswer<ResolvedContainedLibraryFile>> =>
  Effect.gen(function* () {
    const { store, directories, scope, fileId, versionNumber, onStoreError } = args;
    const fileResult = yield* runStoreAnswer(store.getLibraryFile(scope, fileId), onStoreError);
    if (!fileResult.ok) {
      return fileResult;
    }
    const file = fileResult.data;
    if (file === undefined || file.deletedAt !== null) {
      return {
        ok: false as const,
        error: "not_found" as const,
        message: "That library file was not found.",
      };
    }

    const libPaths = yield* Effect.try({
      try: () => directories.libraryFilePaths(scope, fileId),
      catch: () => undefined,
    }).pipe(Effect.orElseSucceed(() => null));
    if (libPaths === null) {
      return {
        ok: false as const,
        error: "invalid_request" as const,
        message: "Invalid Studio file identifier.",
      };
    }

    if (versionNumber !== undefined) {
      const versionResult = yield* runStoreAnswer(
        store.getLibraryFileVersion(scope, fileId, versionNumber),
        onStoreError,
      );
      if (!versionResult.ok) {
        return versionResult;
      }
      const version = versionResult.data;
      if (version === undefined) {
        return {
          ok: false as const,
          error: "not_found" as const,
          message: "That earlier copy of this file is no longer kept.",
        };
      }
      const requiredPrefix = `library/${fileId}/versions/`;
      if (
        !version.snapshotPath.startsWith(requiredPrefix) ||
        version.snapshotPath.length <= requiredPrefix.length
      ) {
        return {
          ok: false as const,
          error: "not_found" as const,
          message: "Saved file snapshot failed safety verification.",
        };
      }
      const verified = yield* directories
        .validateAttachmentRelativePath(scope, version.snapshotPath)
        .pipe(
          Effect.flatMap((containedInStudio) =>
            Effect.try(() =>
              assertContainedPath(libPaths.versionsDir, containedInStudio, {
                rejectSymlinks: true,
              }),
            ),
          ),
          Effect.orElseSucceed(() => null),
        );
      if (verified === null) {
        return {
          ok: false as const,
          error: "not_found" as const,
          message: "This file version is missing or unavailable on disk.",
        };
      }
      return {
        ok: true as const,
        data: {
          file,
          version,
          absolutePath: verified,
          isLatest: file.latestVersionId === version.versionId,
        },
      };
    }

    // Live `current/` copy
    const requiredCurrentPrefix = `library/${fileId}/current/`;
    if (
      !file.storagePath.startsWith(requiredCurrentPrefix) ||
      file.storagePath.length <= requiredCurrentPrefix.length
    ) {
      return {
        ok: false as const,
        error: "not_found" as const,
        message: "Studio library file failed safety verification.",
      };
    }
    const verifiedCurrent = yield* directories
      .validateAttachmentRelativePath(scope, file.storagePath)
      .pipe(
        Effect.flatMap((containedInStudio) =>
          Effect.try(() =>
            assertContainedPath(libPaths.currentDir, containedInStudio, {
              rejectSymlinks: true,
            }),
          ),
        ),
        Effect.orElseSucceed(() => null),
      );

    if (verifiedCurrent === null) {
      return {
        ok: false as const,
        error: "not_found" as const,
        message: "This file is missing or unavailable on disk.",
      };
    }

    const versionsResult = yield* store
      .listLibraryFileVersions(scope, fileId)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<StudioLibraryFileVersion>));
    const latestVersion =
      (file.latestVersionId !== null
        ? versionsResult.find((entry) => entry.versionId === file.latestVersionId)
        : undefined) ??
      versionsResult[0] ??
      null;

    return {
      ok: true as const,
      data: {
        file,
        version: latestVersion,
        absolutePath: verifiedCurrent,
        isLatest: true,
      },
    };
  });

const writeBytesAtomicallyToDestinationAsync = async (
  bytes: Uint8Array,
  destinationPath: string,
): Promise<void> => {
  if (bytes.byteLength > studioMaxFileBytes) {
    throw new Error("Exported file exceeds the maximum allowed size.");
  }
  const destDir = path.dirname(destinationPath);
  const destDirStat = lstatIfExists(destDir);
  if (destDirStat === undefined || destDirStat.isSymbolicLink() || !destDirStat.isDirectory()) {
    throw new Error("Destination folder is unavailable.");
  }
  const existingDestStat = lstatIfExists(destinationPath);
  if (
    existingDestStat !== undefined &&
    (existingDestStat.isSymbolicLink() || !existingDestStat.isFile())
  ) {
    throw new Error("Destination cannot be a folder or symlink.");
  }

  let dstHandle: Awaited<ReturnType<typeof open>> | null = null;
  const tmpDestPath = path.join(destDir, `.zeke-export-${randomUUID()}`);
  let createdTmp = false;
  try {
    const openFlags =
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    dstHandle = await open(tmpDestPath, openFlags, 0o600);
    createdTmp = true;
    const dstStat = await dstHandle.stat();
    if (!dstStat.isFile()) {
      throw new Error("Temporary export target is not a regular file.");
    }
    let offset = 0;
    while (offset < bytes.byteLength) {
      const { bytesWritten } = await dstHandle.write(bytes, offset, bytes.byteLength - offset);
      if (bytesWritten <= 0) {
        throw new Error("Short write while saving exported file.");
      }
      offset += bytesWritten;
    }
    await dstHandle.close();
    dstHandle = null;

    const destStatBeforeRename = lstatIfExists(destinationPath);
    if (
      destStatBeforeRename !== undefined &&
      (destStatBeforeRename.isSymbolicLink() || !destStatBeforeRename.isFile())
    ) {
      throw new Error("Destination cannot be a folder or symlink.");
    }
    await rename(tmpDestPath, destinationPath);
    createdTmp = false;
  } finally {
    if (dstHandle !== null) {
      await dstHandle.close().catch(() => undefined);
    }
    if (createdTmp) {
      await rm(tmpDestPath, { force: true }).catch(() => undefined);
    }
  }
};

/**
 * Atomically writes exported bytes to a user-selected destination strictly
 * outside Zeke's managed/denied storage roots without clobbering symlinks or
 * hard links.
 */
export const writeExportedBytesToPath = (args: {
  readonly directories: StudioDirectoriesService;
  readonly bytes: Uint8Array;
  readonly destinationPath: string;
}): Effect.Effect<StudioAnswer<StudioSaveLibraryFileCopyResult>> =>
  Effect.gen(function* () {
    const dest = args.destinationPath;
    if (dest.length === 0 || dest.includes("\0") || !path.isAbsolute(dest)) {
      return {
        ok: false as const,
        error: "invalid_request" as const,
        message: "Choose a valid destination path to save the export.",
      };
    }
    if (
      args.directories.isInsideManagedOrDeniedRoot(dest) ||
      args.directories.isInsideManagedOrDeniedRoot(path.dirname(dest))
    ) {
      return {
        ok: false as const,
        error: "invalid_request" as const,
        message: "Choose a folder outside Zeke's managed storage to save the export.",
      };
    }
    const written = yield* Effect.tryPromise({
      try: () => writeBytesAtomicallyToDestinationAsync(args.bytes, dest),
      catch: () => undefined,
    }).pipe(
      Effect.as({ ok: true as const }),
      Effect.catch(() =>
        Effect.succeed({
          ok: false as const,
          error: "storage_error" as const,
          message: "Could not save the exported file to that location.",
        }),
      ),
    );
    if (!written.ok) {
      return written;
    }
    return {
      ok: true as const,
      data: {
        saved: true,
        fileName: path.basename(dest),
      },
    };
  });
