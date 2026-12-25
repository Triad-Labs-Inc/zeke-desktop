import { checkStudioBoardBody } from "@zeke/doc-format/whiteboardFile";
import {
  collectEnvelopeAndDeckCharts,
  resolveStudioSheetChartSpec,
  type StudioChartSpec,
  studioCompanionPdfProvenanceVersion,
  StudioDocumentEnvelopeSchema,
  type StudioLibraryFile,
  type StudioLibraryFileVersion,
  studioMaxDocumentAssets,
  studioMaxDocumentBytes,
  studioMaxDocumentCharts,
  studioMaxDocumentElements,
  type StudioScope,
  type StudioSlideResolvedAsset,
  validateStudioSheetsWorkbook,
  validateStudioSlidesDeck,
} from "@zeke/shared";
import { isStudioBoardPath } from "@zeke/shared/studioBoards";
import { studioDocBodyOf, isStudioDocPath } from "@zeke/shared/studioDocs";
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
import { isStudioMarkdownFile } from "../../studioPublishKinds.ts";
import type {
  StudioAnswer,
  StudioLibraryFilePreviewPayload,
  StudioSaveLibraryFileCopyResult,
} from "../../studioIpc.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import { sanitizeAttachmentName, type StudioDirectoriesService } from "./StudioDirectories.ts";
import {
  readFileBytesNoFollowAsync,
  resolveContainedLibraryFile,
  type ResolvedContainedLibraryFile,
} from "./studioContainedFile.ts";
import { resolveStudioDocAssets } from "./studioDocAssets.ts";
import { readPrivateDocSnapshot } from "./studioDocYjs.ts";
import {
  resolveStudioSlidesAssets,
  studioMaxSlidesAssetPreviewBytes,
  studioMaxSlidesTotalAssetsPreviewBytes,
} from "./studioSlidesAssets.ts";
import {
  computeSlidesCompanionSourceSha256,
  readVerifiedCompanionPdfAsync,
  sha256HexBytes,
} from "./studioSlidesPdfExport.ts";

export {
  resolveContainedLibraryFile,
  studioMaxSlidesAssetPreviewBytes,
  studioMaxSlidesTotalAssetsPreviewBytes,
  type ResolvedContainedLibraryFile,
};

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
export const studioMaxCombinedPreviewBytes = 40 * 1024 * 1024;
export const studioMaxTextPreviewBytes = 4 * 1024 * 1024;
export const studioMaxImagePreviewBytes = 16 * 1024 * 1024;

const decodeStudioDocumentEnvelope = Schema.decodeUnknownOption(StudioDocumentEnvelopeSchema);

const isSlidesDocumentPath = (filePath: string): boolean =>
  filePath.toLowerCase().endsWith(".slides.json");

const isSlidesLibraryFile = (
  file: Pick<StudioLibraryFile, "relativePath" | "displayName">,
): boolean => isSlidesDocumentPath(file.relativePath) || isSlidesDocumentPath(file.displayName);

const isDocLibraryFile = (file: Pick<StudioLibraryFile, "relativePath" | "displayName">) =>
  isStudioDocPath(file.relativePath) || isStudioDocPath(file.displayName);

const isBoardLibraryFile = (file: Pick<StudioLibraryFile, "relativePath" | "displayName">) =>
  isStudioBoardPath(file.relativePath) || isStudioBoardPath(file.displayName);

const isSheetsDocumentPath = (filePath: string): boolean =>
  filePath.toLowerCase().endsWith(".sheets.json");

const isSheetsLibraryFile = (
  file: Pick<StudioLibraryFile, "relativePath" | "displayName">,
): boolean => isSheetsDocumentPath(file.relativePath) || isSheetsDocumentPath(file.displayName);

const isNativeLibraryFile = (file: Pick<StudioLibraryFile, "relativePath" | "displayName">) =>
  isSlidesLibraryFile(file) ||
  isSheetsLibraryFile(file) ||
  isDocLibraryFile(file) ||
  isBoardLibraryFile(file);

const pptxMimeType = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

const isPptxLibraryFile = (
  file: Pick<StudioLibraryFile, "relativePath" | "displayName">,
  safeMimeType: string,
): boolean =>
  path.extname(file.relativePath).toLowerCase() === ".pptx" ||
  path.extname(file.displayName).toLowerCase() === ".pptx" ||
  safeMimeType === pptxMimeType;

const inlinePreviewableMimes = new Set([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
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
  if (isNativeLibraryFile(file)) {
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
    ext === ".svg" ||
    ext === ".pptx" ||
    ext === ".xlsx"
  ) {
    return true;
  }
  return inlinePreviewableMimes.has(safeMimeType);
};

const previewByteLimitForFile = (
  file: Pick<StudioLibraryFile, "relativePath" | "displayName">,
): number => {
  if (isNativeLibraryFile(file)) {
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

const loadVerifiedCompanionPdfForPreview = (args: {
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly file: Pick<StudioLibraryFile, "fileId">;
  readonly version: StudioLibraryFileVersion | null;
  readonly bytes: Uint8Array;
  readonly resolvedAssets?: Readonly<Record<string, StudioSlideResolvedAsset>>;
}): Effect.Effect<Uint8Array | undefined> =>
  Effect.gen(function* () {
    if (args.version === null) {
      return undefined;
    }
    const actualBytesSha256 = sha256HexBytes(args.bytes);
    // Only load a companion PDF when the exact previewed bytes still match the
    // committed version's SHA-256 (an externally edited live file must NEVER
    // display a stale companion PDF from the prior committed version).
    if (actualBytesSha256 !== args.version.sha256.toLowerCase()) {
      return undefined;
    }
    const expectedSourceSha256 =
      args.resolvedAssets !== undefined
        ? computeSlidesCompanionSourceSha256(actualBytesSha256, args.resolvedAssets)
        : actualBytesSha256;
    const previewsDir = yield* args.directories
      .ensurePreviewsDir(args.scope)
      .pipe(Effect.orElseSucceed(() => null));
    if (previewsDir === null) {
      return undefined;
    }
    const companion = yield* Effect.tryPromise({
      try: () =>
        readVerifiedCompanionPdfAsync({
          previewsDir,
          studioRoot: args.directories.studioRoot,
          expected: {
            schemaVersion: studioCompanionPdfProvenanceVersion,
            sourceFileId: args.file.fileId,
            sourceVersionId: args.version!.versionId,
            sourceVersionNumber: args.version!.versionNumber,
            sourceSha256: expectedSourceSha256,
          },
        }),
      catch: () => undefined,
    }).pipe(Effect.orElseSucceed(() => null));
    if (
      companion !== null &&
      companion.ok &&
      args.bytes.byteLength + companion.bytes.byteLength <= studioMaxCombinedPreviewBytes
    ) {
      return companion.bytes;
    }
    return undefined;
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

    if (isDocLibraryFile(file)) {
      return yield* buildDocPreviewPayload({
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

    if (isBoardLibraryFile(file)) {
      return buildBoardPreviewPayload({
        file,
        version,
        isLatest,
        safeMimeType,
        bytes: read.bytes,
      });
    }

    if (isSheetsLibraryFile(file)) {
      return buildSheetsPreviewPayload({
        file,
        version,
        isLatest,
        safeMimeType,
        bytes: read.bytes,
      });
    }

    const companionPdfBytes = isPptxLibraryFile(file, safeMimeType)
      ? yield* loadVerifiedCompanionPdfForPreview({
          directories: args.directories,
          scope: args.scope,
          file,
          version,
          bytes: read.bytes,
        })
      : undefined;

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
        ...(isStudioMarkdownFile(file) ? { contentSha256: sha256HexBytes(read.bytes) } : {}),
        ...(companionPdfBytes !== undefined ? { companionPdfBytes } : {}),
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
    const unavailableAssetIds: Array<string> = [];
    const resolvedAssets = yield* resolveStudioSlidesAssets({
      store,
      directories,
      scope,
      envelope,
      deck,
      include: "declared",
      onUnavailable: (assetId) => unavailableAssetIds.push(assetId),
      ...(onStoreError !== undefined ? { onStoreError } : {}),
    });

    const charts = collectEnvelopeAndDeckCharts(envelope, deck);
    const companionPdfBytes = yield* loadVerifiedCompanionPdfForPreview({
      directories,
      scope,
      file,
      version,
      bytes,
      resolvedAssets,
    });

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
        assets: envelope.assets,
        resolvedAssets,
        unavailableAssetIds,
        ...(companionPdfBytes !== undefined ? { companionPdfBytes } : {}),
      },
    };
  });

const buildDocPreviewPayload = (args: {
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
    const { file, version, isLatest, safeMimeType, bytes } = args;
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
      return textFallback("This doc is not valid JSON. Showing raw source text instead.");
    }
    const decoded = decodeStudioDocumentEnvelope(parsedJson);
    if (Option.isNone(decoded) || decoded.value.kind !== "doc") {
      return textFallback("This file is not a valid Studio doc. Showing raw source text instead.");
    }
    const envelope = decoded.value;
    const body = studioDocBodyOf(envelope.body);
    const reading = body === null ? null : readPrivateDocSnapshot(body.snapshot);
    if (body === null || reading === null || envelope.assets.length > studioMaxDocumentAssets) {
      return textFallback("This doc could not be read. Showing raw source text instead.");
    }
    const unavailableAssetIds: Array<string> = [];
    const resolvedAssets = yield* resolveStudioDocAssets({
      store: args.store,
      directories: args.directories,
      scope: args.scope,
      envelope,
      shownAssetIds: new Set(reading.imageIds),
      onUnavailable: (assetId) => unavailableAssetIds.push(assetId),
      ...(args.onStoreError !== undefined ? { onStoreError: args.onStoreError } : {}),
    });
    return {
      ok: true as const,
      data: {
        kind: "doc" as const,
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
        title: envelope.title,
        body,
        assets: envelope.assets,
        resolvedAssets,
        unavailableAssetIds,
      },
    };
  });

const buildBoardPreviewPayload = (args: {
  readonly file: StudioLibraryFile;
  readonly version: StudioLibraryFileVersion | null;
  readonly isLatest: boolean;
  readonly safeMimeType: string;
  readonly bytes: Uint8Array;
}): StudioAnswer<StudioLibraryFilePreviewPayload> => {
  const { file, version, isLatest, safeMimeType, bytes } = args;
  const shared = {
    fileId: file.fileId,
    versionId: version?.versionId ?? file.latestVersionId,
    versionNumber: version?.versionNumber ?? null,
    isLatest,
    displayName: file.displayName,
    relativePath: file.relativePath,
    mimeType: safeMimeType,
    sizeBytes: bytes.byteLength,
    bytes,
  };
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    parsedJson = null;
  }
  const envelope = Option.getOrNull(decodeStudioDocumentEnvelope(parsedJson));
  const checked =
    envelope?.kind === "whiteboard" && envelope.assets.length <= studioMaxDocumentAssets
      ? checkStudioBoardBody(envelope.body, new Set(envelope.assets.map(({ assetId }) => assetId)))
      : null;
  if (envelope === null || checked === null || !checked.ok) {
    const notice = "This whiteboard could not be read. Showing raw source text instead.";
    return { ok: true, data: { kind: "text", ...shared, notice } };
  }
  return {
    ok: true,
    data: {
      kind: "whiteboard",
      ...shared,
      file,
      version,
      title: envelope.title,
      body: checked.body,
      assets: envelope.assets,
    },
  };
};

const buildSheetsPreviewPayload = (args: {
  readonly file: StudioLibraryFile;
  readonly version: StudioLibraryFileVersion | null;
  readonly isLatest: boolean;
  readonly safeMimeType: string;
  readonly bytes: Uint8Array;
}): StudioAnswer<StudioLibraryFilePreviewPayload> => {
  const { file, version, isLatest, safeMimeType, bytes } = args;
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
    return textFallback("This sheets document is not valid JSON. Showing raw source text instead.");
  }

  const decoded = decodeStudioDocumentEnvelope(parsedJson);
  if (Option.isNone(decoded) || decoded.value.kind !== "sheets") {
    return textFallback(
      "This file is not a valid Studio sheets document. Showing raw source text instead.",
    );
  }

  const envelope = decoded.value;
  if (
    envelope.assets.length > studioMaxDocumentAssets ||
    envelope.elements.length > studioMaxDocumentElements ||
    envelope.charts.length > studioMaxDocumentCharts
  ) {
    return textFallback(
      "This sheets document exceeds supported size limits. Showing raw source text instead.",
    );
  }
  const validatedWorkbook = validateStudioSheetsWorkbook(envelope.body?.workbook);
  if (!validatedWorkbook.ok) {
    return textFallback(
      "This sheets workbook failed structure validation. Showing raw source text instead.",
    );
  }

  const workbook = validatedWorkbook.value;
  const chartMap = new Map<string, StudioChartSpec>();
  for (const chart of envelope.charts) {
    chartMap.set(chart.id, chart);
  }
  for (const binding of workbook.charts) {
    const resolved = binding.spec ?? resolveStudioSheetChartSpec(workbook, binding);
    if (resolved !== null) {
      chartMap.set(binding.id, resolved);
    }
  }
  const charts = Array.from(chartMap.values()).slice(0, studioMaxDocumentCharts);

  return {
    ok: true as const,
    data: {
      kind: "sheets" as const,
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
      workbook,
      charts,
    },
  };
};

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
