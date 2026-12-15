import { type StudioAttachmentRef, studioMimeTypeForPath, type StudioScope } from "@zeke/shared";
import { Context, Data, Effect, Layer } from "effect";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { studioScopeHash } from "./store/studioStoreFiles.ts";
import {
  assertContainedPath,
  assertSafeIdSegment,
  chmodDirNoFollow,
  copyFileCoW,
  isWithinRoot,
  lstatIfExists,
  type StudioChatPaths,
  studioMaxFileBytes,
  StudioPathContainmentError,
} from "./studioPathContainment.ts";

/**
 * Invisible per-chat working directory manager for Agentic Studio (`Effect 4`).
 *
 * Layout:
 *   <studioRoot>/<buildServerHash>/<accountHash>/<scopeHash>/<chatId>/  (0700)
 *     ├── inputs/         (0700 — user-attached copies; originals never mutated)
 *     ├── work/           (0700 — agent cwd)
 *     └── .zeke-versions/ (0700 — immutable read-only APFS CoW artifact snapshots)
 *
 * Partitioning by `<accountHash>` lets account removal find and move all local
 * Studio folders for a signed-out account to Trash even after `beforeSignOut`
 * cleared active workspace lists.
 *
 * Lifecycle:
 * - Lazy allocation: chat folders are NOT created on `createChat`, only when
 *   the first file is attached or the first run starts.
 * - Soft archive keeps the folder on disk.
 * - Explicit chat delete moves ONLY that chat's folder to macOS Trash via
 *   `StudioFileShell.trashItem` after proving containment under `<scopeDir>`.
 * - Sign-out hides without deleting; account removal optionally trashes the
 *   account's Studio folder when the user explicitly requests it.
 */

export class StudioDirectoryError extends Data.TaggedError("StudioDirectoryError")<{
  readonly code: "invalid_attachment" | "too_large" | "containment" | "io_error";
  readonly message: string;
}> {}

export interface StudioFileShellService {
  readonly trashItem: (filePath: string) => Effect.Effect<void, StudioDirectoryError>;
  readonly showItemInFolder: (filePath: string) => Effect.Effect<void>;
  readonly openPath: (filePath: string) => Effect.Effect<string, StudioDirectoryError>;
  readonly pickFiles: () => Effect.Effect<ReadonlyArray<string>, StudioDirectoryError>;
  readonly pickSavePath: (
    defaultName: string,
  ) => Effect.Effect<string | null, StudioDirectoryError>;
}

export class StudioFileShell extends Context.Service<StudioFileShell, StudioFileShellService>()(
  "@zeke/desktop/StudioFileShell",
) {}

/**
 * Resolves the Studio workspace root for a build: development runs stay under
 * `~/.zeke-dev/studio` so local dev data never mixes with installed `~/.zeke/studio`.
 */
export const studioRootForBuild = (homeDir: string, build: "development" | "installed"): string =>
  path.join(homeDir, build === "development" ? ".zeke-dev" : ".zeke", "studio");

export interface StudioDirectoriesConfigValue {
  /** Base root (`~/.zeke-dev/studio` in dev, `~/.zeke/studio` in installed builds, configurable for tests). */
  readonly studioRoot: string;
  /** Stable per-build + server-folder identifier hashed into `<buildServerHash>`. */
  readonly buildServerKey: string;
}

export class StudioDirectoriesConfig extends Context.Service<
  StudioDirectoriesConfig,
  StudioDirectoriesConfigValue
>()("@zeke/desktop/StudioDirectoriesConfig") {}

export interface StudioDirectoriesService {
  readonly buildServerHash: string;
  readonly accountDir: (accountId: string) => string;
  readonly scopeDir: (scope: StudioScope) => string;
  readonly chatPaths: (scope: StudioScope, chatId: string) => StudioChatPaths;
  readonly ensureChatDirectories: (
    scope: StudioScope,
    chatId: string,
  ) => Effect.Effect<StudioChatPaths, StudioDirectoryError>;
  readonly copyAttachmentToInputs: (
    scope: StudioScope,
    chatId: string,
    sourcePath: string,
  ) => Effect.Effect<StudioAttachmentRef, StudioDirectoryError>;
  readonly trashChatDirectory: (
    scope: StudioScope,
    chatId: string,
  ) => Effect.Effect<boolean, StudioDirectoryError>;
  readonly hasAccountDirectories: (accountId: string) => Effect.Effect<boolean>;
  readonly trashAccountDirectories: (
    accountId: string,
  ) => Effect.Effect<boolean, StudioDirectoryError>;
}

export const computeBuildServerHash = (buildServerKey: string): string =>
  createHash("sha256").update(buildServerKey).digest("hex").slice(0, 16);

export const computeAccountHash = (accountId: string): string =>
  createHash("sha256").update(`account\0${accountId}`).digest("hex").slice(0, 16);

const sanitizeAttachmentName = (rawName: string): string => {
  const base = path
    .basename(rawName)
    .replace(/[\0/\\:*?"<>|]/g, "_")
    .trim();
  const stripped = base.replace(/^\.+/, "");
  const fallback = stripped.length === 0 ? "attachment" : stripped;
  if (fallback.length <= 160) {
    return fallback;
  }
  const ext = path.extname(fallback).slice(0, 24);
  const stem = fallback.slice(0, Math.max(1, 160 - ext.length));
  return `${stem}${ext}`;
};

const uniqueInputName = (inputsDir: string, sanitizedName: string): string => {
  const ext = path.extname(sanitizedName);
  const stem = ext.length > 0 ? sanitizedName.slice(0, -ext.length) : sanitizedName;
  let candidate = sanitizedName;
  let suffix = 2;
  while (lstatIfExists(path.join(inputsDir, candidate)) !== undefined) {
    candidate = `${stem}-${suffix}${ext}`;
    suffix += 1;
  }
  return candidate;
};

const ensurePrivateDir = (dirPath: string): void => {
  const stat = lstatIfExists(dirPath);
  if (stat !== undefined) {
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new StudioPathContainmentError({
        reason: "symlink_rejected",
        message: "Expected a real directory inside managed Studio storage.",
      });
    }
    chmodDirNoFollow(dirPath, 0o700);
    return;
  }
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  chmodDirNoFollow(dirPath, 0o700);
};

const toDirectoryError = (error: unknown, fallbackMessage: string): StudioDirectoryError => {
  if (error instanceof StudioDirectoryError) {
    return error;
  }
  if (error instanceof StudioPathContainmentError) {
    return new StudioDirectoryError({ code: "containment", message: error.message });
  }
  return new StudioDirectoryError({
    code: "io_error",
    message: error instanceof Error ? error.message : fallbackMessage,
  });
};

const makeStudioDirectories = Effect.gen(function* () {
  const config = yield* StudioDirectoriesConfig;
  const fileShell = yield* StudioFileShell;
  const buildServerHash = computeBuildServerHash(config.buildServerKey);
  const buildRoot = path.join(config.studioRoot, buildServerHash);

  const accountDirOf = (accountId: string): string =>
    path.join(buildRoot, computeAccountHash(accountId));

  const scopeDirOf = (scope: StudioScope): string =>
    path.join(accountDirOf(scope.accountId), studioScopeHash(scope.accountId, scope.workspaceId));

  const chatPathsOf = (scope: StudioScope, chatId: string): StudioChatPaths => {
    const safeChatId = assertSafeIdSegment(chatId, "chat");
    const accountDir = accountDirOf(scope.accountId);
    const scopeDir = scopeDirOf(scope);
    const chatDir = path.join(scopeDir, safeChatId);
    return {
      accountDir,
      scopeDir,
      chatDir,
      inputsDir: path.join(chatDir, "inputs"),
      workDir: path.join(chatDir, "work"),
      versionsDir: path.join(chatDir, ".zeke-versions"),
    };
  };

  const ensureChatDirectories = (
    scope: StudioScope,
    chatId: string,
  ): Effect.Effect<StudioChatPaths, StudioDirectoryError> =>
    Effect.try({
      try: () => {
        const paths = chatPathsOf(scope, chatId);
        ensurePrivateDir(config.studioRoot);
        ensurePrivateDir(buildRoot);
        ensurePrivateDir(paths.accountDir);
        ensurePrivateDir(paths.scopeDir);
        ensurePrivateDir(paths.chatDir);
        assertContainedPath(paths.scopeDir, paths.chatDir, { rejectSymlinks: true });
        ensurePrivateDir(paths.inputsDir);
        ensurePrivateDir(paths.workDir);
        ensurePrivateDir(paths.versionsDir);
        assertContainedPath(paths.chatDir, paths.inputsDir, { rejectSymlinks: true });
        assertContainedPath(paths.chatDir, paths.workDir, { rejectSymlinks: true });
        assertContainedPath(paths.chatDir, paths.versionsDir, { rejectSymlinks: true });
        return {
          accountDir: realpathSync.native(paths.accountDir),
          scopeDir: realpathSync.native(paths.scopeDir),
          chatDir: realpathSync.native(paths.chatDir),
          inputsDir: realpathSync.native(paths.inputsDir),
          workDir: realpathSync.native(paths.workDir),
          versionsDir: realpathSync.native(paths.versionsDir),
        };
      },
      catch: (error) => toDirectoryError(error, "Failed to prepare Studio chat directory."),
    });

  const copyAttachmentToInputs = (
    scope: StudioScope,
    chatId: string,
    sourcePath: string,
  ): Effect.Effect<StudioAttachmentRef, StudioDirectoryError> =>
    Effect.gen(function* () {
      if (sourcePath.length === 0 || sourcePath.includes("\0")) {
        return yield* Effect.fail(
          new StudioDirectoryError({
            code: "invalid_attachment",
            message: "Attachment path is invalid.",
          }),
        );
      }

      const sourceInfo = yield* Effect.try({
        try: () => {
          const resolvedSrc = realpathSync.native(sourcePath);
          const stat = lstatSync(resolvedSrc);
          if (!stat.isFile()) {
            throw new StudioDirectoryError({
              code: "invalid_attachment",
              message: "Only regular files can be attached to a Studio chat.",
            });
          }
          if (stat.size > studioMaxFileBytes) {
            throw new StudioDirectoryError({
              code: "too_large",
              message: "Attached files must be 256 MB or smaller.",
            });
          }
          // Never copy files out of Zeke's own managed Studio storage (cross-account defense).
          const studioRootStat = lstatIfExists(config.studioRoot);
          if (studioRootStat !== undefined && studioRootStat.isDirectory()) {
            const studioRootReal = realpathSync.native(config.studioRoot);
            if (isWithinRoot(studioRootReal, resolvedSrc)) {
              throw new StudioDirectoryError({
                code: "containment",
                message: "Managed Studio storage files cannot be re-attached directly.",
              });
            }
          }
          return { resolvedSrc, sizeBytes: stat.size };
        },
        catch: (error) =>
          error instanceof StudioDirectoryError
            ? error
            : new StudioDirectoryError({
                code: "invalid_attachment",
                message: "Could not read the selected attachment file.",
              }),
      });

      const chatPaths = yield* ensureChatDirectories(scope, chatId);

      return yield* Effect.try({
        try: () => {
          const sanitized = sanitizeAttachmentName(path.basename(sourcePath));
          const uniqueName = uniqueInputName(chatPaths.inputsDir, sanitized);
          const dstPath = assertContainedPath(chatPaths.inputsDir, uniqueName, {
            allowNonExistent: true,
            rejectSymlinks: true,
          });
          copyFileCoW(sourceInfo.resolvedSrc, dstPath, 0o600);
          return {
            name: uniqueName,
            relativePath: `inputs/${uniqueName}`,
            mimeType: studioMimeTypeForPath(uniqueName),
            sizeBytes: sourceInfo.sizeBytes,
          } satisfies StudioAttachmentRef;
        },
        catch: (error) => toDirectoryError(error, "Failed to copy attachment into Studio inputs."),
      });
    });

  const trashChatDirectory = (
    scope: StudioScope,
    chatId: string,
  ): Effect.Effect<boolean, StudioDirectoryError> =>
    Effect.gen(function* () {
      const target = yield* Effect.try({
        try: () => {
          const paths = chatPathsOf(scope, chatId);
          const stat = lstatIfExists(paths.chatDir);
          if (stat === undefined) {
            return null;
          }
          if (stat.isSymbolicLink() || !stat.isDirectory()) {
            throw new StudioPathContainmentError({
              reason: "symlink_rejected",
              message: "Refusing to trash non-directory or symlink chat path.",
            });
          }
          return assertContainedPath(paths.scopeDir, paths.chatDir, { rejectSymlinks: true });
        },
        catch: (error) => toDirectoryError(error, "Failed to validate Studio chat folder."),
      });
      if (target === null) {
        return false;
      }
      yield* fileShell.trashItem(target);
      return true;
    });

  const hasAccountDirectories = (accountId: string): Effect.Effect<boolean> =>
    Effect.sync(() => {
      const stat = lstatIfExists(accountDirOf(accountId));
      return stat !== undefined && !stat.isSymbolicLink() && stat.isDirectory();
    });

  const trashAccountDirectories = (
    accountId: string,
  ): Effect.Effect<boolean, StudioDirectoryError> =>
    Effect.gen(function* () {
      const target = yield* Effect.try({
        try: () => {
          const dir = accountDirOf(accountId);
          const stat = lstatIfExists(dir);
          if (stat === undefined) {
            return null;
          }
          if (stat.isSymbolicLink() || !stat.isDirectory()) {
            throw new StudioPathContainmentError({
              reason: "symlink_rejected",
              message: "Refusing to trash non-directory or symlink account path.",
            });
          }
          return assertContainedPath(buildRoot, dir, { rejectSymlinks: true });
        },
        catch: (error) => toDirectoryError(error, "Failed to validate Studio account folder."),
      });
      if (target === null) {
        return false;
      }
      yield* fileShell.trashItem(target);
      return true;
    });

  const service: StudioDirectoriesService = {
    buildServerHash,
    accountDir: accountDirOf,
    scopeDir: scopeDirOf,
    chatPaths: chatPathsOf,
    ensureChatDirectories,
    copyAttachmentToInputs,
    trashChatDirectory,
    hasAccountDirectories,
    trashAccountDirectories,
  };

  return service;
});

export class StudioDirectories extends Context.Service<
  StudioDirectories,
  StudioDirectoriesService
>()("@zeke/desktop/StudioDirectories") {
  static readonly layer = Layer.effect(StudioDirectories, makeStudioDirectories);
}
