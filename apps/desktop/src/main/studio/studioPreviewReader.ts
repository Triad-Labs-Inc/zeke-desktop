import {
  type StudioArtifact,
  type StudioArtifactVersion,
  studioArtifactKindForPath,
  studioSafeServeMimeType,
  type StudioScope,
} from "@zeke/shared";
import { Effect } from "effect";
import { closeSync, createReadStream, lstatSync } from "node:fs";
import { Readable } from "node:stream";
import type { StudioAnswer, StudioArtifactPreviewPayload } from "../../studioIpc.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import type { StudioStoreError } from "./store/studioStoreErrors.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import {
  assertAgentWritableWorkPath,
  assertContainedPath,
  lstatIfExists,
  openFileNoFollow,
  studioMaxFileBytes,
} from "./studioPathContainment.ts";
import { runStoreAnswer } from "./studioProjection.ts";

/**
 * Main-process Studio artifact resolution, `zeke-file://studio/...` streaming,
 * and size-capped preview byte reading (including optional Tier 2 companion PDF
 * lookup for `.pptx` decks).
 */

export const studioMaxPreviewBytes = 32 * 1024 * 1024;
export const studioMaxTextPreviewBytes = 4 * 1024 * 1024;
export const studioMaxImagePreviewBytes = 16 * 1024 * 1024;

export type StudioServedArtifact =
  | {
      readonly status: "ok";
      readonly stream: ReadableStream<Uint8Array>;
      readonly sizeBytes: number;
      readonly contentType: string;
    }
  | { readonly status: "not-found" };

export interface ResolvedArtifactVersion {
  readonly artifact: StudioArtifact;
  readonly version: StudioArtifactVersion;
  readonly snapshotPath: string;
  readonly liveWorkPath: string | null;
  readonly isLatest: boolean;
}

export const resolveContainedArtifactVersion = (
  store: StudioStoreService,
  directories: StudioDirectoriesService,
  scope: StudioScope,
  artifactId: string,
  versionNumber: number,
  options?: {
    readonly includeLiveWorkPath?: boolean;
    readonly recordError?: (err: StudioStoreError) => void;
  },
): Effect.Effect<StudioAnswer<ResolvedArtifactVersion>> =>
  Effect.gen(function* () {
    const artifactResult = yield* runStoreAnswer(
      store.getArtifact(scope, artifactId),
      options?.recordError,
    );
    if (!artifactResult.ok) {
      return artifactResult;
    }
    const artifact = artifactResult.data;
    if (artifact === undefined) {
      return { ok: false as const, error: "not_found" as const, message: "File was not found." };
    }

    const chatResult = yield* runStoreAnswer(
      store.getChat(scope, artifact.chatId),
      options?.recordError,
    );
    if (!chatResult.ok) {
      return chatResult;
    }
    if (chatResult.data === undefined || chatResult.data.deletedAt !== null) {
      return { ok: false as const, error: "not_found" as const, message: "File was not found." };
    }

    const versionResult = yield* runStoreAnswer(
      store.getArtifactVersion(scope, artifactId, versionNumber),
      options?.recordError,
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

    const verified = yield* Effect.try(() => {
      const chatPaths = directories.chatPaths(scope, artifact.chatId);
      const snapshotPath = assertContainedPath(chatPaths.versionsDir, version.snapshotPath, {
        rejectSymlinks: true,
      });
      const snapStat = lstatSync(snapshotPath);
      if (!snapStat.isFile()) {
        return null;
      }
      const isLatest = artifact.latestVersionId === version.versionId;
      let liveWorkPath: string | null = null;
      if (
        options?.includeLiveWorkPath !== false &&
        isLatest &&
        lstatIfExists(chatPaths.workDir)?.isDirectory()
      ) {
        try {
          const candidate = assertAgentWritableWorkPath(chatPaths, artifact.relativePath);
          if (lstatSync(candidate).isFile()) {
            liveWorkPath = candidate;
          }
        } catch {
          liveWorkPath = null;
        }
      }
      return { snapshotPath, liveWorkPath, isLatest };
    }).pipe(Effect.orElseSucceed(() => null));

    if (verified === null) {
      return {
        ok: false as const,
        error: "not_found" as const,
        message: "Saved file snapshot is unavailable on disk.",
      };
    }

    return {
      ok: true as const,
      data: {
        artifact,
        version,
        snapshotPath: verified.snapshotPath,
        liveWorkPath: verified.liveWorkPath,
        isLatest: verified.isLatest,
      },
    };
  });

/**
 * Streams a verified Studio artifact snapshot using `O_NOFOLLOW` without
 * buffering the whole file synchronously on the main-process event loop.
 */
export const serveStudioArtifactBytes = (
  store: StudioStoreService,
  directories: StudioDirectoriesService,
  scope: StudioScope,
  artifactId: string,
  versionNumber: number,
): Effect.Effect<StudioServedArtifact> =>
  Effect.gen(function* () {
    const resolved = yield* resolveContainedArtifactVersion(
      store,
      directories,
      scope,
      artifactId,
      versionNumber,
      { includeLiveWorkPath: false },
    );
    if (!resolved.ok) {
      return { status: "not-found" as const };
    }
    const opened = yield* Effect.try(() => {
      const { fd, stat } = openFileNoFollow(resolved.data.snapshotPath);
      if (stat.size > studioMaxFileBytes) {
        closeSync(fd);
        return null;
      }
      try {
        const nodeStream = createReadStream("", { fd, autoClose: true });
        const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;
        return { stream: webStream, sizeBytes: stat.size };
      } catch (err) {
        try {
          closeSync(fd);
        } catch {
          // Already closed.
        }
        throw err;
      }
    }).pipe(Effect.orElseSucceed(() => null));

    if (opened === null) {
      return { status: "not-found" as const };
    }
    return {
      status: "ok" as const,
      stream: opened.stream,
      sizeBytes: opened.sizeBytes,
      contentType: studioSafeServeMimeType(resolved.data.artifact.mimeType),
    };
  });

type BoundedReadResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly reason: "too_large" | "io_error" };

const readFileBytesNoFollowAsync = async (
  filePath: string,
  maxBytes: number,
): Promise<BoundedReadResult> => {
  let fd: number;
  let statSize: number;
  try {
    const opened = openFileNoFollow(filePath);
    fd = opened.fd;
    statSize = opened.stat.size;
  } catch {
    return { ok: false, reason: "io_error" };
  }
  if (statSize > maxBytes) {
    try {
      closeSync(fd);
    } catch {
      // Already closed.
    }
    return { ok: false, reason: "too_large" };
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
      const buf =
        chunk instanceof Uint8Array ? chunk : Buffer.from(typeof chunk === "string" ? chunk : "");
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
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    ok: true,
    bytes: combined,
  };
};

const previewByteLimitForPath = (relativePath: string): number => {
  const kind = studioArtifactKindForPath(relativePath);
  if (kind === "markdown" || kind === "csv" || kind === "code" || kind === "text") {
    return studioMaxTextPreviewBytes;
  }
  if (kind === "image") {
    return studioMaxImagePreviewBytes;
  }
  return studioMaxPreviewBytes;
};

const companionPdfRelativePath = (relativePath: string): string | null => {
  if (!relativePath.toLowerCase().endsWith(".pptx")) {
    return null;
  }
  return `${relativePath.slice(0, -5)}.pdf`;
};

/**
 * Reads a verified, size-capped Studio artifact snapshot off the main event loop
 * for the read-only File Preview Shell (`PDF`, `XLSX`, `PPTX`, `Markdown/CSV/Text`).
 * For `.pptx` files, also checks for an optional sibling companion `.pdf` in the
 * same chat so Tier 2 high-fidelity PDF rendering works seamlessly.
 */
export const readStudioArtifactPreviewBytes = (
  store: StudioStoreService,
  directories: StudioDirectoriesService,
  scope: StudioScope,
  artifactId: string,
  versionNumber: number,
  recordError?: (err: StudioStoreError) => void,
): Effect.Effect<StudioAnswer<StudioArtifactPreviewPayload>> =>
  Effect.gen(function* () {
    const resolved = yield* resolveContainedArtifactVersion(
      store,
      directories,
      scope,
      artifactId,
      versionNumber,
      { includeLiveWorkPath: false, ...(recordError !== undefined ? { recordError } : {}) },
    );
    if (!resolved.ok) {
      return resolved;
    }

    const { artifact, version, snapshotPath } = resolved.data;
    const maxBytes = previewByteLimitForPath(artifact.relativePath);
    const read = yield* Effect.promise(() => readFileBytesNoFollowAsync(snapshotPath, maxBytes));
    if (!read.ok) {
      if (read.reason === "too_large") {
        return {
          ok: false as const,
          error: "invalid_state" as const,
          message: "This file is too large for inline preview. Use Open externally or Save a copy.",
        };
      }
      return {
        ok: false as const,
        error: "internal_error" as const,
        message: "Could not read saved file bytes for preview.",
      };
    }

    let companionPdf: StudioArtifactPreviewPayload["companionPdf"];
    const expectedPdfPath = companionPdfRelativePath(artifact.relativePath);
    if (expectedPdfPath !== null) {
      const chatArtifacts = yield* store
        .listArtifacts(scope, artifact.chatId)
        .pipe(Effect.orElseSucceed(() => [] as const));
      const matchingPdf = chatArtifacts.find(
        (candidate) => candidate.relativePath.toLowerCase() === expectedPdfPath.toLowerCase(),
      );
      if (matchingPdf !== undefined) {
        const pdfVersions = yield* store
          .listArtifactVersions(scope, matchingPdf.artifactId)
          .pipe(Effect.orElseSucceed(() => [] as const));
        // Only attach a companion PDF that matches this `.pptx` version: either produced
        // by the same run (`runId`), or the latest PDF when previewing the latest `.pptx`.
        const matchedPdf =
          version.runId !== null
            ? pdfVersions.find((candidate) => candidate.runId === version.runId)
            : undefined;
        const chosenPdf = matchedPdf ?? (resolved.data.isLatest ? pdfVersions[0] : undefined);
        if (chosenPdf !== undefined) {
          const pdfSnapshotPath = yield* Effect.try(() => {
            const chatPaths = directories.chatPaths(scope, artifact.chatId);
            const verifiedPath = assertContainedPath(
              chatPaths.versionsDir,
              chosenPdf.snapshotPath,
              {
                rejectSymlinks: true,
              },
            );
            return lstatSync(verifiedPath).isFile() ? verifiedPath : null;
          }).pipe(Effect.orElseSucceed(() => null));
          if (pdfSnapshotPath !== null) {
            const pdfRead = yield* Effect.promise(() =>
              readFileBytesNoFollowAsync(pdfSnapshotPath, studioMaxPreviewBytes),
            );
            if (pdfRead.ok) {
              companionPdf = {
                artifactId: matchingPdf.artifactId,
                versionNumber: chosenPdf.versionNumber,
                bytes: pdfRead.bytes,
              };
            }
          }
        }
      }
    }

    return {
      ok: true as const,
      data: {
        artifactId: artifact.artifactId,
        versionNumber: version.versionNumber,
        relativePath: artifact.relativePath,
        displayName: artifact.displayName,
        mimeType: studioSafeServeMimeType(artifact.mimeType),
        sizeBytes: read.bytes.byteLength,
        bytes: read.bytes,
        ...(companionPdf !== undefined ? { companionPdf } : {}),
      },
    };
  });
