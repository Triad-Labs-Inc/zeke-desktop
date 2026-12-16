import { studioMimeTypeForPath, type StudioScope } from "@zeke/shared";
import { Data, Effect } from "effect";
import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  cleanupStaleTempFiles,
  copyFileSafeAsync,
  isSafeIdSegment,
  lstatIfExists,
  sha256FileNoFollowAsync,
  studioMaxFileBytes,
} from "../../studio/fsHelpers.ts";
import { assertContainedPath } from "../../studio/pathContainment.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import { sanitizeAttachmentName, type StudioDirectoriesService } from "./StudioDirectories.ts";
import { captureChatWorkFiles } from "./studioFileCapture.ts";
import type { StudioStagedAttachmentTracker } from "./studioFileImport.ts";
import {
  cleanupUncommittedDir,
  promoteFileVersionToLibrary,
  safeAssertContainedEffect,
  safeLstatEffect,
  safeVersionExtensionFor,
  type StudioLibraryFileLock,
} from "./studioLibraryPromotion.ts";

/**
 * Verified legacy chat-owned directory migration and crash/restart recovery for
 * Agentic Studio's scope-owned library architecture.
 *
 * Security & durability invariants:
 * - Detects legacy chat-owned folders in BOTH `<scopeDir>/<chatId>/` (v1
 *   layout: `inputs/`, `work/`, `artifacts/`, `.zeke-versions/`) and
 *   `<scopeDir>/chats/<chatId>/{inputs,artifacts,.zeke-versions}/`.
 * - Every migrated file is copied via `O_NOFOLLOW` with SHA-256 read-back
 *   verification AND atomic SQLite (`library_files` + `library_file_versions`
 *   + FTS5) confirmation BEFORE any legacy folder is cleaned up.
 * - Fails closed: if ANY file is truncated, oversized, unreadable, fails hash
 *   verification, or if unrecognized entries remain in a legacy directory,
 *   cleanup is aborted so zero user data is ever lost and retry is safe.
 */

class StudioMigrationError extends Data.TaggedError("StudioMigrationError")<{
  readonly message: string;
}> {}

const toMigrationError = (error: unknown, fallback: string): StudioMigrationError =>
  error instanceof StudioMigrationError ? error : new StudioMigrationError({ message: fallback });

const reservedScopeDirNames = new Set(["chats", "imports", "library"]);
const recognizedLegacyChatEntries = new Set([
  "inputs",
  "artifacts",
  "work",
  ".zeke-versions",
  ".DS_Store",
]);
const maxLegacyWalkDepth = 12;
const maxLegacyFilesPerDir = 500;

interface DiscoveredLegacyFile {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly displayName: string;
  readonly sizeBytes: number;
}

interface WalkRegularFilesResult {
  readonly files: ReadonlyArray<DiscoveredLegacyFile>;
  readonly incomplete: boolean;
}

interface VerifiedMigrationRecord {
  readonly fileId: string;
  readonly expectedPaths: ReadonlyArray<string>;
  readonly expectedSha256: string;
  readonly expectedSizeBytes: number;
}

export interface LegacyMigrationReport {
  readonly migratedFileIds: ReadonlyArray<string>;
  readonly cleanedLegacyDirs: ReadonlyArray<string>;
  readonly skippedOrFailedDirs: ReadonlyArray<string>;
}

export interface ScopeRecoveryReport {
  readonly removedTempFiles: number;
  readonly migration: LegacyMigrationReport;
  readonly recoveredOutputFileIds: ReadonlyArray<string>;
}

const isIgnorableLegacyTempName = (name: string): boolean =>
  name === ".DS_Store" || name.startsWith(".tmp-") || name.startsWith(".stage-");

const walkRegularFiles = (rootDir: string): WalkRegularFilesResult => {
  let rootReal: string;
  try {
    const stat = lstatIfExists(rootDir);
    if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
      return { files: [], incomplete: stat !== undefined };
    }
    rootReal = realpathSync.native(rootDir);
  } catch {
    return { files: [], incomplete: true };
  }

  const files: Array<DiscoveredLegacyFile> = [];
  let incomplete = false;

  const walk = (dir: string, depth: number): void => {
    if (depth > maxLegacyWalkDepth) {
      incomplete = true;
      return;
    }
    let names: ReadonlyArray<string>;
    try {
      names = readdirSync(dir).toSorted();
    } catch {
      incomplete = true;
      return;
    }
    for (const name of names) {
      if (isIgnorableLegacyTempName(name)) {
        continue;
      }
      const fullPath = path.join(dir, name);
      let entryStat: ReturnType<typeof lstatSync>;
      try {
        entryStat = lstatSync(fullPath);
      } catch {
        incomplete = true;
        continue;
      }
      if (entryStat.isSymbolicLink()) {
        continue;
      }
      if (entryStat.isDirectory()) {
        walk(fullPath, depth + 1);
        continue;
      }
      if (!entryStat.isFile()) {
        incomplete = true;
        continue;
      }
      if (entryStat.size > studioMaxFileBytes) {
        incomplete = true;
        continue;
      }
      if (files.length >= maxLegacyFilesPerDir) {
        incomplete = true;
        continue;
      }
      try {
        const verified = assertContainedPath(rootReal, fullPath, { rejectSymlinks: true });
        const rel = path.relative(rootReal, verified).split(path.sep).join("/");
        if (rel.length === 0 || rel.length > 1024) {
          incomplete = true;
          continue;
        }
        files.push({
          absolutePath: verified,
          relativePath: rel,
          displayName: sanitizeAttachmentName(name),
          sizeBytes: entryStat.size,
        });
      } catch {
        incomplete = true;
      }
    }
  };
  walk(rootReal, 0);
  return { files, incomplete };
};

/**
 * Verifies every migrated file's destination bytes (size + SHA-256) and durable
 * SQLite registration before allowing cleanup of a legacy folder.
 */
const verifyMigratedRecords = (
  store: StudioStoreService,
  scope: StudioScope,
  records: ReadonlyArray<VerifiedMigrationRecord>,
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    for (const rec of records) {
      const dbFile = yield* store
        .getLibraryFile(scope, rec.fileId)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (dbFile === undefined || dbFile.deletedAt !== null || dbFile.latestVersionId === null) {
        return false;
      }
      const versions = yield* store
        .listLibraryFileVersions(scope, rec.fileId)
        .pipe(Effect.orElseSucceed(() => []));
      if (!versions.some((v) => v.sha256 === rec.expectedSha256)) {
        return false;
      }
      for (const destPath of rec.expectedPaths) {
        const check = yield* Effect.tryPromise({
          try: () => sha256FileNoFollowAsync(destPath, studioMaxFileBytes),
          catch: () => new StudioMigrationError({ message: "verify_failed" }),
        }).pipe(Effect.orElseSucceed(() => null));
        if (
          check === null ||
          check.sha256 !== rec.expectedSha256 ||
          check.sizeBytes !== rec.expectedSizeBytes
        ) {
          return false;
        }
      }
    }
    return true;
  });

const migrateSingleLegacyFile = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly sourceChatId: string | null;
  readonly sourceChatTitle: string | null;
  readonly origin: "attachment" | "generated";
  readonly sourceFile: DiscoveredLegacyFile;
  readonly existingFileId?: string;
  readonly fileLock?: StudioLibraryFileLock;
  readonly onBeforeMigrateFile?: (
    sourcePath: string,
  ) => Effect.Effect<void, { readonly message: string }>;
}): Effect.Effect<VerifiedMigrationRecord, StudioMigrationError> =>
  Effect.gen(function* () {
    const { store, directories, scope, sourceFile, origin } = args;
    if (args.onBeforeMigrateFile !== undefined) {
      yield* args
        .onBeforeMigrateFile(sourceFile.absolutePath)
        .pipe(Effect.mapError((err) => toMigrationError(err, "Migration interrupted.")));
    }

    const hashed = yield* Effect.tryPromise({
      try: () => sha256FileNoFollowAsync(sourceFile.absolutePath, studioMaxFileBytes),
      catch: (error) => toMigrationError(error, "Could not hash legacy Studio file."),
    });

    const existingFiles = yield* store
      .listLibraryFiles(scope, {
        ...(args.sourceChatId !== null
          ? { sourceChatId: args.sourceChatId }
          : { sourceChatId: null }),
        origin,
      })
      .pipe(Effect.orElseSucceed(() => []));

    let reusedFileId = args.existingFileId;
    if (reusedFileId === undefined) {
      for (const candidate of existingFiles) {
        if (candidate.deletedAt !== null) {
          continue;
        }
        const nameMatches =
          origin === "attachment"
            ? candidate.displayName === sanitizeAttachmentName(sourceFile.displayName)
            : candidate.relativePath === sourceFile.relativePath;
        if (!nameMatches) {
          continue;
        }
        const candidateVersions = yield* store
          .listLibraryFileVersions(scope, candidate.fileId)
          .pipe(Effect.orElseSucceed(() => []));
        if (candidateVersions.some((v) => v.sha256 === hashed.sha256)) {
          reusedFileId = candidate.fileId;
          break;
        }
      }
    }

    const fileId = reusedFileId ?? randomUUID();
    const safeName = sanitizeAttachmentName(sourceFile.displayName);
    const expectedPaths: Array<string> = [];

    yield* directories
      .ensureScopeRoots(scope)
      .pipe(Effect.mapError((err) => toMigrationError(err, "Could not prepare Studio folders.")));

    let originalPathOverride: string | undefined;
    if (origin === "attachment") {
      const importsRoot = directories.importsRootDir(scope);
      const importAbs = yield* safeAssertContainedEffect(importsRoot, path.join(fileId, safeName), {
        allowNonExistent: true,
        rejectSymlinks: true,
      }).pipe(Effect.mapError((err) => toMigrationError(err, "Invalid legacy import file path.")));

      const existingImportStat = yield* safeLstatEffect(importAbs).pipe(
        Effect.mapError((err) => toMigrationError(err, "Could not inspect import target.")),
      );
      const alreadyMatches =
        existingImportStat !== undefined &&
        !existingImportStat.isSymbolicLink() &&
        existingImportStat.isFile() &&
        (yield* Effect.tryPromise({
          try: () => sha256FileNoFollowAsync(importAbs, studioMaxFileBytes),
          catch: () => undefined,
        }).pipe(
          Effect.map((h) => h.sha256 === hashed.sha256),
          Effect.orElseSucceed(() => false),
        ));

      if (!alreadyMatches) {
        yield* Effect.tryPromise({
          try: () =>
            copyFileSafeAsync(sourceFile.absolutePath, importAbs, {
              mode: 0o400,
              maxBytes: studioMaxFileBytes,
              expectedSha256: hashed.sha256,
              verifyReadBack: true,
            }),
          catch: (error) => toMigrationError(error, "Could not migrate legacy attachment."),
        });
      }
      expectedPaths.push(importAbs);
      originalPathOverride = `imports/${fileId}/${safeName}`;
    }

    const relativePath =
      origin === "attachment" ? `imports/${fileId}/${safeName}` : sourceFile.relativePath;

    const promoted = yield* promoteFileVersionToLibrary({
      store,
      directories,
      scope,
      fileId,
      sourceAbsPath: sourceFile.absolutePath,
      expectedSha256: hashed.sha256,
      expectedSizeBytes: hashed.sizeBytes,
      displayName: safeName,
      relativePath,
      origin,
      mimeType: studioMimeTypeForPath(safeName),
      sourceChatId: args.sourceChatId,
      ...(args.sourceChatTitle !== null ? { sourceChatTitle: args.sourceChatTitle } : {}),
      ...(originalPathOverride !== undefined ? { originalPathOverride } : {}),
      writeLibraryOriginal: origin === "generated",
      reuseMatchingShaVersion: true,
      ...(args.fileLock !== undefined ? { fileLock: args.fileLock } : {}),
    }).pipe(
      Effect.mapError((error) =>
        toMigrationError(error, "Could not migrate legacy file into Studio library."),
      ),
    );

    expectedPaths.push(promoted.currentAbs, promoted.snapshotAbs);
    if (promoted.originalAbs !== null) {
      expectedPaths.push(promoted.originalAbs);
    }

    return {
      fileId,
      expectedPaths,
      expectedSha256: hashed.sha256,
      expectedSizeBytes: hashed.sizeBytes,
    };
  });

const resolveLegacySnapshotCandidate = (
  legacyVersionsDir: string,
  parentDir: string,
  scopeDir: string,
  snapshotPath: string,
): string | null => {
  const candidates = path.isAbsolute(snapshotPath)
    ? [snapshotPath]
    : [
        path.join(legacyVersionsDir, ...snapshotPath.split("/")),
        path.join(parentDir, ...snapshotPath.split("/")),
        path.join(scopeDir, ...snapshotPath.split("/")),
      ];
  for (const candidate of candidates) {
    try {
      const verified = assertContainedPath(legacyVersionsDir, candidate, { rejectSymlinks: true });
      const stat = lstatIfExists(verified);
      if (stat !== undefined && !stat.isSymbolicLink() && stat.isFile()) {
        return verified;
      }
    } catch {
      // Try next relative root.
    }
  }
  return null;
};

const migrateLegacyVersionsForChat = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly chatId: string;
  readonly parentDir: string;
  readonly legacyVersionsDir: string;
}): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const dirStat = yield* safeLstatEffect(args.legacyVersionsDir).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (dirStat === null) {
      return false;
    }
    if (dirStat === undefined) {
      return true;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return false;
    }

    const walk = walkRegularFiles(args.legacyVersionsDir);
    if (walk.incomplete) {
      return false;
    }

    const remainingLegacyPaths = new Set(walk.files.map((f) => f.absolutePath));
    const scopeDir = args.directories.scopeDir(args.scope);
    const allFiles = yield* args.store
      .listLibraryFiles(args.scope, { includeDeleted: true, limit: 1_000 })
      .pipe(Effect.orElseSucceed(() => null));
    if (allFiles === null) {
      return false;
    }

    for (const file of allFiles) {
      const versions = yield* args.store
        .listLibraryFileVersions(args.scope, file.fileId)
        .pipe(Effect.orElseSucceed(() => null));
      if (versions === null) {
        return false;
      }
      for (const version of versions) {
        if (version.snapshotPath.startsWith("library/")) {
          continue;
        }
        const legacySnapPath = resolveLegacySnapshotCandidate(
          args.legacyVersionsDir,
          args.parentDir,
          scopeDir,
          version.snapshotPath,
        );
        if (legacySnapPath === null) {
          // If this version belongs to this chat, fail closed rather than deleting unmigrated snapshots.
          if (file.sourceChatId === args.chatId) {
            return false;
          }
          continue;
        }

        const libDirs = yield* args.directories
          .ensureLibraryFileDirectories(args.scope, file.fileId)
          .pipe(Effect.orElseSucceed(() => null));
        if (libDirs === null) {
          return false;
        }
        const ext = safeVersionExtensionFor(version.snapshotPath);
        const targetName = `v${version.versionNumber}${ext}`;
        const targetAbsResult = yield* safeAssertContainedEffect(libDirs.versionsDir, targetName, {
          allowNonExistent: true,
          rejectSymlinks: true,
        }).pipe(
          Effect.map((abs) => ({ ok: true as const, abs })),
          Effect.catch(() => Effect.succeed({ ok: false as const })),
        );
        if (!targetAbsResult.ok) {
          return false;
        }

        const copied = yield* Effect.tryPromise({
          try: () =>
            copyFileSafeAsync(legacySnapPath, targetAbsResult.abs, {
              mode: 0o400,
              maxBytes: studioMaxFileBytes,
              expectedSha256: version.sha256,
              verifyReadBack: true,
            }),
          catch: () => new StudioMigrationError({ message: "legacy_version_copy_failed" }),
        }).pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
        if (!copied) {
          return false;
        }
        const updated = yield* args.store
          .updateLibraryFileVersionSnapshotPath(
            args.scope,
            file.fileId,
            version.versionNumber,
            `library/${file.fileId}/versions/${targetName}`,
          )
          .pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false)),
          );
        if (!updated) {
          return false;
        }
        remainingLegacyPaths.delete(legacySnapPath);
      }
    }

    // Never delete `.zeke-versions/` if any unmigrated regular file remains inside it.
    return remainingLegacyPaths.size === 0;
  });

const hasOnlyRecognizedLegacyEntries = (legacyChatDir: string): boolean => {
  try {
    const entries = readdirSync(legacyChatDir);
    return entries.every(
      (name) => recognizedLegacyChatEntries.has(name) || isIgnorableLegacyTempName(name),
    );
  } catch {
    return false;
  }
};

const removeVerifiedDir = (parentRoot: string, targetDir: string): boolean => {
  try {
    const before = lstatIfExists(targetDir);
    if (before === undefined) {
      return true;
    }
    cleanupUncommittedDir(parentRoot, targetDir);
    return lstatIfExists(targetDir) === undefined;
  } catch {
    return false;
  }
};

export interface LegacyMigrationOptions {
  readonly fileLock?: StudioLibraryFileLock;
  /** Test/fault-injection seam executed before migrating each legacy file. */
  readonly onBeforeMigrateFile?: (
    sourcePath: string,
  ) => Effect.Effect<void, { readonly message: string }>;
}

/**
 * Migrates legacy chat-owned directories (`<scopeDir>/<chatId>/{inputs,artifacts,work,.zeke-versions}`
 * and `<scopeDir>/chats/<chatId>/{inputs,artifacts,.zeke-versions}`) into scope-owned
 * `imports/` and `library/` with verified copies + atomic SQLite registration
 * BEFORE removing any legacy folder.
 */
export const migrateLegacyChatDirectories = (
  store: StudioStoreService,
  directories: StudioDirectoriesService,
  scope: StudioScope,
  options?: LegacyMigrationOptions,
): Effect.Effect<LegacyMigrationReport> =>
  Effect.gen(function* () {
    const scopeDir = directories.scopeDir(scope);
    const scopeStat = yield* safeLstatEffect(scopeDir).pipe(Effect.orElseSucceed(() => undefined));
    if (scopeStat === undefined || scopeStat.isSymbolicLink() || !scopeStat.isDirectory()) {
      return { migratedFileIds: [], cleanedLegacyDirs: [], skippedOrFailedDirs: [] };
    }

    const migratedFileIds: Array<string> = [];
    const cleanedLegacyDirs: Array<string> = [];
    const skippedOrFailedDirs: Array<string> = [];

    const migrateChatOwnedSubdir = (params: {
      readonly parentDir: string;
      readonly subdirName: "inputs" | "artifacts" | "work";
      readonly origin: "attachment" | "generated";
      readonly chatId: string;
      readonly sourceChatId: string | null;
      readonly sourceChatTitle: string | null;
      readonly existingByRelPath: Map<string, string>;
      readonly cleanupSubdir: boolean;
    }): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const subDir = path.join(params.parentDir, params.subdirName);
        const stat = yield* safeLstatEffect(subDir).pipe(Effect.orElseSucceed(() => null));
        if (stat === null) {
          return false;
        }
        if (stat === undefined) {
          return true;
        }
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          return false;
        }

        const walk = walkRegularFiles(subDir);
        const records: Array<VerifiedMigrationRecord> = [];
        for (const file of walk.files) {
          const existingFileId =
            params.origin === "generated"
              ? params.existingByRelPath.get(file.relativePath)
              : undefined;
          const result = yield* migrateSingleLegacyFile({
            store,
            directories,
            scope,
            sourceChatId: params.sourceChatId,
            sourceChatTitle: params.sourceChatTitle,
            origin: params.origin,
            sourceFile: file,
            ...(existingFileId !== undefined ? { existingFileId } : {}),
            ...(options?.fileLock !== undefined ? { fileLock: options.fileLock } : {}),
            ...(options?.onBeforeMigrateFile !== undefined
              ? { onBeforeMigrateFile: options.onBeforeMigrateFile }
              : {}),
          }).pipe(
            Effect.map((rec) => ({ ok: true as const, rec })),
            Effect.catch(() => Effect.succeed({ ok: false as const })),
          );
          if (!result.ok) {
            return false;
          }
          if (params.origin === "generated") {
            params.existingByRelPath.set(file.relativePath, result.rec.fileId);
          }
          records.push(result.rec);
          migratedFileIds.push(result.rec.fileId);
        }

        // Fail closed: never delete a legacy folder if any file was skipped/truncated.
        if (walk.incomplete) {
          return false;
        }

        const verified = yield* verifyMigratedRecords(store, scope, records);
        if (!verified) {
          return false;
        }

        if (params.cleanupSubdir) {
          const removed = removeVerifiedDir(params.parentDir, subDir);
          if (removed) {
            cleanedLegacyDirs.push(subDir);
          }
          return removed;
        }
        return true;
      });

    const loadChatContext = (chatId: string) =>
      Effect.gen(function* () {
        const chat = yield* store
          .getChat(scope, chatId)
          .pipe(Effect.orElseSucceed(() => undefined));
        const sourceChatId = chat !== undefined && chat.deletedAt === null ? chat.chatId : null;
        const sourceChatTitle = chat?.title ?? null;
        const existingFiles =
          sourceChatId !== null
            ? yield* store
                .listLibraryFiles(scope, { sourceChatId })
                .pipe(Effect.orElseSucceed(() => []))
            : [];
        const existingByRelPath = new Map<string, string>();
        for (const f of existingFiles) {
          if (f.deletedAt === null) {
            existingByRelPath.set(f.relativePath, f.fileId);
          }
        }
        return { chat, sourceChatId, sourceChatTitle, existingByRelPath };
      });

    // 1. Migrate legacy v1 top-level `<scopeDir>/<chatId>/` directories.
    let scopeEntries: ReadonlyArray<string> = [];
    try {
      scopeEntries = readdirSync(scopeDir).toSorted();
    } catch {
      scopeEntries = [];
    }
    for (const entry of scopeEntries) {
      if (reservedScopeDirNames.has(entry) || !isSafeIdSegment(entry)) {
        continue;
      }
      const legacyChatDir = path.join(scopeDir, entry);
      const entryStat = yield* safeLstatEffect(legacyChatDir).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (entryStat === undefined || entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
        continue;
      }

      const ctx = yield* loadChatContext(entry);
      const inputsOk = yield* migrateChatOwnedSubdir({
        parentDir: legacyChatDir,
        subdirName: "inputs",
        origin: "attachment",
        chatId: entry,
        sourceChatId: ctx.sourceChatId,
        sourceChatTitle: ctx.sourceChatTitle,
        existingByRelPath: ctx.existingByRelPath,
        cleanupSubdir: false,
      });
      const artifactsOk =
        inputsOk &&
        (yield* migrateChatOwnedSubdir({
          parentDir: legacyChatDir,
          subdirName: "artifacts",
          origin: "generated",
          chatId: entry,
          sourceChatId: ctx.sourceChatId,
          sourceChatTitle: ctx.sourceChatTitle,
          existingByRelPath: ctx.existingByRelPath,
          cleanupSubdir: false,
        }));
      const workOk =
        artifactsOk &&
        (yield* migrateChatOwnedSubdir({
          parentDir: legacyChatDir,
          subdirName: "work",
          origin: "generated",
          chatId: entry,
          sourceChatId: ctx.sourceChatId,
          sourceChatTitle: ctx.sourceChatTitle,
          existingByRelPath: ctx.existingByRelPath,
          cleanupSubdir: false,
        }));
      const versionsOk =
        workOk &&
        (yield* migrateLegacyVersionsForChat({
          store,
          directories,
          scope,
          chatId: entry,
          parentDir: legacyChatDir,
          legacyVersionsDir: path.join(legacyChatDir, ".zeke-versions"),
        }));

      if (
        inputsOk &&
        artifactsOk &&
        workOk &&
        versionsOk &&
        hasOnlyRecognizedLegacyEntries(legacyChatDir)
      ) {
        if (removeVerifiedDir(scopeDir, legacyChatDir)) {
          cleanedLegacyDirs.push(legacyChatDir);
        } else {
          skippedOrFailedDirs.push(legacyChatDir);
        }
      } else {
        skippedOrFailedDirs.push(legacyChatDir);
      }
    }

    // 2. Migrate legacy chat-owned subdirectories inside `<scopeDir>/chats/<chatId>/`.
    const chatsRoot = directories.chatsRootDir(scope);
    const chatsRootStat = yield* safeLstatEffect(chatsRoot).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (
      chatsRootStat !== undefined &&
      !chatsRootStat.isSymbolicLink() &&
      chatsRootStat.isDirectory()
    ) {
      let chatDirs: ReadonlyArray<string> = [];
      try {
        chatDirs = readdirSync(chatsRoot).toSorted();
      } catch {
        chatDirs = [];
      }
      for (const chatId of chatDirs) {
        if (!isSafeIdSegment(chatId)) {
          continue;
        }
        const chatDir = path.join(chatsRoot, chatId);
        const chatDirStat = yield* safeLstatEffect(chatDir).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (
          chatDirStat === undefined ||
          chatDirStat.isSymbolicLink() ||
          !chatDirStat.isDirectory()
        ) {
          continue;
        }
        const inputsExists =
          (yield* safeLstatEffect(path.join(chatDir, "inputs")).pipe(
            Effect.orElseSucceed(() => undefined),
          )) !== undefined;
        const artifactsExists =
          (yield* safeLstatEffect(path.join(chatDir, "artifacts")).pipe(
            Effect.orElseSucceed(() => undefined),
          )) !== undefined;
        const versionsExists =
          (yield* safeLstatEffect(path.join(chatDir, ".zeke-versions")).pipe(
            Effect.orElseSucceed(() => undefined),
          )) !== undefined;
        if (!inputsExists && !artifactsExists && !versionsExists) {
          continue;
        }

        const ctx = yield* loadChatContext(chatId);
        if (inputsExists) {
          const inputsOk = yield* migrateChatOwnedSubdir({
            parentDir: chatDir,
            subdirName: "inputs",
            origin: "attachment",
            chatId,
            sourceChatId: ctx.sourceChatId,
            sourceChatTitle: ctx.sourceChatTitle,
            existingByRelPath: ctx.existingByRelPath,
            cleanupSubdir: true,
          });
          if (!inputsOk) {
            skippedOrFailedDirs.push(path.join(chatDir, "inputs"));
          }
        }

        if (artifactsExists) {
          const artifactsOk = yield* migrateChatOwnedSubdir({
            parentDir: chatDir,
            subdirName: "artifacts",
            origin: "generated",
            chatId,
            sourceChatId: ctx.sourceChatId,
            sourceChatTitle: ctx.sourceChatTitle,
            existingByRelPath: ctx.existingByRelPath,
            cleanupSubdir: true,
          });
          if (!artifactsOk) {
            skippedOrFailedDirs.push(path.join(chatDir, "artifacts"));
          }
        }

        if (versionsExists) {
          const legacyVersionsDir = path.join(chatDir, ".zeke-versions");
          const versionsOk = yield* migrateLegacyVersionsForChat({
            store,
            directories,
            scope,
            chatId,
            parentDir: chatDir,
            legacyVersionsDir,
          });
          if (versionsOk) {
            if (removeVerifiedDir(chatDir, legacyVersionsDir)) {
              cleanedLegacyDirs.push(legacyVersionsDir);
            } else {
              skippedOrFailedDirs.push(legacyVersionsDir);
            }
          } else {
            skippedOrFailedDirs.push(legacyVersionsDir);
          }
        }
      }
    }

    return { migratedFileIds, cleanedLegacyDirs, skippedOrFailedDirs };
  });

/**
 * Startup recovery for one `(accountId, workspaceId)` Studio scope:
 * 1. Sweeps orphaned `.tmp-*` / `.stage-*` temp files left by crashes or
 *    interrupted imports/captures.
 * 2. Migrates any legacy chat-owned directories into scope-owned `imports/` and
 *    `library/` with verified copies before cleanup.
 * 3. Captures any uncaptured regular outputs left in active chats' `work/`
 *    directories so interrupted final captures never lose outputs on restart.
 */
export const recoverInterruptedScopeStorage = (
  store: StudioStoreService,
  directories: StudioDirectoriesService,
  scope: StudioScope,
  options?: {
    readonly stagedTracker?: StudioStagedAttachmentTracker;
    readonly fileLock?: StudioLibraryFileLock;
    readonly onBeforeMigrateFile?: (
      sourcePath: string,
    ) => Effect.Effect<void, { readonly message: string }>;
  },
): Effect.Effect<ScopeRecoveryReport> =>
  Effect.gen(function* () {
    const scopeDir = directories.scopeDir(scope);
    const scopeStat = yield* safeLstatEffect(scopeDir).pipe(Effect.orElseSucceed(() => undefined));
    if (scopeStat === undefined || scopeStat.isSymbolicLink() || !scopeStat.isDirectory()) {
      return {
        removedTempFiles: 0,
        migration: { migratedFileIds: [], cleanedLegacyDirs: [], skippedOrFailedDirs: [] },
        recoveredOutputFileIds: [],
      };
    }
    const removedTempFiles = cleanupStaleTempFiles(scopeDir);

    const migration = yield* migrateLegacyChatDirectories(store, directories, scope, {
      ...(options?.fileLock !== undefined ? { fileLock: options.fileLock } : {}),
      ...(options?.onBeforeMigrateFile !== undefined
        ? { onBeforeMigrateFile: options.onBeforeMigrateFile }
        : {}),
    });

    const recoveredOutputFileIds: Array<string> = [];
    const chats = yield* store.listChats(scope).pipe(Effect.orElseSucceed(() => []));
    for (const chat of chats) {
      if (chat.deletedAt !== null) {
        continue;
      }
      const scannedInSweep = new Set<string>();
      for (let pass = 0; pass < 50; pass += 1) {
        const summary = yield* captureChatWorkFiles(store, directories, scope, chat.chatId, {
          runId: null,
          excludeRelativePaths: scannedInSweep,
          ...(options?.stagedTracker !== undefined ? { stagedTracker: options.stagedTracker } : {}),
          ...(options?.fileLock !== undefined ? { fileLock: options.fileLock } : {}),
        }).pipe(Effect.orElseSucceed(() => null));
        if (summary === null) {
          break;
        }
        for (const rel of summary.scannedRelativePaths) {
          scannedInSweep.add(rel);
        }
        for (const entry of summary.captured) {
          recoveredOutputFileIds.push(entry.file.fileId);
        }
        if (!summary.hasDeferredFiles || summary.scannedCount === 0) {
          break;
        }
      }
    }

    return {
      removedTempFiles,
      migration,
      recoveredOutputFileIds,
    };
  });
