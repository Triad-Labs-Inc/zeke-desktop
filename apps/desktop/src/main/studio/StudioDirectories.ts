import { type StudioAttachmentRef, studioMimeTypeForPath, type StudioScope } from "@zeke/shared";
import { Context, Data, Effect, Layer } from "effect";
import { lstatSync, mkdirSync, readdirSync, realpathSync, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertSafeIdSegment,
  chmodDirNoFollow,
  copyFileUniqueAsync,
  type ExpectedFileIdentity,
  lstatIfExists,
  StudioFileTooLargeError,
  studioMaxFileBytes,
} from "../../studio/fsHelpers.ts";
import {
  assertContainedPath,
  canonicalizePathWithMissingTail,
  isWithinDirectoryCaseInsensitive,
  StudioPathContainmentError,
} from "../../studio/pathContainment.ts";
import {
  buildAccountDir,
  buildChatPaths,
  buildImportPaths,
  buildLibraryFilePaths,
  buildScopeBase,
  buildScopeRoots,
  computeBuildServerHash,
  sanitizeAttachmentName,
  type StudioChatPaths,
  type StudioImportPaths,
  type StudioLibraryFilePaths,
  type StudioScopeRoots,
} from "./studioDirectoryPaths.ts";

export {
  assertNonEmptyId,
  buildChatPaths,
  buildImportPaths,
  buildLibraryFilePaths,
  buildScopeBase,
  buildScopeRoots,
  computeAccountHash,
  computeBuildServerHash,
  sanitizeAttachmentName,
  studioRootForBuild,
  type StudioChatPaths,
  type StudioImportPaths,
  type StudioLibraryFilePaths,
  type StudioScopeRoots,
} from "./studioDirectoryPaths.ts";

/**
 * Scope-partitioned managed folder manager for Agentic Studio (`Effect 4`).
 *
 * Layout:
 *   <studioRoot>/<buildServerHash>/<accountHash>/<scopeHash>/  (0700)
 *     ├── chats/<chatId>/work/                                 (0700 — ONLY disposable agent-writable cwd)
 *     ├── imports/<importId>/                                  (0700 — immutable attachment copies)
 *     └── library/<fileId>/                                    (0700 — scope-owned private library)
 *           ├── current/                                       (0700 — live library copy)
 *           ├── original/                                      (0700 — immutable preserved original)
 *           └── versions/                                      (0700 — immutable APFS CoW snapshots)
 *
 * Security & lifecycle invariants:
 * - Only `chats/<chatId>/work/` is disposable and agent-writable. `imports/`,
 *   `library/`, and the authoritative SQLite store directory stay strictly
 *   outside `work/`.
 * - Every directory creation verifies each segment from `studioRoot` downward
 *   is a non-symlink directory (`0700`), refusing symlinks and dangling symlinks.
 * - Chat deletion trashes ONLY `chats/<chatId>/` after proving `studioRoot` is
 *   a real directory and `chats/<chatId>/` is contained under `<scopeDir>/chats`
 *   — never touching `imports/` or `library/`.
 * - Partitioning by `<accountHash>` lets explicit account removal trash an
 *   account's Studio folders without touching other accounts or sign-out state.
 */

export class StudioDirectoryError extends Data.TaggedError("StudioDirectoryError")<{
  readonly code: "invalid_attachment" | "too_large" | "containment" | "io_error";
  readonly message: string;
}> {}

export interface StudioFileShellService {
  readonly trashItem: (filePath: string) => Effect.Effect<void, StudioDirectoryError>;
  readonly showItemInFolder: (filePath: string) => Effect.Effect<void>;
  readonly openPath: (filePath: string) => Effect.Effect<string, StudioDirectoryError>;
  readonly pickFiles: Effect.Effect<ReadonlyArray<string>, StudioDirectoryError>;
  /** One folder the person chose, or `null` when they closed the picker. */
  readonly pickFolder: Effect.Effect<string | null, StudioDirectoryError>;
  readonly pickSavePath: (
    defaultName: string,
  ) => Effect.Effect<string | null, StudioDirectoryError>;
  /** The system's Downloads folder, or `undefined` when it has none. */
  readonly downloadsFolder: Effect.Effect<string | undefined>;
  /** Opens a terminal window at `folder` (Terminal.app on macOS). */
  readonly openInTerminal: (folder: string) => Effect.Effect<void, StudioDirectoryError>;
  /**
   * Opens `folder` in a code editor (VS Code, then Cursor), or shows it in the
   * file manager when neither is installed.
   */
  readonly openInEditor: (
    folder: string,
  ) => Effect.Effect<"editor" | "file_manager", StudioDirectoryError>;
}

export class StudioFileShell extends Context.Service<StudioFileShell, StudioFileShellService>()(
  "@zeke/desktop/StudioFileShell",
) {}

export interface StudioDirectoriesConfigValue {
  /** Base root (`~/.zeke-dev/studio` in dev, `~/.zeke/studio` in installed builds). */
  readonly studioRoot: string;
  /** Stable per-build + server-folder identifier hashed into `<buildServerHash>`. */
  readonly buildServerKey: string;
  /** Optional authoritative SQLite store directory to include in `protectedRootsForScope`. */
  readonly storeDir?: string;
  /** Additional managed/app-data roots (e.g. Electron `storageRoot` / `userData`) denied as attachment sources. */
  readonly deniedSourceRoots?: ReadonlyArray<string>;
}

export class StudioDirectoriesConfig extends Context.Service<
  StudioDirectoriesConfig,
  StudioDirectoriesConfigValue
>()("@zeke/desktop/StudioDirectoriesConfig") {}

export interface StudioDirectoriesService {
  readonly studioRoot: string;
  readonly buildServerHash: string;
  readonly accountDir: (accountId: string) => string;
  readonly scopeDir: (scope: StudioScope) => string;
  readonly chatsRootDir: (scope: StudioScope) => string;
  readonly importsRootDir: (scope: StudioScope) => string;
  readonly libraryRootDir: (scope: StudioScope) => string;
  readonly codebasesRootDir: (scope: StudioScope) => string;
  readonly previewsRootDir: (scope: StudioScope) => string;
  readonly chatPaths: (scope: StudioScope, chatId: string) => StudioChatPaths;
  readonly importPaths: (scope: StudioScope, importId: string) => StudioImportPaths;
  readonly libraryFilePaths: (scope: StudioScope, fileId: string) => StudioLibraryFilePaths;
  readonly protectedRootsForScope: (
    scope: StudioScope,
    extraProtectedRoots?: ReadonlyArray<string>,
  ) => ReadonlyArray<string>;
  readonly isInsideManagedOrDeniedRoot: (candidatePath: string) => boolean;
  /** Whether `candidatePath` is strictly inside this scope's `codebases/` directory (and never a denied root). */
  readonly isInsideScopeCodebasesDir: (scope: StudioScope, candidatePath: string) => boolean;
  /** Whether `candidatePath` holds Studio's own storage or another denied root inside it. */
  readonly enclosesManagedOrDeniedRoot: (candidatePath: string) => boolean;
  readonly ensureScopeRoots: (
    scope: StudioScope,
  ) => Effect.Effect<StudioScopeRoots, StudioDirectoryError>;
  readonly ensureCodebasesDir: (scope: StudioScope) => Effect.Effect<string, StudioDirectoryError>;
  readonly ensurePreviewsDir: (scope: StudioScope) => Effect.Effect<string, StudioDirectoryError>;
  readonly ensureChatWorkDir: (
    scope: StudioScope,
    chatId: string,
  ) => Effect.Effect<StudioChatPaths, StudioDirectoryError>;
  readonly ensureLibraryFileDirectories: (
    scope: StudioScope,
    fileId: string,
  ) => Effect.Effect<StudioLibraryFilePaths, StudioDirectoryError>;
  readonly copyAttachmentToImports: (
    scope: StudioScope,
    importId: string,
    sourcePath: string,
  ) => Effect.Effect<StudioAttachmentRef, StudioDirectoryError>;
  readonly validateAttachmentRelativePath: (
    scope: StudioScope,
    relativePath: string,
  ) => Effect.Effect<string, StudioDirectoryError>;
  readonly openLibraryCurrentFile: (
    scope: StudioScope,
    fileId: string,
    storagePath: string,
  ) => Effect.Effect<string, StudioDirectoryError>;
  readonly revealPath: (filePath: string) => Effect.Effect<void>;
  readonly openExternalPath: (filePath: string) => Effect.Effect<string, StudioDirectoryError>;
  readonly openFolderInTerminal: StudioFileShellService["openInTerminal"];
  readonly openFolderInEditor: StudioFileShellService["openInEditor"];
  readonly pickSavePath: (
    defaultName: string,
  ) => Effect.Effect<string | null, StudioDirectoryError>;
  readonly downloadsFolder: Effect.Effect<string | undefined>;
  readonly trashChatWorkDir: (
    scope: StudioScope,
    chatId: string,
  ) => Effect.Effect<boolean, StudioDirectoryError>;
  /** Moves one exact Studio-managed codebase folder to OS Trash after containment checks. */
  readonly trashManagedCodebaseFolder: (
    scope: StudioScope,
    rootPath: string,
    options?: { readonly customStorageRoot?: string | null },
  ) => Effect.Effect<boolean, StudioDirectoryError>;
  readonly hasAccountDirectories: (accountId: string) => Effect.Effect<boolean>;
  readonly listAccountScopeHashes: (accountId: string) => Effect.Effect<ReadonlyArray<string>>;
  readonly trashAccountDirectories: (
    accountId: string,
  ) => Effect.Effect<boolean, StudioDirectoryError>;
  readonly pickFiles: Effect.Effect<ReadonlyArray<string>, StudioDirectoryError>;
  readonly pickFolder: Effect.Effect<string | null, StudioDirectoryError>;
}

const attachmentTooLargeMessage = "Attached files must be 256 MB or smaller.";

const isRealDirectory = (stat: Stats | undefined): boolean =>
  stat !== undefined && !stat.isSymbolicLink() && stat.isDirectory();

const isEexist = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";

const assertRealDirectoryStat = (stat: Stats | undefined): void => {
  if (!isRealDirectory(stat)) {
    throw new StudioPathContainmentError({
      reason: "symlink_rejected",
      message: "Expected a real directory inside managed Studio storage.",
    });
  }
};

const ensurePrivateDir = (dirPath: string, recursive = false): string => {
  const existing = lstatIfExists(dirPath);
  if (existing !== undefined) {
    assertRealDirectoryStat(existing);
  } else {
    try {
      mkdirSync(dirPath, { recursive, mode: 0o700 });
    } catch (error) {
      if (!isEexist(error)) {
        throw error;
      }
    }
    assertRealDirectoryStat(lstatIfExists(dirPath));
  }
  chmodDirNoFollow(dirPath, 0o700);
  return dirPath;
};

const isInsideManagedRoot = (managedRoot: string, canonicalCandidate: string): boolean => {
  const canonicalRoot = canonicalizePathWithMissingTail(managedRoot);
  return (
    canonicalRoot === null || isWithinDirectoryCaseInsensitive(canonicalRoot, canonicalCandidate)
  );
};

const validateAttachmentSource = (
  sourcePath: string,
  studioRoot: string,
  deniedSourceRoots: ReadonlyArray<string>,
): { readonly canonicalSrc: string; readonly identity: ExpectedFileIdentity } => {
  if (sourcePath.length === 0 || sourcePath.includes("\0") || !path.isAbsolute(sourcePath)) {
    throw new StudioDirectoryError({
      code: "invalid_attachment",
      message: "Attachment path must be an absolute path.",
    });
  }
  const leafStat = lstatSync(sourcePath);
  if (leafStat.isSymbolicLink()) {
    throw new StudioDirectoryError({
      code: "containment",
      message: "Symlinks cannot be attached to Studio.",
    });
  }
  if (!leafStat.isFile()) {
    throw new StudioDirectoryError({
      code: "invalid_attachment",
      message: "Only regular files can be attached to Studio.",
    });
  }
  if (leafStat.size > studioMaxFileBytes) {
    throw new StudioDirectoryError({
      code: "too_large",
      message: attachmentTooLargeMessage,
    });
  }
  const canonicalSrc = realpathSync.native(sourcePath);
  // Never copy files out of Zeke's own managed Studio storage, SQLite store, or app data tree (cross-account defense).
  if (isInsideManagedRoot(studioRoot, canonicalSrc)) {
    throw new StudioDirectoryError({
      code: "containment",
      message: "Managed Studio storage files cannot be re-attached directly.",
    });
  }
  for (const deniedRoot of deniedSourceRoots) {
    if (isInsideManagedRoot(deniedRoot, canonicalSrc)) {
      throw new StudioDirectoryError({
        code: "containment",
        message: "Managed Zeke application files cannot be attached.",
      });
    }
  }
  return {
    canonicalSrc,
    identity: { dev: leafStat.dev, ino: leafStat.ino },
  };
};

const toDirectoryError = (error: unknown, fallbackMessage: string): StudioDirectoryError => {
  if (error instanceof StudioDirectoryError) {
    return error;
  }
  if (error instanceof StudioFileTooLargeError) {
    return new StudioDirectoryError({
      code: "too_large",
      message: attachmentTooLargeMessage,
    });
  }
  if (error instanceof StudioPathContainmentError) {
    return new StudioDirectoryError({ code: "containment", message: error.message });
  }
  // Never leak raw host filesystem paths from Node ErrnoException messages into renderer errors.
  return new StudioDirectoryError({
    code: "io_error",
    message: fallbackMessage,
  });
};

const makeStudioDirectories = Effect.gen(function* () {
  const config = yield* StudioDirectoriesConfig;
  const fileShell = yield* StudioFileShell;
  const buildServerHash = computeBuildServerHash(config.buildServerKey);
  const buildRoot = path.join(config.studioRoot, buildServerHash);
  const configuredStoreDir =
    config.storeDir !== undefined && config.storeDir.trim().length > 0
      ? config.storeDir
      : undefined;
  const deniedSourceRoots: ReadonlyArray<string> = [
    ...(configuredStoreDir !== undefined ? [configuredStoreDir] : []),
    ...(config.deniedSourceRoots ?? []).filter((root) => root.trim().length > 0),
  ];

  const protectedRootsForScope = (
    scope: StudioScope,
    extraProtectedRoots?: ReadonlyArray<string>,
  ): ReadonlyArray<string> => {
    const { importsRootDir, libraryRootDir } = buildScopeRoots(buildRoot, scope);
    // Include `config.studioRoot` so every other account's, workspace's, and
    // chat's managed directories stay protected even in `full_access` mode
    // while `fileWritePolicy` keeps only the active chat's `workDir` writable.
    const roots = [config.studioRoot, importsRootDir, libraryRootDir];
    if (configuredStoreDir !== undefined) {
      roots.push(configuredStoreDir);
    }
    if (extraProtectedRoots !== undefined) {
      for (const extra of extraProtectedRoots) {
        if (extra.trim().length > 0) {
          roots.push(extra);
        }
      }
    }
    return roots;
  };

  const ensureScopeBaseChain = (scope: StudioScope): { readonly scopeDir: string } => {
    const { accountDir, scopeDir } = buildScopeBase(buildRoot, scope);
    ensurePrivateDir(config.studioRoot, true);
    ensurePrivateDir(buildRoot);
    ensurePrivateDir(accountDir);
    ensurePrivateDir(scopeDir);
    return { scopeDir };
  };

  const isInsideDeniedSourceRoot = (canonical: string): boolean => {
    for (const deniedRoot of deniedSourceRoots) {
      if (isInsideManagedRoot(deniedRoot, canonical)) {
        return true;
      }
    }
    return false;
  };

  const isInsideManagedOrDeniedRoot = (candidatePath: string): boolean => {
    const canonical = canonicalizePathWithMissingTail(candidatePath);
    if (canonical === null) {
      return true;
    }
    if (isInsideManagedRoot(config.studioRoot, canonical)) {
      return true;
    }
    return isInsideDeniedSourceRoot(canonical);
  };

  const isInsideScopeCodebasesDir = (scope: StudioScope, candidatePath: string): boolean => {
    try {
      const rootStat = lstatIfExists(config.studioRoot);
      if (!isRealDirectory(rootStat)) {
        return false;
      }
      const canonical = realpathSync.native(candidatePath);
      if (isInsideDeniedSourceRoot(canonical)) {
        return false;
      }
      const { codebasesRootDir } = buildScopeRoots(buildRoot, scope);
      const codebasesStat = lstatIfExists(codebasesRootDir);
      if (!isRealDirectory(codebasesStat)) {
        return false;
      }
      const canonicalCodebasesRoot = realpathSync.native(codebasesRootDir);
      if (canonical === canonicalCodebasesRoot) {
        return false;
      }
      assertContainedPath(config.studioRoot, canonical, { rejectSymlinks: true });
      assertContainedPath(canonicalCodebasesRoot, canonical, { rejectSymlinks: true });
      return true;
    } catch {
      return false;
    }
  };

  const enclosesManagedOrDeniedRoot = (candidatePath: string): boolean => {
    const canonical = canonicalizePathWithMissingTail(candidatePath);
    if (canonical === null) {
      return true;
    }
    for (const root of [config.studioRoot, ...deniedSourceRoots]) {
      const canonicalRoot = canonicalizePathWithMissingTail(root);
      if (canonicalRoot === null || isWithinDirectoryCaseInsensitive(canonical, canonicalRoot)) {
        return true;
      }
    }
    return false;
  };

  const ensurePreviewsDir = (scope: StudioScope): Effect.Effect<string, StudioDirectoryError> =>
    Effect.try({
      try: () => {
        const { scopeDir } = ensureScopeBaseChain(scope);
        return assertContainedPath(
          config.studioRoot,
          ensurePrivateDir(path.join(scopeDir, "previews")),
        );
      },
      catch: (error) => toDirectoryError(error, "Failed to prepare Studio preview cache folder."),
    });

  const ensureCodebasesDir = (scope: StudioScope): Effect.Effect<string, StudioDirectoryError> =>
    Effect.try({
      try: () => {
        const { scopeDir } = ensureScopeBaseChain(scope);
        return assertContainedPath(
          config.studioRoot,
          ensurePrivateDir(path.join(scopeDir, "codebases")),
        );
      },
      catch: (error) => toDirectoryError(error, "Failed to prepare Studio codebases folder."),
    });

  const ensureScopeRoots = (
    scope: StudioScope,
  ): Effect.Effect<StudioScopeRoots, StudioDirectoryError> =>
    Effect.try({
      try: () => {
        const { scopeDir } = ensureScopeBaseChain(scope);
        const chatsRootDir = assertContainedPath(
          config.studioRoot,
          ensurePrivateDir(path.join(scopeDir, "chats")),
        );
        const importsRootDir = assertContainedPath(
          config.studioRoot,
          ensurePrivateDir(path.join(scopeDir, "imports")),
        );
        const libraryRootDir = assertContainedPath(
          config.studioRoot,
          ensurePrivateDir(path.join(scopeDir, "library")),
        );
        const codebasesRootDir = assertContainedPath(
          config.studioRoot,
          ensurePrivateDir(path.join(scopeDir, "codebases")),
        );
        const canonicalScopeDir = path.dirname(chatsRootDir);
        return {
          accountDir: path.dirname(canonicalScopeDir),
          scopeDir: canonicalScopeDir,
          chatsRootDir,
          importsRootDir,
          libraryRootDir,
          codebasesRootDir,
        };
      },
      catch: (error) => toDirectoryError(error, "Failed to prepare Studio scope directories."),
    });

  const ensureChatWorkDir = (
    scope: StudioScope,
    chatId: string,
  ): Effect.Effect<StudioChatPaths, StudioDirectoryError> =>
    Effect.try({
      try: () => {
        const safeChatId = assertSafeIdSegment(chatId, "chat");
        const { scopeDir } = ensureScopeBaseChain(scope);
        const chatsRootDir = ensurePrivateDir(path.join(scopeDir, "chats"));
        const chatDir = ensurePrivateDir(path.join(chatsRootDir, safeChatId));
        const workDir = assertContainedPath(
          config.studioRoot,
          ensurePrivateDir(path.join(chatDir, "work")),
        );
        const canonicalChatDir = path.dirname(workDir);
        const canonicalChatsRootDir = path.dirname(canonicalChatDir);
        const canonicalScopeDir = path.dirname(canonicalChatsRootDir);
        return {
          accountDir: path.dirname(canonicalScopeDir),
          scopeDir: canonicalScopeDir,
          chatsRootDir: canonicalChatsRootDir,
          chatDir: canonicalChatDir,
          workDir,
        };
      },
      catch: (error) => toDirectoryError(error, "Failed to prepare Studio chat working directory."),
    });

  const ensureLibraryFileDirectories = (
    scope: StudioScope,
    fileId: string,
  ): Effect.Effect<StudioLibraryFilePaths, StudioDirectoryError> =>
    Effect.try({
      try: () => {
        const safeFileId = assertSafeIdSegment(fileId, "file");
        const { scopeDir } = ensureScopeBaseChain(scope);
        const libraryRootDir = ensurePrivateDir(path.join(scopeDir, "library"));
        const fileDir = ensurePrivateDir(path.join(libraryRootDir, safeFileId));
        const currentDir = assertContainedPath(
          config.studioRoot,
          ensurePrivateDir(path.join(fileDir, "current")),
        );
        const originalDir = assertContainedPath(
          fileDir,
          ensurePrivateDir(path.join(fileDir, "original")),
        );
        const versionsDir = assertContainedPath(
          fileDir,
          ensurePrivateDir(path.join(fileDir, "versions")),
        );
        const canonicalFileDir = path.dirname(currentDir);
        const canonicalLibraryRootDir = path.dirname(canonicalFileDir);
        const canonicalScopeDir = path.dirname(canonicalLibraryRootDir);
        return {
          accountDir: path.dirname(canonicalScopeDir),
          scopeDir: canonicalScopeDir,
          libraryRootDir: canonicalLibraryRootDir,
          fileDir: canonicalFileDir,
          currentDir,
          originalDir,
          versionsDir,
        };
      },
      catch: (error) => toDirectoryError(error, "Failed to prepare Studio library directories."),
    });

  const copyAttachmentToImports = (
    scope: StudioScope,
    importId: string,
    sourcePath: string,
  ): Effect.Effect<StudioAttachmentRef, StudioDirectoryError> =>
    Effect.gen(function* () {
      const safeImportId = yield* Effect.try({
        try: () => assertSafeIdSegment(importId, "import"),
        catch: (error) => toDirectoryError(error, "Invalid Studio import identifier."),
      });

      const validated = yield* Effect.try({
        try: () => validateAttachmentSource(sourcePath, config.studioRoot, deniedSourceRoots),
        catch: (error) =>
          error instanceof StudioDirectoryError
            ? error
            : new StudioDirectoryError({
                code: "invalid_attachment",
                message: "Could not read the selected attachment file.",
              }),
      });

      const prepared = yield* Effect.try({
        try: () => {
          const { scopeDir } = ensureScopeBaseChain(scope);
          const importsRootDir = ensurePrivateDir(path.join(scopeDir, "imports"));
          const importDir = assertContainedPath(
            config.studioRoot,
            ensurePrivateDir(path.join(importsRootDir, safeImportId)),
          );
          return {
            importDir,
            sanitizedName: sanitizeAttachmentName(sourcePath),
          };
        },
        catch: (error) => toDirectoryError(error, "Failed to prepare Studio imports directory."),
      });

      const copied = yield* Effect.tryPromise({
        try: () =>
          copyFileUniqueAsync(validated.canonicalSrc, prepared.importDir, prepared.sanitizedName, {
            mode: 0o400,
            maxBytes: studioMaxFileBytes,
            expectedIdentity: validated.identity,
            verifyReadBack: true,
          }),
        catch: (error) => toDirectoryError(error, "Failed to copy attachment into Studio imports."),
      });

      return {
        name: copied.fileName,
        relativePath: `imports/${safeImportId}/${copied.fileName}`,
        mimeType: studioMimeTypeForPath(copied.fileName),
        sizeBytes: copied.sizeBytes,
      } satisfies StudioAttachmentRef;
    });

  const trashManagedDirectory = (
    resolveTarget: () => { readonly parentRoot: string; readonly targetDir: string },
    label: string,
  ): Effect.Effect<boolean, StudioDirectoryError> =>
    Effect.gen(function* () {
      const target = yield* Effect.try({
        try: () => {
          const { parentRoot, targetDir } = resolveTarget();
          const rootStat = lstatIfExists(config.studioRoot);
          if (rootStat === undefined) {
            return null;
          }
          if (!isRealDirectory(rootStat)) {
            throw new StudioPathContainmentError({
              reason: "symlink_rejected",
              message: "Refusing to trash inside a symlinked or non-directory Studio root.",
            });
          }
          const stat = lstatIfExists(targetDir);
          if (stat === undefined) {
            return null;
          }
          if (!isRealDirectory(stat)) {
            throw new StudioPathContainmentError({
              reason: "symlink_rejected",
              message: `Refusing to trash non-directory or symlink ${label} path.`,
            });
          }
          assertContainedPath(config.studioRoot, targetDir);
          return assertContainedPath(parentRoot, targetDir);
        },
        catch: (error) => toDirectoryError(error, `Failed to validate Studio ${label} folder.`),
      });
      if (target === null) {
        return false;
      }
      yield* fileShell.trashItem(target);
      return true;
    });

  const trashChatWorkDir = (
    scope: StudioScope,
    chatId: string,
  ): Effect.Effect<boolean, StudioDirectoryError> =>
    trashManagedDirectory(() => {
      const paths = buildChatPaths(buildRoot, scope, chatId);
      return { parentRoot: paths.chatsRootDir, targetDir: paths.chatDir };
    }, "chat");

  const trashManagedCodebaseFolder = (
    scope: StudioScope,
    rootPath: string,
    options?: { readonly customStorageRoot?: string | null },
  ): Effect.Effect<boolean, StudioDirectoryError> =>
    Effect.gen(function* () {
      const target = yield* Effect.try({
        try: () => {
          if (rootPath.length === 0 || rootPath.includes("\0") || !path.isAbsolute(rootPath)) {
            throw new StudioPathContainmentError({
              reason: "invalid_path",
              message: "Managed codebase path must be absolute.",
            });
          }
          const stat = lstatIfExists(rootPath);
          if (stat === undefined) {
            return null;
          }
          if (!isRealDirectory(stat)) {
            throw new StudioPathContainmentError({
              reason: "symlink_rejected",
              message: "Refusing to trash a symlink or non-directory codebase path.",
            });
          }
          const canonical = realpathSync.native(rootPath);
          // Defeat ancestor-symlink replacement: the stored path must still resolve to itself.
          if (canonical !== rootPath) {
            throw new StudioPathContainmentError({
              reason: "symlink_rejected",
              message: "Refusing to trash a codebase whose path changed or traverses a symlink.",
            });
          }
          if (path.dirname(canonical) === canonical) {
            throw new StudioPathContainmentError({
              reason: "outside_root",
              message: "Refusing to trash a disk root.",
            });
          }
          const canonicalHome = canonicalizePathWithMissingTail(os.homedir());
          if (canonicalHome !== null && canonical === canonicalHome) {
            throw new StudioPathContainmentError({
              reason: "outside_root",
              message: "Refusing to trash the home directory.",
            });
          }
          if (isInsideDeniedSourceRoot(canonical) || enclosesManagedOrDeniedRoot(canonical)) {
            throw new StudioPathContainmentError({
              reason: "outside_root",
              message: "Refusing to trash a folder inside or holding Zeke's own storage.",
            });
          }
          if (isInsideManagedRoot(config.studioRoot, canonical)) {
            if (!isRealDirectory(lstatIfExists(config.studioRoot))) {
              throw new StudioPathContainmentError({
                reason: "symlink_rejected",
                message: "Refusing to trash inside a symlinked Studio root.",
              });
            }
            const { codebasesRootDir } = buildScopeRoots(buildRoot, scope);
            if (!isRealDirectory(lstatIfExists(codebasesRootDir))) {
              throw new StudioPathContainmentError({
                reason: "outside_root",
                message: "Refusing to trash a protected Studio folder.",
              });
            }
            const canonicalCodebasesRoot = realpathSync.native(codebasesRootDir);
            assertContainedPath(config.studioRoot, canonical, { rejectSymlinks: true });
            assertContainedPath(canonicalCodebasesRoot, canonical, { rejectSymlinks: true });
            if (path.dirname(canonical) !== canonicalCodebasesRoot) {
              throw new StudioPathContainmentError({
                reason: "outside_root",
                message: "Refusing to trash a path that is not a direct managed codebase folder.",
              });
            }
            return canonical;
          }
          if (
            options?.customStorageRoot !== undefined &&
            options.customStorageRoot !== null &&
            options.customStorageRoot.length > 0
          ) {
            const canonicalCustom = canonicalizePathWithMissingTail(options.customStorageRoot);
            if (canonicalCustom === null) {
              throw new StudioPathContainmentError({
                reason: "outside_root",
                message: "Could not verify the configured custom codebases folder.",
              });
            }
            if (
              canonical === canonicalCustom ||
              isWithinDirectoryCaseInsensitive(canonical, canonicalCustom)
            ) {
              throw new StudioPathContainmentError({
                reason: "outside_root",
                message: "Refusing to trash the configured custom codebases folder.",
              });
            }
          }
          return canonical;
        },
        catch: (error) => toDirectoryError(error, "Failed to validate managed codebase folder."),
      });
      if (target === null) {
        return false;
      }
      yield* fileShell.trashItem(target);
      return true;
    });

  const hasAccountDirectories = (accountId: string): Effect.Effect<boolean> =>
    Effect.sync(() => {
      try {
        return (
          isRealDirectory(lstatIfExists(config.studioRoot)) &&
          isRealDirectory(lstatIfExists(buildRoot)) &&
          isRealDirectory(lstatIfExists(buildAccountDir(buildRoot, accountId)))
        );
      } catch {
        return false;
      }
    });

  const listAccountScopeHashes = (accountId: string): Effect.Effect<ReadonlyArray<string>> =>
    Effect.sync(() => {
      try {
        const accountDir = buildAccountDir(buildRoot, accountId);
        if (
          !isRealDirectory(lstatIfExists(config.studioRoot)) ||
          !isRealDirectory(lstatIfExists(buildRoot)) ||
          !isRealDirectory(lstatIfExists(accountDir))
        ) {
          return [];
        }
        const hashes: Array<string> = [];
        for (const entry of readdirSync(accountDir)) {
          if (!/^[0-9a-f]{32}$/.test(entry)) {
            continue;
          }
          if (isRealDirectory(lstatIfExists(path.join(accountDir, entry)))) {
            hashes.push(entry);
          }
        }
        return hashes;
      } catch {
        return [];
      }
    });

  const trashAccountDirectories = (
    accountId: string,
  ): Effect.Effect<boolean, StudioDirectoryError> =>
    trashManagedDirectory(
      () => ({ parentRoot: buildRoot, targetDir: buildAccountDir(buildRoot, accountId) }),
      "account",
    );

  const validateAttachmentRelativePath = (
    scope: StudioScope,
    relativePath: string,
  ): Effect.Effect<string, StudioDirectoryError> =>
    Effect.try({
      try: () => {
        if (
          relativePath.length === 0 ||
          relativePath.includes("\0") ||
          relativePath.includes("\\") ||
          relativePath.startsWith("/") ||
          /^[A-Za-z]:/.test(relativePath)
        ) {
          throw new StudioPathContainmentError({
            reason: "outside_root",
            message: "Attachment path must stay inside this workspace's Studio folder.",
          });
        }
        const segments = relativePath.split("/");
        if (
          segments.length < 2 ||
          segments.some((s) => s.length === 0 || s === "." || s === "..")
        ) {
          throw new StudioPathContainmentError({
            reason: "outside_root",
            message: "Attachment path must stay inside this workspace's Studio folder.",
          });
        }
        const { scopeDir } = buildScopeBase(buildRoot, scope);
        const { importsRootDir, libraryRootDir } = buildScopeRoots(buildRoot, scope);
        const allowedRoot =
          segments[0] === "imports"
            ? importsRootDir
            : segments[0] === "library"
              ? libraryRootDir
              : null;
        if (allowedRoot === null) {
          throw new StudioPathContainmentError({
            reason: "outside_root",
            message: "Attachment path must stay inside Studio imports or library.",
          });
        }
        const candidatePath = path.join(scopeDir, ...segments);
        assertContainedPath(config.studioRoot, candidatePath);
        const verified = assertContainedPath(allowedRoot, candidatePath);
        const leafStat = lstatIfExists(verified);
        if (leafStat === undefined || leafStat.isSymbolicLink() || !leafStat.isFile()) {
          throw new StudioPathContainmentError({
            reason: "invalid_path",
            message: "Attachment path must refer to an existing regular file.",
          });
        }
        return verified;
      },
      catch: (error) => toDirectoryError(error, "Attachment path is outside this workspace."),
    });

  const openLibraryCurrentFile = (
    scope: StudioScope,
    fileId: string,
    storagePath: string,
  ): Effect.Effect<string, StudioDirectoryError> =>
    Effect.gen(function* () {
      const requiredPrefix = `library/${fileId}/current/`;
      if (!storagePath.startsWith(requiredPrefix) || storagePath.length <= requiredPrefix.length) {
        return yield* Effect.fail(
          new StudioDirectoryError({
            code: "containment",
            message: "Studio library file path failed safety verification.",
          }),
        );
      }
      const verified = yield* validateAttachmentRelativePath(scope, storagePath);
      const { currentDir } = yield* Effect.try({
        try: () => buildLibraryFilePaths(buildRoot, scope, fileId),
        catch: (error) => toDirectoryError(error, "Invalid Studio file identifier."),
      });
      yield* Effect.try({
        try: () => assertContainedPath(currentDir, verified, { rejectSymlinks: true }),
        catch: (error) =>
          toDirectoryError(error, "Studio library file path failed containment verification."),
      });
      const openError = yield* fileShell.openPath(verified);
      if (openError.length > 0) {
        return yield* Effect.fail(
          new StudioDirectoryError({
            code: "io_error",
            message: "Could not open this file in its external app.",
          }),
        );
      }
      return verified;
    });

  const service: StudioDirectoriesService = {
    studioRoot: config.studioRoot,
    buildServerHash,
    accountDir: (accountId) => buildAccountDir(buildRoot, accountId),
    scopeDir: (scope) => buildScopeBase(buildRoot, scope).scopeDir,
    chatsRootDir: (scope) => buildScopeRoots(buildRoot, scope).chatsRootDir,
    importsRootDir: (scope) => buildScopeRoots(buildRoot, scope).importsRootDir,
    libraryRootDir: (scope) => buildScopeRoots(buildRoot, scope).libraryRootDir,
    codebasesRootDir: (scope) => buildScopeRoots(buildRoot, scope).codebasesRootDir,
    previewsRootDir: (scope) => path.join(buildScopeBase(buildRoot, scope).scopeDir, "previews"),
    chatPaths: (scope, chatId) => buildChatPaths(buildRoot, scope, chatId),
    importPaths: (scope, importId) => buildImportPaths(buildRoot, scope, importId),
    libraryFilePaths: (scope, fileId) => buildLibraryFilePaths(buildRoot, scope, fileId),
    protectedRootsForScope,
    isInsideManagedOrDeniedRoot,
    isInsideScopeCodebasesDir,
    enclosesManagedOrDeniedRoot,
    ensureScopeRoots,
    ensureCodebasesDir,
    ensurePreviewsDir,
    ensureChatWorkDir,
    ensureLibraryFileDirectories,
    copyAttachmentToImports,
    validateAttachmentRelativePath,
    openLibraryCurrentFile,
    revealPath: fileShell.showItemInFolder,
    openFolderInTerminal: fileShell.openInTerminal,
    openFolderInEditor: fileShell.openInEditor,
    openExternalPath: fileShell.openPath,
    pickSavePath: fileShell.pickSavePath,
    downloadsFolder: fileShell.downloadsFolder,
    trashChatWorkDir,
    trashManagedCodebaseFolder,
    hasAccountDirectories,
    listAccountScopeHashes,
    trashAccountDirectories,
    pickFiles: fileShell.pickFiles,
    pickFolder: fileShell.pickFolder,
  };

  return service;
});

export class StudioDirectories extends Context.Service<
  StudioDirectories,
  StudioDirectoriesService
>()("@zeke/desktop/StudioDirectories") {
  static readonly layer = Layer.effect(StudioDirectories, makeStudioDirectories);
}
