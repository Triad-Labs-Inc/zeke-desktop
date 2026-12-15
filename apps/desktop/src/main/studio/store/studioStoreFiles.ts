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
  type Stats,
} from "node:fs";
import path from "node:path";
import { StudioStoreIOError } from "./studioStoreErrors.ts";

/**
 * File-system layout and permission guards for authoritative local Studio
 * databases: `<userData>/<serverFolder>/studio/<scopeHash>.sqlite`.
 *
 * Strictly isolated from `<userData>/<serverFolder>/cache/` so disposable
 * cache sweeps and `Cache.forgetAccount` can never touch Studio history.
 */

export const studioFolderName = "studio";

const sideFileSuffixes = ["", "-wal", "-shm", "-journal"] as const;

/**
 * Deterministic 32-hex-char scope hash per `(accountId, workspaceId)`.
 * Uses JSON array encoding so ids containing delimiters never collide.
 */
export const studioScopeHash = (accountId: string, workspaceId: string): string =>
  createHash("sha256")
    .update(JSON.stringify([accountId, workspaceId]))
    .digest("hex")
    .slice(0, 32);

export const studioDbFileName = (scope: StudioScope): string =>
  `${studioScopeHash(scope.accountId, scope.workspaceId)}.sqlite`;

export const studioDbPath = (storageRoot: string, scope: StudioScope): string =>
  path.join(storageRoot, studioFolderName, studioDbFileName(scope));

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
