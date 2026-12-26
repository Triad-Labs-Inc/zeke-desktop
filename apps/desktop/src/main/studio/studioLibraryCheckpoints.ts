import {
  defaultExtensionForDocumentKind,
  type StudioDocumentKind,
  studioDocumentKinds,
  type StudioLibraryFile,
  type StudioLibraryFileVersion,
  studioMaxDocumentBytes,
  type StudioScope,
} from "@zeke/shared";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import path from "node:path";
import { brotliCompress, brotliDecompress, constants as zlibConstants, gunzip } from "node:zlib";
import { readContainedBytesAsync } from "../../studio/fsHelpers.ts";
import { assertContainedPath } from "../../studio/pathContainment.ts";
import type {
  StudioCheckpointEncoding,
  StudioLibraryCheckpoint,
  StudioStoreService,
} from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";

/**
 * Silent compressed checkpoints of a library file's earlier states
 * (`library_file_checkpoints`), replacing the 20 uncompressed copies that
 * `library/<fileId>/versions/` once kept: only Studio documents and small
 * text files are checkpointed, compressed with `node:zlib` brotli (never
 * `git`, so no Command Line Tools prompt), deduplicated against the newest
 * checkpoint's SHA-256, and pruned by count and compressed bytes. Agents
 * read and restore them through `document_history_*`; the window shows no
 * version chrome at all.
 */

export const studioMaxCheckpointsPerFile = 25;
export const studioMaxCheckpointCompressedBytesPerFile = 8 * 1024 * 1024;
/** The newest checkpoints kept whatever their size, so a restore is always reversible. */
export const studioMinCheckpointsKept = 2;
/** The largest text file checkpointed; Studio documents may reach {@link studioMaxDocumentBytes}. */
export const studioMaxCheckpointTextBytes = 2 * 1024 * 1024;
export const studioMaxCheckpointUncompressedBytes = Math.max(
  studioMaxDocumentBytes,
  studioMaxCheckpointTextBytes,
);

const checkpointTextExtensions = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".text",
  ".json",
  ".csv",
  ".tsv",
  ".html",
  ".htm",
  ".xml",
  ".yaml",
  ".yml",
  ".toml",
]);

/** The Studio document kind a library path names (`Deck.slides.json`), if any. */
export const studioDocumentKindOfPath = (relativePath: string): StudioDocumentKind | null => {
  const lower = relativePath.toLowerCase();
  return (
    studioDocumentKinds.find((kind) => lower.endsWith(defaultExtensionForDocumentKind(kind))) ??
    null
  );
};

/** The most bytes a file of this kind may hold and still be checkpointed; `0` for none. */
export const checkpointByteLimitFor = (
  file: Pick<StudioLibraryFile, "relativePath" | "mimeType">,
): number => {
  if (studioDocumentKindOfPath(file.relativePath) !== null) {
    return studioMaxDocumentBytes;
  }
  const ext = path.posix.extname(file.relativePath.toLowerCase());
  const mime = file.mimeType.toLowerCase();
  const textual =
    checkpointTextExtensions.has(ext) || mime.startsWith("text/") || mime === "application/json";
  return textual ? studioMaxCheckpointTextBytes : 0;
};

export const isCheckpointEligible = (
  file: Pick<StudioLibraryFile, "relativePath" | "mimeType">,
  sizeBytes: number,
): boolean => {
  const limit = checkpointByteLimitFor(file);
  return limit > 0 && sizeBytes <= limit;
};

export const compressCheckpointPayload = (
  bytes: Uint8Array,
): Promise<{ readonly encoding: StudioCheckpointEncoding; readonly payload: Buffer }> =>
  new Promise((resolve, reject) => {
    brotliCompress(
      bytes,
      {
        params: {
          // Quality 5 compresses a 2 MiB deck in a few milliseconds; 11 takes seconds.
          [zlibConstants.BROTLI_PARAM_QUALITY]: 5,
          [zlibConstants.BROTLI_PARAM_SIZE_HINT]: bytes.byteLength,
        },
      },
      (error, payload) => {
        if (error !== null) {
          reject(error);
          return;
        }
        resolve({ encoding: "br", payload });
      },
    );
  });

/**
 * Inflates a checkpoint, refusing to produce more than `maxOutputLength`
 * bytes so a damaged or hostile payload can never balloon in memory.
 */
export const decompressCheckpointPayload = (
  encoding: StudioCheckpointEncoding,
  payload: Uint8Array,
  maxOutputLength: number,
): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const options = { maxOutputLength: Math.max(1, maxOutputLength) };
    const done = (error: Error | null, result: Buffer) => {
      if (error !== null) {
        reject(error);
        return;
      }
      resolve(result);
    };
    if (encoding === "br") {
      brotliDecompress(payload, options, done);
    } else {
      gunzip(payload, options, done);
    }
  });

const sha256Of = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

export type CheckpointReadFailure = "not_found" | "damaged";

/**
 * A checkpoint's original bytes: inflated under its recorded size and the
 * global cap, then verified against its recorded length and SHA-256.
 */
export const readCheckpointBytes = (
  store: StudioStoreService,
  scope: StudioScope,
  fileId: string,
  checkpointId: string,
): Effect.Effect<
  | {
      readonly ok: true;
      readonly checkpoint: StudioLibraryCheckpoint;
      readonly bytes: Buffer;
    }
  | { readonly ok: false; readonly reason: CheckpointReadFailure }
> =>
  Effect.gen(function* () {
    const stored = yield* store
      .getLibraryCheckpointPayload(scope, fileId, checkpointId)
      .pipe(Effect.orElseSucceed(() => null));
    if (stored === null) {
      return { ok: false as const, reason: "damaged" as const };
    }
    if (stored === undefined) {
      return { ok: false as const, reason: "not_found" as const };
    }
    const { checkpoint, payload } = stored;
    if (checkpoint.uncompressedBytes > studioMaxCheckpointUncompressedBytes) {
      return { ok: false as const, reason: "damaged" as const };
    }
    const bytes = yield* Effect.tryPromise(() =>
      decompressCheckpointPayload(checkpoint.encoding, payload, checkpoint.uncompressedBytes),
    ).pipe(Effect.orElseSucceed(() => null));
    if (
      bytes === null ||
      bytes.byteLength !== checkpoint.uncompressedBytes ||
      sha256Of(bytes) !== checkpoint.sha256
    ) {
      return { ok: false as const, reason: "damaged" as const };
    }
    return { ok: true as const, checkpoint, bytes };
  });

export const pruneCheckpointsOf = (
  store: StudioStoreService,
  scope: StudioScope,
  fileId: string,
): Effect.Effect<number> =>
  store
    .pruneLibraryCheckpoints(scope, fileId, {
      maxCount: studioMaxCheckpointsPerFile,
      maxCompressedBytes: studioMaxCheckpointCompressedBytesPerFile,
      minKeep: studioMinCheckpointsKept,
    })
    .pipe(Effect.orElseSucceed(() => 0));

/**
 * Records `bytes` as a file's newest checkpoint (no-op when the newest one
 * already holds them) and prunes the file's old ones. Best effort: a
 * checkpoint that cannot be written never fails the save it follows.
 */
export const recordCheckpointFromBytes = (args: {
  readonly store: StudioStoreService;
  readonly scope: StudioScope;
  readonly fileId: string;
  readonly bytes: Uint8Array;
  readonly summary: string | null;
  readonly runId: string | null;
  readonly createdAt?: string;
  readonly onePerRun?: boolean;
}): Effect.Effect<StudioLibraryCheckpoint | null> =>
  Effect.gen(function* () {
    const { store, scope, fileId, bytes } = args;
    const compressed = yield* Effect.tryPromise(() => compressCheckpointPayload(bytes));
    const recorded = yield* store.recordLibraryCheckpoint(scope, {
      fileId,
      sha256: sha256Of(bytes),
      encoding: compressed.encoding,
      uncompressedBytes: bytes.byteLength,
      payload: compressed.payload,
      summary: args.summary === null ? null : args.summary.slice(0, 200),
      sourceRunId: args.runId,
      ...(args.createdAt !== undefined ? { createdAt: args.createdAt } : {}),
      ...(args.onePerRun === true ? { onePerRun: true } : {}),
    });
    if (recorded.inserted) {
      yield* pruneCheckpointsOf(store, scope, fileId);
    }
    return recorded.checkpoint;
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning(`Studio could not record a file checkpoint: ${String(error)}`).pipe(
        Effect.as(null),
      ),
    ),
  );

/**
 * Checkpoints the regular file at `absPath` (read `O_NOFOLLOW` inside
 * Studio's root) when the file is a Studio document or a small text file.
 * Skips a file whose bytes no longer hash to `expectedSha256`.
 */
export const recordCheckpointFromFile = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly file: Pick<StudioLibraryFile, "fileId" | "relativePath" | "mimeType">;
  readonly absPath: string;
  readonly sizeBytes: number;
  readonly expectedSha256?: string;
  readonly summary: string | null;
  readonly runId: string | null;
  readonly createdAt?: string;
  readonly onePerRun?: boolean;
}): Effect.Effect<StudioLibraryCheckpoint | null> =>
  Effect.gen(function* () {
    if (!isCheckpointEligible(args.file, args.sizeBytes)) {
      return null;
    }
    const read = yield* Effect.promise(() =>
      readContainedBytesAsync(
        args.absPath,
        args.directories.studioRoot,
        checkpointByteLimitFor(args.file),
      ),
    );
    if (!read.ok) {
      return null;
    }
    if (args.expectedSha256 !== undefined && sha256Of(read.bytes) !== args.expectedSha256) {
      return null;
    }
    return yield* recordCheckpointFromBytes({
      store: args.store,
      scope: args.scope,
      fileId: args.file.fileId,
      bytes: read.bytes,
      summary: args.summary,
      runId: args.runId,
      ...(args.createdAt !== undefined ? { createdAt: args.createdAt } : {}),
      ...(args.onePerRun === true ? { onePerRun: true } : {}),
    });
  });

/**
 * Turns a file's older uncompressed version snapshots into checkpoints, once:
 * only while the file has none yet, before those snapshots are pruned, so
 * history saved before checkpoints existed is kept (compressed).
 */
export const backfillCheckpointsFromVersions = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly file: Pick<StudioLibraryFile, "fileId" | "relativePath" | "mimeType">;
  readonly versions: ReadonlyArray<StudioLibraryFileVersion>;
}): Effect.Effect<void> =>
  Effect.gen(function* () {
    const { store, directories, scope, file } = args;
    if (checkpointByteLimitFor(file) === 0 || args.versions.length === 0) {
      return;
    }
    const existing = yield* store
      .countLibraryCheckpoints(scope, file.fileId)
      .pipe(Effect.orElseSucceed(() => 1));
    if (existing > 0) {
      return;
    }
    const versionsDir = directories.libraryFilePaths(scope, file.fileId).versionsDir;
    const scopeDir = directories.scopeDir(scope);
    const oldestFirst = args.versions
      .toSorted((a, b) => a.versionNumber - b.versionNumber)
      .slice(-studioMaxCheckpointsPerFile);
    for (const version of oldestFirst) {
      const snapshotAbs = yield* Effect.try(() =>
        assertContainedPath(
          versionsDir,
          path.isAbsolute(version.snapshotPath)
            ? version.snapshotPath
            : path.join(scopeDir, ...version.snapshotPath.split("/")),
          { rejectSymlinks: true },
        ),
      ).pipe(Effect.orElseSucceed(() => null));
      if (snapshotAbs === null) {
        continue;
      }
      yield* recordCheckpointFromFile({
        store,
        directories,
        scope,
        file,
        absPath: snapshotAbs,
        sizeBytes: version.sizeBytes,
        expectedSha256: version.sha256,
        summary: "Earlier version",
        runId: version.runId,
        createdAt: version.createdAt,
      });
    }
  });

/** One checkpoint as an agent sees it: no hashes, paths, or storage names. */
export interface StudioDocumentCheckpointEntry {
  readonly checkpointId: string;
  readonly seq: number;
  readonly summary: string | null;
  readonly createdAt: string;
  readonly uncompressedBytes: number;
  readonly isCurrent: boolean;
}

/**
 * A file's newest checkpoints, newest first, each marked `isCurrent` when it
 * holds what the file's latest committed version holds (only the newest such).
 */
export const listCheckpointEntries = (
  store: StudioStoreService,
  scope: StudioScope,
  fileId: string,
  currentSha256: string | null,
  limit: number,
): Effect.Effect<ReadonlyArray<StudioDocumentCheckpointEntry>, unknown> =>
  Effect.gen(function* () {
    const checkpoints = yield* store.listLibraryCheckpoints(scope, fileId, limit);
    let currentMarked = false;
    return checkpoints.map((checkpoint) => {
      const isCurrent = !currentMarked && checkpoint.sha256 === currentSha256;
      if (isCurrent) {
        currentMarked = true;
      }
      return {
        checkpointId: checkpoint.checkpointId,
        seq: checkpoint.seq,
        summary: checkpoint.summary,
        createdAt: checkpoint.createdAt,
        uncompressedBytes: checkpoint.uncompressedBytes,
        isCurrent,
      };
    });
  });
