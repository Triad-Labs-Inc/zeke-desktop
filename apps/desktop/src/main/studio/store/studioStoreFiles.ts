import type { StudioScope } from "@zeke/shared";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  type Stats,
  unlinkSync,
} from "node:fs";
import path from "node:path";
import { StudioStoreIOError } from "./studioStoreErrors.ts";

/**
 * File-system layout and permission guards for authoritative local Studio
 * databases: `<userData>/<serverFolder>/studio/<accountHash>-<scopeHash>.sqlite`.
 *
 * Strictly isolated from `<userData>/<serverFolder>/cache/` so disposable
 * cache sweeps and `Cache.forgetAccount` can never touch Studio history.
 * Prefixing each file with `<accountHash>-` lets explicit account removal
 * delete every SQLite database and `-wal`/`-shm`/`-journal` sidecar for one
 * account (even for workspaces never opened in the current session) without
 * touching other accounts.
 */

export const studioFolderName = "studio";

/** Beside the databases' own folder, so that whatever empties that one leaves the copies. */
export const studioBackupsFolder = (storageRoot: string): string =>
  path.join(storageRoot, "studio-backups");

const sideFileSuffixes = ["", "-wal", "-shm", "-journal"] as const;

/**
 * Deterministic 16-hex-char account prefix used to partition Studio SQLite
 * database files by account so explicit account removal leaves zero residuals.
 */
export const studioAccountHash = (accountId: string): string =>
  createHash("sha256").update(`account\0${accountId}`).digest("hex").slice(0, 16);

export const studioAccountDbPrefix = (accountId: string): string =>
  `${studioAccountHash(accountId)}-`;

/**
 * Deterministic 32-hex-char scope hash per `(accountId, workspaceId)`.
 * Uses JSON array encoding so ids containing delimiters never collide.
 */
export const studioScopeHash = (accountId: string, workspaceId: string): string =>
  createHash("sha256")
    .update(JSON.stringify([accountId, workspaceId]))
    .digest("hex")
    .slice(0, 32);

export const legacyStudioDbFileName = (scope: StudioScope): string =>
  `${studioScopeHash(scope.accountId, scope.workspaceId)}.sqlite`;

export const studioDbFileName = (scope: StudioScope): string =>
  `${studioAccountDbPrefix(scope.accountId)}${studioScopeHash(scope.accountId, scope.workspaceId)}.sqlite`;

export const studioDbPath = (storageRoot: string, scope: StudioScope): string =>
  path.join(storageRoot, studioFolderName, studioDbFileName(scope));

/**
 * The search index beside a database (`studioThreadSearchIndex.ts`). Its name
 * begins as the database's does, so removing an account removes it too.
 */
export const studioSearchFilePath = (dbPath: string): string =>
  dbPath.replace(/\.sqlite$/, ".search.sqlite");

/** Deletes a search index with its side files, or whatever else is in its place. */
export const deleteStudioSearchFile = (filePath: string): void =>
  withStoreIO(filePath, "delete_search_file", () => {
    for (const suffix of sideFileSuffixes) {
      if (lstatIfExists(filePath + suffix) !== undefined) unlinkSync(filePath + suffix);
    }
  });

/** Makes sure a search index is an owner-only regular file, and answers whether it was there. */
export const prepareStudioSearchFile = (filePath: string): boolean =>
  withStoreIO(filePath, "prepare_search_file", () => {
    if (assertRegularFileOrMissing(filePath, filePath, "prepare_search_file") === undefined) {
      closeSync(openSync(filePath, "wx", 0o600));
      return false;
    }
    chmodNoFollow(filePath, 0o600, "file", filePath, "prepare_search_file");
    return true;
  });

const errorCodeOf = (error: unknown): string | undefined => {
  if (typeof error === "object" && error !== null && "code" in error) {
    const { code } = error;
    if (typeof code === "string" && /^E[A-Z0-9]{1,15}$/.test(code)) {
      return code;
    }
  }
  return undefined;
};

const withStoreIO = <A>(dbPath: string, operation: string, work: () => A): A => {
  try {
    return work();
  } catch (error) {
    if (error instanceof StudioStoreIOError) {
      throw error;
    }
    const code = errorCodeOf(error);
    throw new StudioStoreIOError({
      dbPath,
      operation,
      ...(code !== undefined ? { code } : {}),
    });
  }
};

/**
 * Calls `lstatSync` directly without `existsSync`, so dangling symlinks are
 * detected rather than treated as missing paths.
 */
const lstatIfExists = (targetPath: string): Stats | undefined => {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
};

const assertRegularFileOrMissing = (
  targetPath: string,
  dbPath: string,
  operation: string,
): Stats | undefined => {
  const stat = lstatIfExists(targetPath);
  if (stat === undefined) {
    return undefined;
  }
  if (stat.isSymbolicLink()) {
    throw new StudioStoreIOError({ dbPath, operation, code: "ELOOP" });
  }
  if (!stat.isFile()) {
    throw new StudioStoreIOError({
      dbPath,
      operation,
      code: stat.isDirectory() ? "EISDIR" : "EINVAL",
    });
  }
  return stat;
};

/** Opens without following symlinks (`O_NOFOLLOW`), validates kind via `fstatSync`, and applies mode. */
const chmodNoFollow = (
  targetPath: string,
  mode: number,
  expected: "directory" | "file",
  dbPath: string,
  operation: string,
): void => {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(targetPath, flags);
  try {
    const stat = fstatSync(fd);
    if (expected === "directory" && !stat.isDirectory()) {
      throw new StudioStoreIOError({ dbPath, operation, code: "ENOTDIR" });
    }
    if (expected === "file" && !stat.isFile()) {
      throw new StudioStoreIOError({
        dbPath,
        operation,
        code: stat.isDirectory() ? "EISDIR" : "EINVAL",
      });
    }
    fchmodSync(fd, mode);
  } finally {
    closeSync(fd);
  }
};

/**
 * Ensures `<storageRoot>/studio` exists with mode `0700` and the scoped
 * `.sqlite` file exists with mode `0600` (along with any SQLite side files).
 * Refuses symlinks (including dangling symlinks) and non-regular files.
 */
export const prepareStudioDbFile = (
  storageRoot: string,
  scope: StudioScope,
): { readonly dbPath: string; readonly existingSize: number } => {
  const folder = path.join(storageRoot, studioFolderName);
  const dbPath = path.join(folder, studioDbFileName(scope));
  return withStoreIO(dbPath, "prepare_file", () => {
    const folderStat = lstatIfExists(folder);
    if (folderStat !== undefined) {
      if (folderStat.isSymbolicLink()) {
        throw new StudioStoreIOError({ dbPath, operation: "prepare_folder", code: "ELOOP" });
      }
      if (!folderStat.isDirectory()) {
        throw new StudioStoreIOError({ dbPath, operation: "prepare_folder", code: "ENOTDIR" });
      }
    } else {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
    }
    chmodNoFollow(folder, 0o700, "directory", dbPath, "prepare_folder");

    // Migrate legacy `<scopeHash>.sqlite*` files created before account-prefixed filenames
    // so existing Studio history remains reachable and cleanly owned by `accountId`.
    // Move sidecars (`-wal`, `-journal`, `-shm`) BEFORE the main `.sqlite` file with rollback
    // so a crash or mid-migration error never orphans uncheckpointed WAL/journal frames.
    const legacyDbPath = path.join(folder, legacyStudioDbFileName(scope));
    const legacyMainStat = assertRegularFileOrMissing(legacyDbPath, dbPath, "migrate_legacy_db");
    const targetMainStat = assertRegularFileOrMissing(dbPath, dbPath, "prepare_side_file");
    if (legacyMainStat !== undefined && targetMainStat === undefined) {
      const sidecarOrder = ["-wal", "-journal", "-shm"] as const;
      const sidecarsToMove: Array<string> = [];
      for (const suffix of sidecarOrder) {
        const legacySide = assertRegularFileOrMissing(
          legacyDbPath + suffix,
          dbPath,
          "migrate_legacy_side_file",
        );
        const targetSide = assertRegularFileOrMissing(dbPath + suffix, dbPath, "prepare_side_file");
        if (legacySide !== undefined) {
          if (targetSide !== undefined) {
            throw new StudioStoreIOError({
              dbPath,
              operation: "migrate_legacy_side_file",
              code: "EEXIST",
            });
          }
          sidecarsToMove.push(suffix);
        }
      }
      const movedSuffixes: Array<string> = [];
      try {
        for (const suffix of sidecarsToMove) {
          renameSync(legacyDbPath + suffix, dbPath + suffix);
          movedSuffixes.push(suffix);
        }
        renameSync(legacyDbPath, dbPath);
      } catch (error) {
        for (let i = movedSuffixes.length - 1; i >= 0; i -= 1) {
          const suffix = movedSuffixes[i]!;
          try {
            renameSync(dbPath + suffix, legacyDbPath + suffix);
          } catch {
            // Best-effort rollback of moved sidecars.
          }
        }
        throw error;
      }
    }

    // Validate all side-file paths BEFORE creating `dbPath` so a dangling
    // symlink at `-wal`/`-shm`/`-journal` leaves no 0-byte `.sqlite` behind.
    let dbStat: Stats | undefined;
    const existingFiles: Array<string> = [];
    for (const suffix of sideFileSuffixes) {
      const candidate = dbPath + suffix;
      const stat = assertRegularFileOrMissing(candidate, dbPath, "prepare_side_file");
      if (suffix === "") {
        dbStat = stat;
      }
      if (stat !== undefined) {
        existingFiles.push(candidate);
      }
    }

    if (dbStat === undefined) {
      try {
        // `wx` guarantees exclusive creation with mode `0600` before SQLite opens it.
        const fd = openSync(dbPath, "wx", 0o600);
        try {
          fchmodSync(fd, 0o600);
        } finally {
          closeSync(fd);
        }
      } catch (error) {
        if (errorCodeOf(error) !== "EEXIST") {
          throw error;
        }
        dbStat = assertRegularFileOrMissing(dbPath, dbPath, "prepare_file");
        if (dbStat !== undefined) {
          existingFiles.push(dbPath);
        }
      }
    }

    for (const candidate of existingFiles) {
      chmodNoFollow(candidate, 0o600, "file", dbPath, "prepare_side_file");
    }

    return { dbPath, existingSize: dbStat?.size ?? 0 };
  });
};

/**
 * Re-applies `0600` permissions to the DB file and any SQLite side files
 * created after open, refusing symlinks (including dangling ones).
 */
export const tightenStudioSideFiles = (dbPath: string): void =>
  withStoreIO(dbPath, "tighten_side_file", () => {
    for (const suffix of sideFileSuffixes) {
      const candidate = dbPath + suffix;
      const stat = assertRegularFileOrMissing(candidate, dbPath, "tighten_side_file");
      if (stat !== undefined) {
        chmodNoFollow(candidate, 0o600, "file", dbPath, "tighten_side_file");
      }
    }
  });

const listAccountStudioDbEntries = (
  storageRoot: string,
  accountId: string,
  knownWorkspaceIds?: ReadonlyArray<string>,
  knownScopeHashes?: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  if (accountId.trim().length === 0 || accountId.includes("\0")) {
    return [];
  }
  const folder = path.join(storageRoot, studioFolderName);
  const folderStat = lstatIfExists(folder);
  if (folderStat === undefined || folderStat.isSymbolicLink() || !folderStat.isDirectory()) {
    return [];
  }
  const prefix = studioAccountDbPrefix(accountId);
  const legacyExactNames = new Set<string>();
  if (knownWorkspaceIds !== undefined) {
    for (const workspaceId of knownWorkspaceIds) {
      const legacyBase = legacyStudioDbFileName({ accountId, workspaceId });
      for (const suffix of sideFileSuffixes) {
        legacyExactNames.add(`${legacyBase}${suffix}`);
      }
    }
  }
  if (knownScopeHashes !== undefined) {
    for (const scopeHash of knownScopeHashes) {
      if (!/^[0-9a-f]{32}$/.test(scopeHash)) {
        continue;
      }
      for (const suffix of sideFileSuffixes) {
        legacyExactNames.add(`${scopeHash}.sqlite${suffix}`);
      }
    }
  }
  const matches: Array<string> = [];
  for (const name of readdirSync(folder)) {
    if (!name.startsWith(prefix) && !legacyExactNames.has(name)) {
      continue;
    }
    matches.push(path.join(folder, name));
  }
  return matches;
};

/**
 * Returns `true` when any Studio SQLite database or sidecar file exists on disk
 * for `accountId` under `<storageRoot>/studio/` (including legacy unprefixed
 * scope DBs matched via `knownWorkspaceIds` or durable `knownScopeHashes`).
 */
export const hasStudioAccountDbFiles = (
  storageRoot: string,
  accountId: string,
  knownWorkspaceIds?: ReadonlyArray<string>,
  knownScopeHashes?: ReadonlyArray<string>,
): boolean => {
  try {
    return (
      listAccountStudioDbEntries(storageRoot, accountId, knownWorkspaceIds, knownScopeHashes)
        .length > 0
    );
  } catch {
    return false;
  }
};

/**
 * Removes every Studio SQLite database and `-wal`/`-shm`/`-journal` sidecar
 * belonging to `accountId` under `<storageRoot>/studio/`, leaving all other
 * accounts untouched. Caller MUST close open databases for `accountId` first.
 */
export const deleteStudioAccountDbFiles = (
  storageRoot: string,
  accountId: string,
  knownWorkspaceIds?: ReadonlyArray<string>,
  knownScopeHashes?: ReadonlyArray<string>,
): number => {
  const folder = path.join(storageRoot, studioFolderName);
  return withStoreIO(folder, "delete_account_dbs", () => {
    const folderStat = lstatIfExists(folder);
    if (folderStat === undefined) {
      return 0;
    }
    if (folderStat.isSymbolicLink()) {
      throw new StudioStoreIOError({
        dbPath: folder,
        operation: "delete_account_dbs",
        code: "ELOOP",
      });
    }
    if (!folderStat.isDirectory()) {
      throw new StudioStoreIOError({
        dbPath: folder,
        operation: "delete_account_dbs",
        code: "ENOTDIR",
      });
    }
    const entries = listAccountStudioDbEntries(
      storageRoot,
      accountId,
      knownWorkspaceIds,
      knownScopeHashes,
    );
    let deleted = 0;
    for (const candidate of entries) {
      const stat = lstatIfExists(candidate);
      if (stat === undefined) {
        continue;
      }
      if (stat.isSymbolicLink() || stat.isFile()) {
        try {
          unlinkSync(candidate);
          deleted += 1;
        } catch (error) {
          if (errorCodeOf(error) !== "ENOENT") {
            throw error;
          }
        }
      }
    }
    return deleted;
  });
};
