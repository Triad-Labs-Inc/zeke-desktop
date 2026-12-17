import {
  checkStudioDeckOverflow,
  collectEnvelopeAndDeckCharts,
  collectReferencedSlideAssetIds,
  detectFileKind,
  fileContentTypes,
  isSafeDocumentId,
  isSafeLibraryAssetFileId,
  StudioDocumentEnvelopeSchema,
  type StudioLibraryFile,
  type StudioLibraryFileVersion,
  studioMaxDocumentAssets,
  studioMaxDocumentBytes,
  studioMaxDocumentCharts,
  studioMaxDocumentElements,
  type StudioScope,
  validateStudioSlidesDeck,
} from "@zeke/shared";
import { studioFileKindForPath, studioSafeServeMimeType } from "@zeke/shared/studioFileUrls";
import { Effect, Option, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { closeSync, constants, createReadStream } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import path from "node:path";
import {
  copyFileSafeAsync,
  lstatIfExists,
  openFileNoFollow,
  studioMaxFileBytes,
} from "../../studio/fsHelpers.ts";
import { assertContainedPath } from "../../studio/pathContainment.ts";
import type {
  StudioAnswer,
  StudioLibraryFilePreviewPayload,
  StudioResolvedPreviewAsset,
  StudioSaveLibraryFileCopyResult,
} from "../../studioIpc.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import { sanitizeAttachmentName, type StudioDirectoriesService } from "./StudioDirectories.ts";
import { runStoreAnswer } from "./studioProjection.ts";

/**
 * Sandboxed main-process Studio library file preview reader, historical
 * read-only staging, Reveal in Finder, Open in app, and Save a copy.
 *
 * Security invariants:
 * - Every file path is strictly verified inside `library/<fileId>/current/`
 *   or `library/<fileId>/versions/` (`rejectSymlinks: true`, regular file,
 *   `O_NOFOLLOW`), scoped to Main's authoritative `(accountId, workspaceId)`.
 * - Preview byte reads are strictly bounded per file kind and never disclose
 *   raw host filesystem paths in responses or error messages.
 * - Opening or revealing a historical version stages a read-only (`0o400`) copy
 *   inside `<scopeDir>/previews/` so immutable version snapshots are never
 *   exposed directly and explicit account removal cleans up all staged copies.
 */

export const studioMaxPreviewBytes = 32 * 1024 * 1024;
export const studioMaxTextPreviewBytes = 4 * 1024 * 1024;
export const studioMaxImagePreviewBytes = 16 * 1024 * 1024;
export const studioMaxSlidesAssetPreviewBytes = 8 * 1024 * 1024;
export const studioMaxSlidesTotalAssetsPreviewBytes = 24 * 1024 * 1024;

const decodeStudioDocumentEnvelope = Schema.decodeUnknownOption(StudioDocumentEnvelopeSchema);

const isSlidesDocumentPath = (filePath: string): boolean =>
  filePath.toLowerCase().endsWith(".slides.json");

const isSlidesLibraryFile = (
  file: Pick<StudioLibraryFile, "relativePath" | "displayName">,
): boolean => isSlidesDocumentPath(file.relativePath) || isSlidesDocumentPath(file.displayName);

export interface ResolvedContainedLibraryFile {
  readonly file: StudioLibraryFile;
  readonly version: StudioLibraryFileVersion | null;
  readonly absolutePath: string;
  readonly isLatest: boolean;
}

const inlinePreviewableMimes = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "text/markdown",
  "text/csv",
  "text/tab-separated-values",
  "application/json",
  "text/plain",
]);

const isInlinePreviewableFile = (
  file: Pick<StudioLibraryFile, "relativePath" | "displayName">,
  safeMimeType: string,
): boolean => {
  if (isSlidesLibraryFile(file)) {
    return true;
  }
  const kind = studioFileKindForPath(file.relativePath);
  const ext = path.extname(file.relativePath).toLowerCase();
  if (
    kind === "pdf" ||
    kind === "image" ||
    kind === "markdown" ||
    kind === "csv" ||
    kind === "code" ||
    kind === "text" ||
    ext === ".svg"
  ) {
    return true;
  }
  return inlinePreviewableMimes.has(safeMimeType);
};

const previewByteLimitForFile = (
  file: Pick<StudioLibraryFile, "relativePath" | "displayName">,
): number => {
  if (isSlidesLibraryFile(file)) {
    return studioMaxDocumentBytes;
  }
  const kind = studioFileKindForPath(file.relativePath);
  const ext = path.extname(file.relativePath).toLowerCase();
  if (
    kind === "markdown" ||
    kind === "csv" ||
    kind === "code" ||
    kind === "text" ||
    ext === ".svg"
  ) {
    return studioMaxTextPreviewBytes;
  }
  if (kind === "image") {
    return studioMaxImagePreviewBytes;
  }
  return studioMaxPreviewBytes;
};

const statFileNoFollowSize = (filePath: string, containmentRoot: string): number | null => {
  try {
    const opened = openFileNoFollow(filePath, { containmentRoot });
    const size = opened.stat.size;
    closeSync(opened.fd);
    return size;
  } catch {
    return null;
  }
};

const readFileBytesNoFollowAsync = async (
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

const copyFileNoFollowToDestinationAsync = async (
  sourcePath: string,
  destinationPath: string,
  sourceContainmentRoot: string,
): Promise<void> => {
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

  const opened = openFileNoFollow(sourcePath, { containmentRoot: sourceContainmentRoot });
  let fdOwned = true;
  let dstHandle: Awaited<ReturnType<typeof open>> | null = null;
  const tmpDestPath = path.join(destDir, `.zeke-export-${randomUUID()}`);
  let createdTmp = false;
  try {
    if (opened.stat.size > studioMaxFileBytes) {
      throw new Error("File is too large to export.");
    }
    // Write into an exclusive sibling temp file and atomically replace the destination
    // entry via `rename()` so a hard link to a managed file is NEVER truncated in place
    // and failed exports never corrupt or partially overwrite an existing destination.
    const openFlags =
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    dstHandle = await open(tmpDestPath, openFlags, 0o600);
    createdTmp = true;
    const dstStat = await dstHandle.stat();
    if (!dstStat.isFile()) {
      throw new Error("Temporary export target is not a regular file.");
    }
    const reader = createReadStream("", {
      fd: opened.fd,
      autoClose: true,
      highWaterMark: 64 * 1024,
    });
    fdOwned = false;
    let total = 0;
    for await (const chunk of reader) {
      const buf = chunk instanceof Uint8Array ? chunk : Buffer.from(String(chunk), "utf8");
      total += buf.byteLength;
      if (total > studioMaxFileBytes) {
        reader.destroy();
        throw new Error("File is too large to export.");
      }
      let offset = 0;
      while (offset < buf.byteLength) {
        const { bytesWritten } = await dstHandle.write(buf, offset, buf.byteLength - offset);
        if (bytesWritten <= 0) {
          throw new Error("Short write while exporting file.");
        }
        offset += bytesWritten;
      }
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
    if (fdOwned) {
      try {
        closeSync(opened.fd);
      } catch {
        // Already closed.
      }
    }
    if (dstHandle !== null) {
      await dstHandle.close().catch(() => undefined);
    }
    if (createdTmp) {
      await rm(tmpDestPath, { force: true }).catch(() => undefined);
    }
  }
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
          message: `Version v${versionNumber} was not found.`,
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

export const readStudioLibraryFilePreview = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly fileId: string;
  readonly versionNumber?: number;
  readonly onStoreError?: (error: StudioStoreError) => void;
}): Effect.Effect<StudioAnswer<StudioLibraryFilePreviewPayload>> =>
  Effect.gen(function* () {
    const resolved = yield* resolveContainedLibraryFile(args);
    if (!resolved.ok) {
      return resolved;
    }
    const { file, version, absolutePath, isLatest } = resolved.data;
    const safeMimeType = studioSafeServeMimeType(file.mimeType);
    if (!isInlinePreviewableFile(file, safeMimeType)) {
      const sizeBytes = statFileNoFollowSize(absolutePath, args.directories.studioRoot);
      if (sizeBytes === null) {
        return {
          ok: false as const,
          error: "not_found" as const,
          message: "This file is missing or unavailable on disk.",
        };
      }
      return {
        ok: true as const,
        data: {
          fileId: file.fileId,
          versionId: version?.versionId ?? file.latestVersionId,
          versionNumber: version?.versionNumber ?? null,
          isLatest,
          displayName: file.displayName,
          relativePath: file.relativePath,
          mimeType: safeMimeType,
          sizeBytes,
          bytes: new Uint8Array(0),
        },
      };
    }
    const maxBytes = previewByteLimitForFile(file);
    const read = yield* Effect.promise(() =>
      readFileBytesNoFollowAsync(absolutePath, maxBytes, args.directories.studioRoot),
    );
    if (!read.ok) {
      if (read.reason === "too_large") {
        return {
          ok: false as const,
          error: "invalid_state" as const,
          message: "This file is too large to preview here. Open in app or save a copy instead.",
        };
      }
      return {
        ok: false as const,
        error: "not_found" as const,
        message: "This file is missing or unavailable on disk.",
      };
    }

    if (isSlidesLibraryFile(file)) {
      return yield* buildSlidesPreviewPayload({
        store: args.store,
        directories: args.directories,
        scope: args.scope,
        file,
        version,
        isLatest,
        safeMimeType,
        bytes: read.bytes,
        ...(args.onStoreError !== undefined ? { onStoreError: args.onStoreError } : {}),
      });
    }

    return {
      ok: true as const,
      data: {
        fileId: file.fileId,
        versionId: version?.versionId ?? file.latestVersionId,
        versionNumber: version?.versionNumber ?? null,
        isLatest,
        displayName: file.displayName,
        relativePath: file.relativePath,
        mimeType: safeMimeType,
        sizeBytes: read.bytes.byteLength,
        bytes: read.bytes,
      },
    };
  });

const buildSlidesPreviewPayload = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly file: StudioLibraryFile;
  readonly version: StudioLibraryFileVersion | null;
  readonly isLatest: boolean;
  readonly safeMimeType: string;
  readonly bytes: Uint8Array;
  readonly onStoreError?: (error: StudioStoreError) => void;
}): Effect.Effect<StudioAnswer<StudioLibraryFilePreviewPayload>> =>
  Effect.gen(function* () {
    const {
      store,
      directories,
      scope,
      file,
      version,
      isLatest,
      safeMimeType,
      bytes,
      onStoreError,
    } = args;
    const textFallback = (notice: string): StudioAnswer<StudioLibraryFilePreviewPayload> => ({
      ok: true,
      data: {
        kind: "text",
        fileId: file.fileId,
        versionId: version?.versionId ?? file.latestVersionId,
        versionNumber: version?.versionNumber ?? null,
        isLatest,
        displayName: file.displayName,
        relativePath: file.relativePath,
        mimeType: safeMimeType,
        sizeBytes: bytes.byteLength,
        bytes,
        notice,
      },
    });

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      return textFallback(
        "This slides document is not valid JSON. Showing raw source text instead.",
      );
    }

    const decoded = decodeStudioDocumentEnvelope(parsedJson);
    if (Option.isNone(decoded) || decoded.value.kind !== "slides") {
      return textFallback(
        "This file is not a valid Studio slides document. Showing raw source text instead.",
      );
    }

    const envelope = decoded.value;
    let totalChartCount = envelope.charts.length;
    for (const el of envelope.elements) {
      if (el.chart !== undefined) {
        totalChartCount += 1;
      }
    }
    if (
      envelope.assets.length > studioMaxDocumentAssets ||
      totalChartCount > studioMaxDocumentCharts ||
      envelope.elements.length > studioMaxDocumentElements
    ) {
      return textFallback(
        "This slides document exceeds preview size limits. Showing raw source text instead.",
      );
    }

    const assetIds = new Set<string>(envelope.assets.map((asset) => asset.assetId));
    const chartIds = new Set<string>(envelope.charts.map((chart) => chart.id));
    for (const el of envelope.elements) {
      if (el.chart !== undefined) {
        chartIds.add(el.chart.id);
      }
    }

    const validatedDeck = validateStudioSlidesDeck(envelope.body?.deck, { assetIds, chartIds });
    if (!validatedDeck.ok) {
      return textFallback(
        "This slides deck failed structure validation. Showing raw source text instead.",
      );
    }

    const deck = validatedDeck.value;
    for (const slide of deck.slides) {
      for (const el of slide.elements) {
        if (el.kind === "chart" && el.chart !== undefined) {
          totalChartCount += 1;
          if (totalChartCount > studioMaxDocumentCharts) {
            return textFallback(
              "This slides document exceeds preview chart limits. Showing raw source text instead.",
            );
          }
        }
      }
    }
    const referencedAssetIds = collectReferencedSlideAssetIds(deck);
    const resolvedAssets: Record<string, StudioResolvedPreviewAsset> = {};
    const seenAssetIds = new Set<string>();
    let totalAssetBytes = 0;

    for (const asset of envelope.assets) {
      if (
        !isSafeDocumentId(asset.assetId) ||
        seenAssetIds.has(asset.assetId) ||
        !referencedAssetIds.has(asset.assetId) ||
        !isSafeLibraryAssetFileId(asset.libraryFileId)
      ) {
        continue;
      }
      seenAssetIds.add(asset.assetId);
      const remainingBudget = studioMaxSlidesTotalAssetsPreviewBytes - totalAssetBytes;
      if (remainingBudget <= 0) {
        break;
      }
      const resolvedAsset = yield* resolveContainedLibraryFile({
        store,
        directories,
        scope,
        fileId: asset.libraryFileId,
        ...(onStoreError !== undefined ? { onStoreError } : {}),
      });
      if (!resolvedAsset.ok) {
        continue;
      }
      const perAssetMax = Math.min(studioMaxSlidesAssetPreviewBytes, remainingBudget);
      const assetRead = yield* Effect.promise(() =>
        readFileBytesNoFollowAsync(
          resolvedAsset.data.absolutePath,
          perAssetMax,
          directories.studioRoot,
        ),
      );
      if (!assetRead.ok) {
        continue;
      }
      // Sniff actual magic bytes instead of trusting stored metadata MIME types.
      const detectedKind = detectFileKind(assetRead.bytes);
      if (detectedKind === null) {
        continue;
      }
      const detectedMime = fileContentTypes[detectedKind];
      totalAssetBytes += assetRead.bytes.byteLength;
      const base64 = Buffer.from(assetRead.bytes).toString("base64");
      Object.defineProperty(resolvedAssets, asset.assetId, {
        value: {
          dataUrl: `data:${detectedMime};base64,${base64}`,
          mimeType: detectedMime,
        },
        enumerable: true,
        configurable: true,
        writable: false,
      });
    }

    const charts = collectEnvelopeAndDeckCharts(envelope, deck);
    const overflowIssues = checkStudioDeckOverflow(deck);

    return {
      ok: true as const,
      data: {
        kind: "slides" as const,
        fileId: file.fileId,
        versionId: version?.versionId ?? file.latestVersionId,
        versionNumber: version?.versionNumber ?? null,
        isLatest,
        displayName: file.displayName,
        relativePath: file.relativePath,
        mimeType: safeMimeType,
        sizeBytes: bytes.byteLength,
        bytes,
        file,
        version,
        deck,
        charts,
        overflowIssues,
        resolvedAssets,
      },
    };
  });

export const stageReadOnlyHistoricalPreviewCopy = (args: {
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly snapshotPath: string;
  readonly displayName: string;
  readonly versionNumber: number;
}): Effect.Effect<StudioAnswer<string>> =>
  Effect.gen(function* () {
    const previewsDirResult = yield* args.directories.ensurePreviewsDir(args.scope).pipe(
      Effect.map((dir) => ({ ok: true as const, dir })),
      Effect.catch((error) =>
        Effect.succeed({
          ok: false as const,
          error: "storage_error" as const,
          message: error.message,
        }),
      ),
    );
    if (!previewsDirResult.ok) {
      return previewsDirResult;
    }

    const safeName = sanitizeAttachmentName(args.displayName);
    const rawExt = path.extname(safeName);
    const ext = rawExt.slice(0, 24);
    const stem = (rawExt.length > 0 ? safeName.slice(0, -rawExt.length) : safeName).slice(0, 120);
    const stagedName = `${stem}-v${args.versionNumber}-${randomUUID().slice(0, 8)}${ext}`;

    const targetPath = yield* Effect.try(() =>
      assertContainedPath(previewsDirResult.dir, stagedName, {
        allowNonExistent: true,
        rejectSymlinks: true,
      }),
    ).pipe(
      Effect.map((verified) => ({ ok: true as const, verified })),
      Effect.catch(() =>
        Effect.succeed({
          ok: false as const,
          error: "storage_error" as const,
          message: "Could not prepare a read-only preview copy for this version.",
        }),
      ),
    );
    if (!targetPath.ok) {
      return targetPath;
    }

    const copied = yield* Effect.tryPromise({
      try: () =>
        copyFileSafeAsync(args.snapshotPath, targetPath.verified, {
          mode: 0o400,
          maxBytes: studioMaxFileBytes,
          preferCoW: true,
          sourceContainmentRoot: args.directories.studioRoot,
        }),
      catch: () => undefined,
    }).pipe(
      Effect.as({ ok: true as const }),
      Effect.catch(() =>
        Effect.succeed({
          ok: false as const,
          error: "storage_error" as const,
          message: "Could not prepare a read-only copy of this version.",
        }),
      ),
    );
    if (!copied.ok) {
      return copied;
    }
    return { ok: true as const, data: targetPath.verified };
  });

export const defaultSaveFileNameFor = (displayName: string, versionNumber?: number): string => {
  const safeName = sanitizeAttachmentName(displayName);
  if (versionNumber === undefined) {
    return safeName;
  }
  const ext = path.extname(safeName);
  const stem = ext.length > 0 ? safeName.slice(0, -ext.length) : safeName;
  return `${stem}-v${versionNumber}${ext}`;
};

export const exportContainedLibraryFileToPath = (args: {
  readonly directories: StudioDirectoriesService;
  readonly sourcePath: string;
  readonly destinationPath: string;
}): Effect.Effect<StudioAnswer<StudioSaveLibraryFileCopyResult>> =>
  Effect.gen(function* () {
    const dest = args.destinationPath;
    if (dest.length === 0 || dest.includes("\0") || !path.isAbsolute(dest)) {
      return {
        ok: false as const,
        error: "invalid_request" as const,
        message: "Choose a valid destination path to save a copy.",
      };
    }
    if (
      args.directories.isInsideManagedOrDeniedRoot(dest) ||
      args.directories.isInsideManagedOrDeniedRoot(path.dirname(dest))
    ) {
      return {
        ok: false as const,
        error: "invalid_request" as const,
        message: "Choose a folder outside Zeke's managed storage to save a copy.",
      };
    }
    const copied = yield* Effect.tryPromise({
      try: () =>
        copyFileNoFollowToDestinationAsync(args.sourcePath, dest, args.directories.studioRoot),
      catch: () => undefined,
    }).pipe(
      Effect.as({ ok: true as const }),
      Effect.catch(() =>
        Effect.succeed({
          ok: false as const,
          error: "storage_error" as const,
          message: "Could not save a copy to that location.",
        }),
      ),
    );
    if (!copied.ok) {
      return copied;
    }
    return {
      ok: true as const,
      data: {
        saved: true,
        fileName: path.basename(dest),
      },
    };
  });
