import type { StudioLibraryFile, StudioLibraryFileVersion, StudioScope } from "@zeke/shared";
import { Effect } from "effect";
import { type FSWatcher, readdirSync, watch } from "node:fs";
import path from "node:path";
import {
  lstatIfExists,
  sha256FileNoFollowAsync,
  studioMaxFileBytes,
} from "../../studio/fsHelpers.ts";
import { assertContainedPath } from "../../studio/pathContainment.ts";
import type { StudioPatch } from "../../studioIpc.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import {
  promoteFileVersionToLibrary,
  safeAssertContainedEffect,
  safeLstatEffect,
  type StudioLibraryFileLock,
  studioMaxLibraryVersions,
  StudioPromotionError,
} from "./studioLibraryPromotion.ts";
import { scopeKeyOf, type StudioProjection } from "./studioProjection.ts";

/**
 * Bounded debounced external-edit watcher and rename-ambiguity detector for
 * scope-owned Studio library files (`library/<fileId>/current/`).
 *
 * Security & durability invariants:
 * - Every watched `current/` directory is verified as a real non-symlink
 *   directory strictly contained under the scope's `library/` root.
 * - Every edit capture runs under the shared per-`(scope, fileId)` `fileLock`
 *   so concurrent external edits, post-run captures, and restores serialize.
 * - Identical saves match `latestVersion.sha256` and create ZERO duplicate
 *   versions.
 * - If the expected `current/<name>` disappears while one or more unexpected
 *   regular candidate files sit in `current/`, ambiguity is reported via a
 *   typed `rename_ambiguous` status/event WITHOUT guessing or mutating
 *   `library_files`.
 * - All watchers and debounce timers are disposed cleanly on unwatch, scope
 *   teardown, and service shutdown so zero file descriptors or timers leak.
 */

export const studioExternalSettleMillis = 750;
export const studioMaxExternalWatchers = 8;

const isIgnoredCurrentEntryName = (name: string): boolean =>
  name === ".DS_Store" ||
  name.startsWith("~$") ||
  name.startsWith(".#") ||
  name.startsWith(".tmp-") ||
  name.startsWith(".stage-") ||
  name.startsWith(".preserve-") ||
  name.endsWith(".tmp") ||
  name.endsWith(".part") ||
  name.endsWith(".crdownload") ||
  name.endsWith("~");

export interface StudioExternalRenameAmbiguity {
  readonly fileId: string;
  readonly expectedName: string;
  readonly candidateNames: ReadonlyArray<string>;
  readonly detectedAt: string;
  readonly message: string;
}

export type CaptureExternalEditResult =
  | {
      readonly status: "captured";
      readonly file: StudioLibraryFile;
      readonly version: StudioLibraryFileVersion;
      readonly prunedVersionCount: number;
    }
  | {
      readonly status: "unchanged";
      readonly file: StudioLibraryFile;
      readonly version: StudioLibraryFileVersion | undefined;
    }
  | {
      readonly status: "rename_ambiguous";
      readonly file: StudioLibraryFile;
      readonly ambiguity: StudioExternalRenameAmbiguity;
    }
  | {
      readonly status: "missing_file";
    }
  | {
      readonly status: "invalid_target";
      readonly message: string;
    };

export interface StudioExternalWatchControllerDeps {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly fileLock: StudioLibraryFileLock;
  readonly projection?: StudioProjection;
  readonly isScopeOpen: (scopeKey: string) => boolean;
  readonly runPromise: <A>(effect: Effect.Effect<A>) => Promise<A>;
  readonly onStoreError?: (scope: StudioScope, error: StudioStoreError) => void;
  readonly onRenameAmbiguous?: (
    scope: StudioScope,
    ambiguity: StudioExternalRenameAmbiguity,
  ) => void;
  readonly onVersionCommitted?: (
    scope: StudioScope,
    file: StudioLibraryFile,
    version: StudioLibraryFileVersion,
  ) => void;
  readonly settleDelayMs?: number;
  readonly maxWatchers?: number;
  readonly maxVersions?: number;
}

interface ActiveWatchEntry {
  readonly scopeKey: string;
  readonly fileId: string;
  readonly watcher: FSWatcher;
  timer: ReturnType<typeof setTimeout> | null;
}

const watchKeyOf = (scopeKey: string, fileId: string): string => `${scopeKey}:${fileId}`;

const sameAmbiguity = (
  a: StudioExternalRenameAmbiguity | undefined,
  b: StudioExternalRenameAmbiguity,
): boolean =>
  a !== undefined &&
  a.fileId === b.fileId &&
  a.expectedName === b.expectedName &&
  a.candidateNames.length === b.candidateNames.length &&
  a.candidateNames.every((name, idx) => name === b.candidateNames[idx]);

const isSafeCurrentStoragePath = (fileId: string, storagePath: string): boolean => {
  const prefix = `library/${fileId}/current/`;
  if (
    !storagePath.startsWith(prefix) ||
    storagePath.length <= prefix.length ||
    storagePath.includes("\0") ||
    storagePath.includes("\\") ||
    storagePath.startsWith("/") ||
    /^[A-Za-z]:/.test(storagePath)
  ) {
    return false;
  }
  const rest = storagePath.slice(prefix.length);
  return rest.length > 0 && !rest.includes("/") && rest !== "." && rest !== "..";
};

const listCandidateRegularFiles = (
  currentDir: string,
  entries: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const candidates: Array<string> = [];
  for (const name of entries) {
    if (isIgnoredCurrentEntryName(name)) {
      continue;
    }
    try {
      const candidatePath = assertContainedPath(currentDir, name, { rejectSymlinks: true });
      const stat = lstatIfExists(candidatePath);
      if (stat !== undefined && !stat.isSymbolicLink() && stat.isFile()) {
        candidates.push(name);
      }
    } catch {
      // Skip symlinks or entries that vanish mid-inspection.
    }
  }
  return candidates;
};

export const makeStudioExternalWatchController = (deps: StudioExternalWatchControllerDeps) => {
  const settleDelayMs = deps.settleDelayMs ?? studioExternalSettleMillis;
  const maxWatchers = Math.max(1, deps.maxWatchers ?? studioMaxExternalWatchers);
  const maxVersions = deps.maxVersions ?? studioMaxLibraryVersions;

  const watchers = new Map<string, ActiveWatchEntry>();
  const ambiguities = new Map<string, StudioExternalRenameAmbiguity>();
  const inflight = new Map<string, Set<Promise<void>>>();

  const emitPatches = (
    scope: StudioScope,
    sourceChatId: string | null,
    patches: ReadonlyArray<StudioPatch>,
  ): Effect.Effect<void> => {
    if (deps.projection === undefined || !deps.isScopeOpen(scopeKeyOf(scope))) {
      return Effect.void;
    }
    const proj = deps.projection;
    return Effect.gen(function* () {
      yield* proj.emitScopePatches(scope, patches);
      if (sourceChatId !== null) {
        yield* proj.emitChatPatchesOrInvalidate(scope, sourceChatId, patches);
      }
    });
  };

  const closeByKey = (key: string): void => {
    const entry = watchers.get(key);
    if (entry === undefined) {
      return;
    }
    watchers.delete(key);
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    try {
      entry.watcher.close();
    } catch {
      // Ignore watcher close errors during disposal.
    }
  };

  const captureExternalEditNow = (
    scope: StudioScope,
    fileId: string,
  ): Effect.Effect<CaptureExternalEditResult> => {
    const sKey = scopeKeyOf(scope);
    const key = watchKeyOf(sKey, fileId);

    const work = Effect.gen(function* () {
      if (!deps.isScopeOpen(sKey)) {
        return { status: "missing_file" as const };
      }
      const file = yield* deps.store.getLibraryFile(scope, fileId);
      if (file === undefined || file.deletedAt !== null) {
        ambiguities.delete(key);
        return { status: "missing_file" as const };
      }

      if (!isSafeCurrentStoragePath(fileId, file.storagePath)) {
        return {
          status: "invalid_target" as const,
          message: "Studio library file path failed safety verification.",
        };
      }

      const expectedName = path.basename(file.storagePath);
      const libPaths = yield* Effect.try({
        try: () => deps.directories.libraryFilePaths(scope, fileId),
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => null));
      if (libPaths === null) {
        return {
          status: "invalid_target" as const,
          message: "Studio library file path failed safety verification.",
        };
      }
      const libraryRootDir = deps.directories.libraryRootDir(scope);

      const currentDirStat = yield* safeLstatEffect(
        libPaths.currentDir,
        "Could not inspect Studio library folder.",
      ).pipe(Effect.orElseSucceed(() => undefined));
      if (currentDirStat === undefined) {
        return { status: "missing_file" as const };
      }
      if (currentDirStat.isSymbolicLink() || !currentDirStat.isDirectory()) {
        return {
          status: "invalid_target" as const,
          message: "Studio library folder is not a regular directory.",
        };
      }

      const verifiedCurrentDir = yield* safeAssertContainedEffect(
        libraryRootDir,
        libPaths.currentDir,
        { rejectSymlinks: true },
      ).pipe(Effect.orElseSucceed(() => null));
      if (verifiedCurrentDir === null) {
        return {
          status: "invalid_target" as const,
          message: "Studio library folder failed containment verification.",
        };
      }

      const expectedAbs = yield* safeAssertContainedEffect(verifiedCurrentDir, expectedName, {
        allowNonExistent: true,
        rejectSymlinks: true,
      }).pipe(Effect.orElseSucceed(() => null));
      if (expectedAbs === null) {
        return {
          status: "invalid_target" as const,
          message: "Studio library file path failed containment verification.",
        };
      }

      const expectedStat = yield* safeLstatEffect(expectedAbs).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (expectedStat !== undefined) {
        if (expectedStat.isSymbolicLink() || !expectedStat.isFile()) {
          return {
            status: "invalid_target" as const,
            message: "Studio library file is not a regular file.",
          };
        }

        const hashed = yield* Effect.tryPromise({
          try: () =>
            sha256FileNoFollowAsync(expectedAbs, studioMaxFileBytes, {
              containmentRoot: deps.directories.studioRoot,
            }),
          catch: () => undefined,
        }).pipe(Effect.orElseSucceed(() => null));
        if (hashed === null || !deps.isScopeOpen(sKey)) {
          return { status: "missing_file" as const };
        }

        const versions = yield* deps.store.listLibraryFileVersions(scope, fileId);
        const latestVersion = versions[0];
        if (latestVersion !== undefined && latestVersion.sha256 === hashed.sha256) {
          const clearedAmbiguity = ambiguities.delete(key);
          if (clearedAmbiguity && deps.isScopeOpen(sKey)) {
            yield* emitPatches(scope, file.sourceChatId, [{ kind: "library_file_upserted", file }]);
          }
          return { status: "unchanged" as const, file, version: latestVersion };
        }

        if (!deps.isScopeOpen(sKey)) {
          return { status: "missing_file" as const };
        }

        // Do not overwrite `current/` when capturing an external edit already living there:
        // avoids clobbering a concurrent external save and preserves open editor inodes.
        const promoted = yield* promoteFileVersionToLibrary({
          store: deps.store,
          directories: deps.directories,
          scope,
          fileId,
          sourceAbsPath: expectedAbs,
          sourceContainmentRoot: deps.directories.studioRoot,
          sourceExpectedIdentity: { dev: hashed.dev, ino: hashed.ino },
          expectedSha256: hashed.sha256,
          expectedSizeBytes: hashed.sizeBytes,
          displayName: file.displayName,
          relativePath: file.relativePath,
          origin: file.origin,
          mimeType: file.mimeType,
          sourceChatId: file.sourceChatId,
          runId: null,
          skipIfLatestMatches: true,
          publishCurrent: false,
          pruneMaxVersions: maxVersions,
          checkpointSummary: "Edited in another app",
        });

        const clearedAmbiguity = ambiguities.delete(key);
        if (promoted.skipped) {
          if (clearedAmbiguity && deps.isScopeOpen(sKey)) {
            yield* emitPatches(scope, promoted.file.sourceChatId, [
              { kind: "library_file_upserted", file: promoted.file },
            ]);
          }
          return { status: "unchanged" as const, file: promoted.file, version: promoted.version };
        }

        if (deps.isScopeOpen(sKey)) {
          deps.onVersionCommitted?.(scope, promoted.file, promoted.version);
          yield* emitPatches(scope, promoted.file.sourceChatId, [
            { kind: "library_file_upserted", file: promoted.file },
          ]);
        }
        return {
          status: "captured" as const,
          file: promoted.file,
          version: promoted.version,
          prunedVersionCount: promoted.prunedVersionCount,
        };
      }

      // Expected filename is missing from `current/`: inspect for unexpected candidate files
      // without guessing or mutating `library_files`.
      const entries = yield* Effect.try({
        try: () => readdirSync(verifiedCurrentDir).toSorted(),
        catch: () => [] as ReadonlyArray<string>,
      }).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      const candidateNames = listCandidateRegularFiles(verifiedCurrentDir, entries);
      if (candidateNames.length === 0) {
        return { status: "missing_file" as const };
      }

      const ambiguity: StudioExternalRenameAmbiguity = {
        fileId: file.fileId,
        expectedName,
        candidateNames,
        detectedAt: new Date().toISOString(),
        message:
          candidateNames.length === 1
            ? `Found "${candidateNames[0]}" instead of "${expectedName}". Your previous saved version is safe.`
            : `Found multiple files in place of "${expectedName}". Your previous saved version is safe.`,
      };
      const prev = ambiguities.get(key);
      ambiguities.set(key, ambiguity);
      if (!sameAmbiguity(prev, ambiguity)) {
        deps.onRenameAmbiguous?.(scope, ambiguity);
        yield* emitPatches(scope, file.sourceChatId, [
          {
            kind: "library_file_rename_ambiguous",
            fileId: ambiguity.fileId,
            expectedName: ambiguity.expectedName,
            candidateNames: ambiguity.candidateNames,
            message: ambiguity.message,
          },
        ]);
      }
      return { status: "rename_ambiguous" as const, file, ambiguity };
    }).pipe(
      Effect.catch((error) => {
        if (!(error instanceof StudioPromotionError)) {
          deps.onStoreError?.(scope, error);
        }
        return Effect.succeed<CaptureExternalEditResult>({
          status: "invalid_target",
          message: "Could not capture external file edit.",
        });
      }),
    );

    return deps.fileLock(scope, fileId, work);
  };

  const triggerDebouncedCapture = (scope: StudioScope, fileId: string): void => {
    const sKey = scopeKeyOf(scope);
    const key = watchKeyOf(sKey, fileId);
    if (!deps.isScopeOpen(sKey) || !watchers.has(key)) {
      return;
    }
    let set = inflight.get(key);
    if (set === undefined) {
      set = new Set();
      inflight.set(key, set);
    }
    const donePromise = deps
      .runPromise(captureExternalEditNow(scope, fileId))
      .then(() => undefined)
      .catch(() => undefined);
    set.add(donePromise);
    void donePromise.finally(() => {
      set?.delete(donePromise);
      if (set !== undefined && set.size === 0 && inflight.get(key) === set) {
        inflight.delete(key);
      }
    });
  };

  const watchLibraryFile = (scope: StudioScope, fileId: string): boolean => {
    const sKey = scopeKeyOf(scope);
    if (!deps.isScopeOpen(sKey)) {
      return false;
    }
    const key = watchKeyOf(sKey, fileId);
    const existing = watchers.get(key);
    if (existing !== undefined) {
      watchers.delete(key);
      watchers.set(key, existing);
      return true;
    }

    let verifiedCurrentDir: string;
    try {
      const libPaths = deps.directories.libraryFilePaths(scope, fileId);
      const libraryRootDir = deps.directories.libraryRootDir(scope);
      const stat = lstatIfExists(libPaths.currentDir);
      if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
        return false;
      }
      verifiedCurrentDir = assertContainedPath(libraryRootDir, libPaths.currentDir, {
        rejectSymlinks: true,
      });
    } catch {
      return false;
    }

    if (watchers.size >= maxWatchers) {
      const oldestKey = watchers.keys().next().value;
      if (oldestKey !== undefined) {
        closeByKey(oldestKey);
      }
    }

    try {
      const watcher = watch(verifiedCurrentDir, { persistent: false }, () => {
        const entry = watchers.get(key);
        if (entry === undefined) {
          return;
        }
        if (entry.timer !== null) {
          clearTimeout(entry.timer);
        }
        entry.timer = setTimeout(() => {
          entry.timer = null;
          triggerDebouncedCapture(scope, fileId);
        }, settleDelayMs);
      });
      watcher.on("error", () => {
        closeByKey(key);
      });
      watchers.set(key, { scopeKey: sKey, fileId, watcher, timer: null });
      return true;
    } catch {
      return false;
    }
  };

  const unwatchLibraryFile = (scope: StudioScope, fileId: string): void => {
    closeByKey(watchKeyOf(scopeKeyOf(scope), fileId));
  };

  const clearAmbiguity = (scope: StudioScope, fileId: string): void => {
    ambiguities.delete(watchKeyOf(scopeKeyOf(scope), fileId));
  };

  const getRenameAmbiguity = (
    scope: StudioScope,
    fileId: string,
  ): StudioExternalRenameAmbiguity | undefined =>
    ambiguities.get(watchKeyOf(scopeKeyOf(scope), fileId));

  const listRenameAmbiguities = (
    scope: StudioScope,
  ): ReadonlyArray<StudioExternalRenameAmbiguity> => {
    const prefix = `${scopeKeyOf(scope)}:`;
    const result: Array<StudioExternalRenameAmbiguity> = [];
    for (const [key, item] of ambiguities.entries()) {
      if (key.startsWith(prefix)) {
        result.push(item);
      }
    }
    return result;
  };

  const closeScope = (scopeKey: string): void => {
    const prefix = `${scopeKey}:`;
    for (const [key, entry] of Array.from(watchers.entries())) {
      if (entry.scopeKey === scopeKey) {
        closeByKey(key);
      }
    }
    for (const key of Array.from(ambiguities.keys())) {
      if (key.startsWith(prefix)) {
        ambiguities.delete(key);
      }
    }
  };

  const closeAll = (): void => {
    for (const key of Array.from(watchers.keys())) {
      closeByKey(key);
    }
    ambiguities.clear();
  };

  const closeScopeAndAwait = (scopeKey: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      closeScope(scopeKey);
      const prefix = `${scopeKey}:`;
      while (true) {
        const pending: Array<Promise<void>> = [];
        for (const [key, set] of inflight.entries()) {
          if (key.startsWith(prefix)) {
            for (const p of set) {
              pending.push(p);
            }
          }
        }
        if (pending.length === 0) {
          break;
        }
        yield* Effect.promise(() => Promise.all(pending));
      }
      for (const key of Array.from(ambiguities.keys())) {
        if (key.startsWith(prefix)) {
          ambiguities.delete(key);
        }
      }
    });

  const closeAllAndAwait = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      closeAll();
      while (true) {
        const pending: Array<Promise<void>> = [];
        for (const set of inflight.values()) {
          for (const p of set) {
            pending.push(p);
          }
        }
        if (pending.length === 0) {
          break;
        }
        yield* Effect.promise(() => Promise.all(pending));
      }
      ambiguities.clear();
    });

  const awaitInflightForFile = (scope: StudioScope, fileId: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const key = watchKeyOf(scopeKeyOf(scope), fileId);
      while (true) {
        const pending = inflight.get(key);
        if (pending === undefined || pending.size === 0) {
          break;
        }
        yield* Effect.promise(() => Promise.all(Array.from(pending)));
      }
    });

  return {
    watchLibraryFile,
    unwatchLibraryFile,
    captureExternalEditNow,
    clearAmbiguity,
    getRenameAmbiguity,
    listRenameAmbiguities,
    closeScope,
    closeAll,
    closeScopeAndAwait,
    closeAllAndAwait,
    awaitInflightForFile,
    activeWatcherCount: (): number => watchers.size,
  };
};

export type StudioExternalWatchController = ReturnType<typeof makeStudioExternalWatchController>;
