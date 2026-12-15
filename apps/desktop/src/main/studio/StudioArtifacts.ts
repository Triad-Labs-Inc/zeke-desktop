import {
  type StudioArtifact,
  type StudioArtifactVersion,
  studioMimeTypeForPath,
  type StudioScope,
} from "@zeke/shared";
import { Data, Effect } from "effect";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, createReadStream, lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { mkdir, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { StudioStoreService } from "./store/StudioStore.ts";
import type { StudioStoreError } from "./store/studioStoreErrors.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import {
  assertAgentWritableWorkPath,
  assertContainedPath,
  assertSafeIdSegment,
  copyFileCoWAsync,
  lstatIfExists,
  openFileNoFollow,
  type StudioChatPaths,
  studioMaxFileBytes,
  StudioPathContainmentError,
} from "./studioPathContainment.ts";

/**
 * Post-run and external-edit artifact snapshotting, APFS copy-on-write
 * versioning, retention pruning, and non-destructive Restore.
 *
 * Security & durability invariants:
 * - Only regular files strictly inside `work/` are scanned; symlinks are
 *   ignored completely and `sha256FileNoFollow` opens with `O_NOFOLLOW` +
 *   `fstatSync(fd).isFile()`.
 * - Snapshots are copied via `COPYFILE_FICLONE` into a temporary file,
 *   re-hashed to prove zero TOCTOU symlink swap or mid-write skew, marked
 *   read-only (`0o400`), and atomically renamed to
 *   `.zeke-versions/<artifactId>/v<N><ext>`.
 * - Unchanged files (same `sha256` as latest version) never create duplicate
 *   version entries.
 * - Transient per-file errors (e.g. a vanished temp file during atomic editor
 *   saves) skip only that file rather than aborting the entire scan.
 * - Retention keeps at most `studioMaxArtifactVersions` (20) versions per
 *   artifact while ALWAYS preserving `v1` (`pinned = true`) and latest.
 * - Restore copies the target historical snapshot back into `work/` and
 *   records a brand-new latest version `v(max + 1)` without mutating history.
 */

export const studioMaxArtifactVersions = 20;
export const studioMaxScanFiles = 500;
const studioMaxScanDepth = 12;
export const studioMaxScanTotalBytes = 512 * 1024 * 1024;
const studioLargeUnchangedCacheMinBytes = 1024 * 1024;
const studioRacyMtimeSafetyMs = 2_000;
const maxTrackedDeferredChats = 256;

interface VerifiedCleanFileStat {
  readonly versionId: string;
  readonly dev: number;
  readonly ino: number;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

// Tracks files skipped due to the per-scan byte budget so subsequent scans
// resume with deferred files first and every eligible file is eventually saved.
const deferredScanPathsByChat = new Map<string, ReadonlySet<string>>();
// Caches stat tuples of large settled files (>= 1 MB, mtime/ctime >= 2s old
// BEFORE hashing began) already verified against `latestVersion.sha256` so
// untouched huge files cost 0 scan budget without racy-mtime misses.
const verifiedCleanStatByChat = new Map<string, Map<string, VerifiedCleanFileStat>>();

const setBoundedMapEntry = <K, V>(map: Map<K, V>, key: K, value: V, limit: number) => {
  map.delete(key);
  if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
    }
  }
  map.set(key, value);
};

const setDeferredScanPaths = (chatDir: string, paths: ReadonlySet<string>) => {
  if (paths.size === 0) {
    deferredScanPathsByChat.delete(chatDir);
    return;
  }
  setBoundedMapEntry(deferredScanPathsByChat, chatDir, paths, maxTrackedDeferredChats);
};

const recordVerifiedCleanStat = (
  chatDir: string,
  relativePath: string,
  stat: VerifiedCleanFileStat,
) => {
  const existing = verifiedCleanStatByChat.get(chatDir) ?? new Map<string, VerifiedCleanFileStat>();
  setBoundedMapEntry(existing, relativePath, stat, studioMaxScanFiles);
  setBoundedMapEntry(verifiedCleanStatByChat, chatDir, existing, maxTrackedDeferredChats);
};

export class StudioArtifactError extends Data.TaggedError("StudioArtifactError")<{
  readonly code: "not_found" | "containment" | "io_error";
  readonly message: string;
}> {}

const toArtifactError = (error: unknown): StudioArtifactError => {
  if (error instanceof StudioArtifactError) {
    return error;
  }
  return new StudioArtifactError({
    code: error instanceof StudioPathContainmentError ? "containment" : "io_error",
    message: error instanceof Error ? error.message : "Could not restore file version.",
  });
};

export interface SnapshotScanSummary {
  readonly scannedCount: number;
  readonly scannedRelativePaths: ReadonlyArray<string>;
  readonly hasDeferredFiles: boolean;
  readonly createdVersions: ReadonlyArray<{
    readonly artifact: StudioArtifact;
    readonly version: StudioArtifactVersion;
  }>;
  readonly prunedVersionCount: number;
}

const ignoredDirNames = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "__pycache__",
  ".venv",
  ".zeke-versions",
  ".DS_Store",
]);

const isIgnoredFileName = (name: string): boolean =>
  name === ".DS_Store" ||
  name.startsWith("~$") ||
  name.startsWith(".tmp-") ||
  name.endsWith(".tmp") ||
  name.endsWith(".part") ||
  name.endsWith(".crdownload");

const safeExtensionFor = (relativePath: string): string => {
  const ext = path.extname(relativePath).toLowerCase();
  if (/^\.[a-z0-9]{1,16}$/.test(ext)) {
    return ext;
  }
  return "";
};

/**
 * Streams a regular file (opened with `O_NOFOLLOW`) asynchronously on Node's
 * libuv thread pool to compute its SHA-256 digest without blocking Electron's
 * main event loop.
 */
interface HashedFileResult {
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly dev: number;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly hashStartedAtMs: number;
  readonly sizeMatchedStat: boolean;
}

const sha256FileNoFollowAsync = async (
  filePath: string,
  maxBytes: number = studioMaxFileBytes,
): Promise<HashedFileResult> => {
  const hashStartedAtMs = Date.now();
  const { fd, stat } = openFileNoFollow(filePath);
  if (stat.size > maxBytes) {
    closeSync(fd);
    throw new StudioArtifactError({
      code: "io_error",
      message: "File exceeds the Studio snapshot size budget.",
    });
  }
  const hash = createHash("sha256");
  let total = 0;
  let stream: ReturnType<typeof createReadStream>;
  try {
    stream = createReadStream("", { fd, autoClose: true, highWaterMark: 64 * 1024 });
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // Already closed.
    }
    throw error;
  }
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      stream.destroy();
      throw new StudioArtifactError({
        code: "io_error",
        message: "File exceeds the Studio snapshot size budget.",
      });
    }
    hash.update(buf);
  }
  return {
    sha256: hash.digest("hex"),
    sizeBytes: total,
    dev: stat.dev,
    ino: stat.ino,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    hashStartedAtMs,
    sizeMatchedStat: total === stat.size,
  };
};

interface DiscoveredWorkFile {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly displayName: string;
  readonly sizeBytes: number;
  readonly dev: number;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

const isEligibleRegularFile = (filePath: string, maxBytes: number): boolean => {
  try {
    const stat = lstatSync(filePath);
    return !stat.isSymbolicLink() && stat.isFile() && stat.size <= maxBytes;
  } catch {
    return false;
  }
};

const collectWorkFiles = (chatPaths: StudioChatPaths): ReadonlyArray<DiscoveredWorkFile> => {
  let workReal: string;
  try {
    const workStat = lstatIfExists(chatPaths.workDir);
    if (workStat === undefined || workStat.isSymbolicLink() || !workStat.isDirectory()) {
      return [];
    }
    workReal = realpathSync.native(chatPaths.workDir);
  } catch {
    return [];
  }
  const discovered: Array<DiscoveredWorkFile> = [];

  const walk = (dir: string, relPrefix: string, depth: number): void => {
    if (depth > studioMaxScanDepth || discovered.length >= studioMaxScanFiles) {
      return;
    }
    let entries: ReadonlyArray<string>;
    try {
      entries = readdirSync(dir).toSorted();
    } catch {
      return;
    }
    for (const name of entries) {
      if (discovered.length >= studioMaxScanFiles) {
        return;
      }
      if (ignoredDirNames.has(name) || isIgnoredFileName(name)) {
        continue;
      }
      const fullPath = path.join(dir, name);
      let stat: ReturnType<typeof lstatSync>;
      try {
        stat = lstatSync(fullPath);
      } catch {
        continue;
      }
      // Never follow symlinks inside work/.
      if (stat.isSymbolicLink()) {
        continue;
      }
      const rel = relPrefix.length > 0 ? `${relPrefix}/${name}` : name;
      if (stat.isDirectory()) {
        walk(fullPath, rel, depth + 1);
        continue;
      }
      if (!stat.isFile() || stat.size > studioMaxFileBytes) {
        continue;
      }
      try {
        const verified = assertAgentWritableWorkPath(chatPaths, fullPath);
        const relFromWork = path.relative(workReal, verified).split(path.sep).join("/");
        if (relFromWork.length === 0 || relFromWork.length > 1024) {
          continue;
        }
        discovered.push({
          absolutePath: verified,
          relativePath: relFromWork,
          displayName: name.slice(0, 255),
          sizeBytes: stat.size,
          dev: stat.dev,
          ino: stat.ino,
          mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
        });
      } catch {
        // Skip anything that fails containment.
      }
    }
  };

  walk(workReal, "", 0);
  return discovered;
};

/**
 * Computes version IDs to prune when total versions exceed `maxVersions`.
 * `versionsDesc` is sorted newest-first (`version_number DESC`).
 * Always preserves: latest (`versionsDesc[0]`), `v1`, and any `pinned` version.
 */
export const selectPrunableVersionIds = (
  versionsDesc: ReadonlyArray<StudioArtifactVersion>,
  maxVersions: number = studioMaxArtifactVersions,
): ReadonlyArray<string> => {
  if (versionsDesc.length <= maxVersions) {
    return [];
  }
  const protectedIds = new Set<string>();
  const latest = versionsDesc[0];
  if (latest !== undefined) {
    protectedIds.add(latest.versionId);
  }
  for (const v of versionsDesc) {
    if (v.versionNumber === 1 || v.pinned) {
      protectedIds.add(v.versionId);
    }
  }

  const remainingSlots = Math.max(0, maxVersions - protectedIds.size);
  const nonProtectedNewestFirst = versionsDesc.filter((v) => !protectedIds.has(v.versionId));
  const toPrune = nonProtectedNewestFirst.slice(remainingSlots);
  return toPrune.map((v) => v.versionId);
};

const pruneExcessVersions = (
  store: StudioStoreService,
  scope: StudioScope,
  chatPaths: StudioChatPaths,
  artifactId: string,
  maxVersions: number,
): Effect.Effect<number, StudioStoreError> =>
  Effect.gen(function* () {
    const versionsDesc = yield* store.listArtifactVersions(scope, artifactId);
    const prunableIds = selectPrunableVersionIds(versionsDesc, maxVersions);
    if (prunableIds.length === 0) {
      return 0;
    }
    const deletedRows = yield* store.deleteArtifactVersions(scope, artifactId, prunableIds);
    for (const row of deletedRows) {
      try {
        const verified = assertContainedPath(chatPaths.versionsDir, row.snapshotPath, {
          rejectSymlinks: true,
        });
        rmSync(verified, { force: true });
      } catch {
        // Snapshot already missing or failed containment; row is already pruned.
      }
    }
    return deletedRows.length;
  });

/**
 * Stages a verified read-only (`0o400`) APFS CoW snapshot under `.zeke-versions/`
 * and proves that the copied snapshot bytes match `expectedSha256` (closing any
 * symlink TOCTOU or mid-write skew between hashing and copying).
 */
const writeVerifiedVersionSnapshotAsync = async (
  chatPaths: StudioChatPaths,
  artifactId: string,
  versionNumber: number,
  relativePath: string,
  sourceAbsolutePath: string,
  expectedSha256: string,
): Promise<{ readonly snapshotPath: string; readonly sizeBytes: number }> => {
  const safeArtifactId = assertSafeIdSegment(artifactId, "artifact");
  const artifactVersionsDir = assertContainedPath(chatPaths.versionsDir, safeArtifactId, {
    allowNonExistent: true,
    rejectSymlinks: true,
  });
  await mkdir(artifactVersionsDir, { recursive: true, mode: 0o700 });
  const ext = safeExtensionFor(relativePath);
  const stagedPath = assertContainedPath(
    artifactVersionsDir,
    `.stage-${versionNumber}-${randomUUID()}${ext}`,
    { allowNonExistent: true, rejectSymlinks: true },
  );
  const finalPath = assertContainedPath(artifactVersionsDir, `v${versionNumber}${ext}`, {
    allowNonExistent: true,
    rejectSymlinks: true,
  });
  try {
    // Re-check source leaf is not a symlink right before cloning.
    const srcStat = lstatIfExists(sourceAbsolutePath);
    if (srcStat === undefined || srcStat.isSymbolicLink() || !srcStat.isFile()) {
      throw new StudioArtifactError({
        code: "containment",
        message: "Source file vanished or became a symlink before snapshotting.",
      });
    }
    await copyFileCoWAsync(sourceAbsolutePath, stagedPath, 0o400);
    const verified = await sha256FileNoFollowAsync(stagedPath);
    if (verified.sha256 !== expectedSha256) {
      throw new StudioArtifactError({
        code: "io_error",
        message: "Source file changed while snapshotting.",
      });
    }
    await rename(stagedPath, finalPath);
    return { snapshotPath: await realpath(finalPath), sizeBytes: verified.sizeBytes };
  } catch (error) {
    await rm(stagedPath, { force: true }).catch(() => undefined);
    throw error;
  }
};

const emptyScanSummary: SnapshotScanSummary = {
  scannedCount: 0,
  scannedRelativePaths: [],
  hasDeferredFiles: false,
  createdVersions: [],
  prunedVersionCount: 0,
};

export interface SnapshotChatOptions {
  readonly maxVersions?: number;
  readonly maxScanTotalBytes?: number;
  readonly shouldContinue?: () => boolean;
  readonly excludeRelativePaths?: ReadonlySet<string>;
  readonly racyMtimeSafetyMs?: number;
}

const isSettledForCleanCache = (
  referenceNowMs: number,
  mtimeMs: number,
  ctimeMs: number,
  safetyMs: number,
): boolean => referenceNowMs - Math.max(mtimeMs, ctimeMs) >= safetyMs;

export const snapshotChatWorkArtifacts = (
  store: StudioStoreService,
  directories: StudioDirectoriesService,
  scope: StudioScope,
  chatId: string,
  runId: string | null,
  options: SnapshotChatOptions = {},
): Effect.Effect<SnapshotScanSummary, StudioStoreError | StudioArtifactError> =>
  Effect.gen(function* () {
    const {
      maxVersions = studioMaxArtifactVersions,
      maxScanTotalBytes = studioMaxScanTotalBytes,
      shouldContinue,
      excludeRelativePaths,
      racyMtimeSafetyMs = studioRacyMtimeSafetyMs,
    } = options;
    if (shouldContinue?.() === false) {
      return emptyScanSummary;
    }
    const chat = yield* store.getChat(scope, chatId);
    if (chat === undefined || chat.deletedAt !== null || chat.status !== "active") {
      return emptyScanSummary;
    }
    const workExists = yield* Effect.try({
      try: () => {
        const chatPaths = directories.chatPaths(scope, chatId);
        return lstatIfExists(chatPaths.workDir) !== undefined;
      },
      catch: (error) =>
        new StudioArtifactError({
          code: error instanceof StudioPathContainmentError ? "containment" : "io_error",
          message: error instanceof Error ? error.message : "Invalid Studio chat path.",
        }),
    });
    if (!workExists) {
      return emptyScanSummary;
    }
    const ensured = yield* directories.ensureChatDirectories(scope, chatId).pipe(
      Effect.mapError(
        (err) =>
          new StudioArtifactError({
            code: err.code === "containment" ? "containment" : "io_error",
            message: err.message,
          }),
      ),
    );
    const scanStartedAtMs = Date.now();
    const workFiles = collectWorkFiles(ensured);
    if (workFiles.length === 0) {
      deferredScanPathsByChat.delete(ensured.chatDir);
      verifiedCleanStatByChat.delete(ensured.chatDir);
      return emptyScanSummary;
    }
    if (shouldContinue?.() === false) {
      return emptyScanSummary;
    }

    const [existingArtifacts, allChatVersions] = yield* Effect.all([
      store.listArtifacts(scope, chatId),
      store.listArtifactVersionsForChat(scope, chatId),
    ]);
    const byRelPath = new Map(existingArtifacts.map((a) => [a.relativePath, a]));
    const latestVersionByArtifactId = new Map<string, StudioArtifactVersion>();
    for (const version of allChatVersions) {
      if (!latestVersionByArtifactId.has(version.artifactId)) {
        latestVersionByArtifactId.set(version.artifactId, version);
      }
    }
    const verifiedCleanForChat = verifiedCleanStatByChat.get(ensured.chatDir);
    const previousDeferred = deferredScanPathsByChat.get(ensured.chatDir) ?? new Set<string>();
    const priorityOf = (file: DiscoveredWorkFile): number => {
      if (previousDeferred.has(file.relativePath)) {
        return 0;
      }
      const existing = byRelPath.get(file.relativePath);
      if (existing === undefined) {
        return 1;
      }
      const latest = latestVersionByArtifactId.get(existing.artifactId);
      if (latest === undefined || latest.sizeBytes !== file.sizeBytes) {
        return 2;
      }
      return 3;
    };
    const orderedWorkFiles = workFiles.toSorted((a, b) => {
      const pDiff = priorityOf(a) - priorityOf(b);
      if (pDiff !== 0) {
        return pDiff;
      }
      if (b.mtimeMs !== a.mtimeMs) {
        return b.mtimeMs - a.mtimeMs;
      }
      return a.relativePath.localeCompare(b.relativePath);
    });

    const createdVersions: Array<{
      readonly artifact: StudioArtifact;
      readonly version: StudioArtifactVersion;
    }> = [];
    const scannedRelativePaths: Array<string> = [];
    const nextDeferred = new Set<string>();
    let prunedVersionCount = 0;
    const effectiveMaxScanBytes = Math.max(1, maxScanTotalBytes);
    let remainingScanBytes = effectiveMaxScanBytes;
    let scannedCount = 0;

    for (const file of orderedWorkFiles) {
      if (shouldContinue?.() === false) {
        return {
          scannedCount,
          scannedRelativePaths,
          hasDeferredFiles: false,
          createdVersions,
          prunedVersionCount,
        };
      }
      if (excludeRelativePaths?.has(file.relativePath)) {
        continue;
      }

      const existing = byRelPath.get(file.relativePath);
      const latestVersion =
        existing !== undefined ? latestVersionByArtifactId.get(existing.artifactId) : undefined;

      // Skip re-hashing large settled files (>= 1 MB, settled before hashing AND lookup)
      // whose (dev, ino, size, mtime, ctime, versionId) match a previously verified digest.
      if (
        latestVersion !== undefined &&
        file.sizeBytes >= studioLargeUnchangedCacheMinBytes &&
        isSettledForCleanCache(scanStartedAtMs, file.mtimeMs, file.ctimeMs, racyMtimeSafetyMs)
      ) {
        const cached = verifiedCleanForChat?.get(file.relativePath);
        if (
          cached !== undefined &&
          cached.versionId === latestVersion.versionId &&
          cached.dev === file.dev &&
          cached.ino === file.ino &&
          cached.sizeBytes === file.sizeBytes &&
          cached.mtimeMs === file.mtimeMs &&
          cached.ctimeMs === file.ctimeMs
        ) {
          scannedRelativePaths.push(file.relativePath);
          continue;
        }
      }

      if (remainingScanBytes <= 0 || file.sizeBytes > remainingScanBytes) {
        if (file.sizeBytes <= effectiveMaxScanBytes) {
          nextDeferred.add(file.relativePath);
        }
        continue;
      }
      const perFileLimit = Math.min(studioMaxFileBytes, remainingScanBytes);
      const hashed = yield* Effect.tryPromise(() =>
        sha256FileNoFollowAsync(file.absolutePath, perFileLimit),
      ).pipe(Effect.orElseSucceed(() => null));
      if (shouldContinue?.() === false) {
        return {
          scannedCount,
          scannedRelativePaths,
          hasDeferredFiles: false,
          createdVersions,
          prunedVersionCount,
        };
      }
      if (hashed === null) {
        // File vanished, became unreadable, or grew past the remaining budget mid-read.
        if (
          isEligibleRegularFile(
            file.absolutePath,
            Math.min(studioMaxFileBytes, effectiveMaxScanBytes),
          )
        ) {
          nextDeferred.add(file.relativePath);
        }
        continue;
      }
      scannedCount += 1;
      scannedRelativePaths.push(file.relativePath);
      remainingScanBytes -= hashed.sizeBytes;

      const cacheableFromFd =
        hashed.sizeMatchedStat &&
        hashed.sizeBytes >= studioLargeUnchangedCacheMinBytes &&
        isSettledForCleanCache(
          hashed.hashStartedAtMs,
          hashed.mtimeMs,
          hashed.ctimeMs,
          racyMtimeSafetyMs,
        );

      if (latestVersion !== undefined && latestVersion.sha256 === hashed.sha256) {
        if (cacheableFromFd) {
          recordVerifiedCleanStat(ensured.chatDir, file.relativePath, {
            versionId: latestVersion.versionId,
            dev: hashed.dev,
            ino: hashed.ino,
            sizeBytes: hashed.sizeBytes,
            mtimeMs: hashed.mtimeMs,
            ctimeMs: hashed.ctimeMs,
          });
        }
        continue;
      }

      const targetArtifactId = existing?.artifactId ?? randomUUID();
      const nextVersionNumber = (latestVersion?.versionNumber ?? 0) + 1;

      // Write and verify the read-only snapshot off the main thread BEFORE upserting
      // SQLite rows so a snapshot failure never leaves an orphan `artifacts` row.
      const written = yield* Effect.tryPromise(() =>
        writeVerifiedVersionSnapshotAsync(
          ensured,
          targetArtifactId,
          nextVersionNumber,
          file.relativePath,
          file.absolutePath,
          hashed.sha256,
        ),
      ).pipe(Effect.orElseSucceed(() => null));
      if (written === null) {
        continue;
      }
      if (shouldContinue?.() === false) {
        yield* Effect.promise(() =>
          rm(written.snapshotPath, { force: true }).catch(() => undefined),
        );
        return {
          scannedCount,
          scannedRelativePaths,
          hasDeferredFiles: false,
          createdVersions,
          prunedVersionCount,
        };
      }

      const mimeType = studioMimeTypeForPath(file.relativePath);
      const artifact = yield* store.upsertArtifact(scope, {
        artifactId: targetArtifactId,
        chatId,
        relativePath: file.relativePath,
        displayName: file.displayName,
        mimeType,
        sizeBytes: written.sizeBytes,
      });
      byRelPath.set(artifact.relativePath, artifact);

      const version = yield* store.recordArtifactVersion(scope, {
        artifactId: artifact.artifactId,
        versionNumber: nextVersionNumber,
        runId,
        snapshotPath: written.snapshotPath,
        sha256: hashed.sha256,
        sizeBytes: written.sizeBytes,
        pinned: nextVersionNumber === 1,
      });
      latestVersionByArtifactId.set(artifact.artifactId, version);
      if (cacheableFromFd && written.sizeBytes === hashed.sizeBytes) {
        recordVerifiedCleanStat(ensured.chatDir, file.relativePath, {
          versionId: version.versionId,
          dev: hashed.dev,
          ino: hashed.ino,
          sizeBytes: written.sizeBytes,
          mtimeMs: hashed.mtimeMs,
          ctimeMs: hashed.ctimeMs,
        });
      }

      createdVersions.push({ artifact, version });
      prunedVersionCount += yield* pruneExcessVersions(
        store,
        scope,
        ensured,
        artifact.artifactId,
        maxVersions,
      );
    }

    setDeferredScanPaths(ensured.chatDir, nextDeferred);

    return {
      scannedCount,
      scannedRelativePaths,
      hasDeferredFiles: nextDeferred.size > 0,
      createdVersions,
      prunedVersionCount,
    };
  });

export const restoreStudioArtifactVersion = (
  store: StudioStoreService,
  directories: StudioDirectoriesService,
  scope: StudioScope,
  artifactId: string,
  versionNumber: number,
  maxVersions: number = studioMaxArtifactVersions,
): Effect.Effect<
  { readonly artifact: StudioArtifact; readonly version: StudioArtifactVersion },
  StudioStoreError | StudioArtifactError
> =>
  Effect.gen(function* () {
    const artifact = yield* store.getArtifact(scope, artifactId);
    if (artifact === undefined) {
      return yield* Effect.fail(
        new StudioArtifactError({ code: "not_found", message: "Studio file was not found." }),
      );
    }
    const targetVersion = yield* store.getArtifactVersion(scope, artifactId, versionNumber);
    if (targetVersion === undefined) {
      return yield* Effect.fail(
        new StudioArtifactError({
          code: "not_found",
          message: `Version v${versionNumber} was not found.`,
        }),
      );
    }

    const ensured = yield* directories.ensureChatDirectories(scope, artifact.chatId).pipe(
      Effect.mapError(
        (err) =>
          new StudioArtifactError({
            code: err.code === "containment" ? "containment" : "io_error",
            message: err.message,
          }),
      ),
    );

    const existingVersions = yield* store.listArtifactVersions(scope, artifactId);
    const latestExisting = existingVersions[0];
    let nextVersionNumber = (latestExisting?.versionNumber ?? 0) + 1;

    const { verifiedSnapshot, workTarget, liveWorkStat } = yield* Effect.try({
      try: () => {
        const snapshot = assertContainedPath(ensured.versionsDir, targetVersion.snapshotPath, {
          rejectSymlinks: true,
        });
        const target = assertAgentWritableWorkPath(ensured, artifact.relativePath, {
          allowNonExistent: true,
        });
        return {
          verifiedSnapshot: snapshot,
          workTarget: target,
          liveWorkStat: lstatIfExists(target),
        };
      },
      catch: toArtifactError,
    });

    // Preserve any unsaved local edit sitting in `workTarget` (e.g. saved externally
    // within the watcher's 750ms debounce window) BEFORE overwriting it so Restore is
    // strictly non-destructive.
    if (liveWorkStat !== undefined && !liveWorkStat.isSymbolicLink() && liveWorkStat.isFile()) {
      const liveHashed = yield* Effect.tryPromise({
        try: () => sha256FileNoFollowAsync(workTarget),
        catch: toArtifactError,
      });
      if (latestExisting === undefined || liveHashed.sha256 !== latestExisting.sha256) {
        const preRestoreVersionNumber = nextVersionNumber;
        const preRestoreSnapshot = yield* Effect.tryPromise({
          try: () =>
            writeVerifiedVersionSnapshotAsync(
              ensured,
              artifact.artifactId,
              preRestoreVersionNumber,
              artifact.relativePath,
              workTarget,
              liveHashed.sha256,
            ),
          catch: toArtifactError,
        });
        yield* store.recordArtifactVersion(scope, {
          artifactId: artifact.artifactId,
          versionNumber: preRestoreVersionNumber,
          runId: null,
          snapshotPath: preRestoreSnapshot.snapshotPath,
          sha256: liveHashed.sha256,
          sizeBytes: preRestoreSnapshot.sizeBytes,
          pinned: preRestoreVersionNumber === 1,
        });
        nextVersionNumber += 1;
      }
    }

    const restored = yield* Effect.tryPromise({
      try: async () => {
        const snapHashed = await sha256FileNoFollowAsync(verifiedSnapshot);
        const written = await writeVerifiedVersionSnapshotAsync(
          ensured,
          artifact.artifactId,
          nextVersionNumber,
          artifact.relativePath,
          verifiedSnapshot,
          snapHashed.sha256,
        );
        await copyFileCoWAsync(verifiedSnapshot, workTarget, 0o600);
        return {
          newSnapshotPath: written.snapshotPath,
          sha256: snapHashed.sha256,
          sizeBytes: written.sizeBytes,
        };
      },
      catch: toArtifactError,
    });

    const newVersion = yield* store.recordArtifactVersion(scope, {
      artifactId: artifact.artifactId,
      versionNumber: nextVersionNumber,
      runId: null,
      snapshotPath: restored.newSnapshotPath,
      sha256: restored.sha256,
      sizeBytes: restored.sizeBytes,
      pinned: false,
    });

    verifiedCleanStatByChat.get(ensured.chatDir)?.delete(artifact.relativePath);
    yield* pruneExcessVersions(store, scope, ensured, artifact.artifactId, maxVersions);

    const updatedArtifact = (yield* store.getArtifact(scope, artifactId)) ?? artifact;
    return { artifact: updatedArtifact, version: newVersion };
  });
