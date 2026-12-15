import { Data } from "effect";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
} from "node:fs";
import { copyFile, mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";

/**
 * Strict filesystem containment and APFS copy-on-write helpers for Agentic Studio.
 *
 * Security invariants:
 * - Every path check resolves canonical paths via `realpathSync.native` so
 *   macOS APFS/HFS+ case-folding, `/var` -> `/private/var` aliases, `../`
 *   traversals, and symlinks pointing outside the managed root are caught.
 * - Raw `..` path segments are rejected BEFORE lexical resolution so
 *   `symlink-dir/../sibling.txt` cannot bypass symlink rejection.
 * - Symlinks inside managed chat directories (`work/`, `inputs/`, `.zeke-versions/`)
 *   are rejected by default (`rejectSymlinks = true`), including dangling symlinks.
 * - Agent-writable path checks strictly reject `.zeke-versions/` and `inputs/`.
 */

export const studioMaxFileBytes = 256 * 1024 * 1024;

export class StudioPathContainmentError extends Data.TaggedError("StudioPathContainmentError")<{
  readonly reason:
    | "invalid_id"
    | "invalid_path"
    | "outside_root"
    | "symlink_rejected"
    | "protected_directory"
    | "root_unavailable";
  readonly message: string;
}> {}

export interface StudioChatPaths {
  readonly accountDir: string;
  readonly scopeDir: string;
  readonly chatDir: string;
  readonly inputsDir: string;
  readonly workDir: string;
  readonly versionsDir: string;
}

const safeIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

export const assertSafeIdSegment = (segment: string, label: string): string => {
  if (!safeIdPattern.test(segment) || segment === "." || segment === "..") {
    throw new StudioPathContainmentError({
      reason: "invalid_id",
      message: `Invalid Studio ${label} identifier.`,
    });
  }
  return segment;
};

const errnoCodeOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "code" in error
    ? String((error as { readonly code?: unknown }).code)
    : "";

const isErrno = (error: unknown, code: string): boolean => errnoCodeOf(error) === code;

/** `lstatSync` that returns `undefined` only on `ENOENT` (never follows symlinks). */
export const lstatIfExists = (filePath: string): Stats | undefined => {
  try {
    return lstatSync(filePath);
  } catch (error) {
    if (isErrno(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
};

/** Opens an existing directory without following symlinks and hardens its POSIX mode. */
export const chmodDirNoFollow = (dirPath: string, mode: number): void => {
  if (process.platform === "win32") {
    return;
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(dirPath, flags);
    fchmodSync(fd, mode);
  } catch (error) {
    if (isErrno(error, "ELOOP")) {
      throw new StudioPathContainmentError({
        reason: "symlink_rejected",
        message: "Symlinks are not permitted as managed Studio directories.",
      });
    }
    if (isErrno(error, "ENOTDIR") || isErrno(error, "ENOENT")) {
      throw new StudioPathContainmentError({
        reason: "invalid_path",
        message: "Managed Studio directory is missing or not a directory.",
      });
    }
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
};

/**
 * Opens an existing regular file without following a leaf symlink (`O_NOFOLLOW`),
 * returning the file descriptor and verified `fstatSync` metadata.
 */
export const openFileNoFollow = (
  filePath: string,
): { readonly fd: number; readonly stat: Stats } => {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(filePath, flags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new StudioPathContainmentError({
        reason: "invalid_path",
        message: "Expected a regular file.",
      });
    }
    return { fd, stat };
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // Already closed or invalid.
    }
    throw error;
  }
};

const isCaseInsensitiveFs = process.platform === "darwin" || process.platform === "win32";

const normalizeForCompare = (p: string): string => (isCaseInsensitiveFs ? p.toLowerCase() : p);

export const isWithinRoot = (rootReal: string, candidateReal: string): boolean => {
  const r = normalizeForCompare(rootReal);
  const c = normalizeForCompare(candidateReal);
  if (c === r) {
    return true;
  }
  const prefix = r.endsWith(path.sep) ? r : `${r}${path.sep}`;
  return c.startsWith(prefix);
};

const hasTraversalSegment = (rawPath: string): boolean =>
  rawPath.split(/[\\/]/).some((segment) => segment === "..");

export interface ContainedPathOptions {
  /** Allow the final leaf (and intermediate non-existent directories) not to exist yet. */
  readonly allowNonExistent?: boolean;
  /** Disallow any symlink along the path relative to `rootDir` (default `true`). */
  readonly rejectSymlinks?: boolean;
}

/**
 * Resolves `targetPath` relative to `rootDir` (if relative) or directly (if absolute)
 * and proves with `realpathSync.native` that it stays strictly inside `rootDir`.
 */
export const assertContainedPath = (
  rootDir: string,
  targetPath: string,
  options?: ContainedPathOptions,
): string => {
  const allowNonExistent = options?.allowNonExistent ?? false;
  const rejectSymlinks = options?.rejectSymlinks ?? true;

  if (targetPath.length === 0 || targetPath.includes("\0") || rootDir.includes("\0")) {
    throw new StudioPathContainmentError({
      reason: "invalid_path",
      message: "Path cannot be empty or contain NUL bytes.",
    });
  }

  // Reject raw Windows-style separators on POSIX so `a\..\b` cannot confuse parsers.
  if (process.platform !== "win32" && targetPath.includes("\\")) {
    throw new StudioPathContainmentError({
      reason: "invalid_path",
      message: "Backslashes are not permitted in Studio paths.",
    });
  }

  // Reject raw `..` segments before `path.resolve` collapses a symlink component.
  if (hasTraversalSegment(targetPath)) {
    throw new StudioPathContainmentError({
      reason: "outside_root",
      message: "Path traversal segments are not permitted.",
    });
  }

  const rootRaw = path.resolve(rootDir);
  let rootReal: string;
  try {
    rootReal = realpathSync.native(rootRaw);
    if (!lstatSync(rootReal).isDirectory()) {
      throw new StudioPathContainmentError({
        reason: "root_unavailable",
        message: "Managed Studio root is not a directory.",
      });
    }
  } catch (error) {
    if (error instanceof StudioPathContainmentError) {
      throw error;
    }
    throw new StudioPathContainmentError({
      reason: "root_unavailable",
      message: "Managed Studio root directory is unavailable.",
    });
  }

  let relFromRoot: string;
  if (path.isAbsolute(targetPath)) {
    const candidate = path.resolve(targetPath);
    if (isWithinRoot(rootReal, candidate)) {
      relFromRoot = path.relative(rootReal, candidate);
    } else if (isWithinRoot(rootRaw, candidate)) {
      relFromRoot = path.relative(rootRaw, candidate);
    } else {
      // Handle macOS `/var` <-> `/private/var` alias when rootDir was already canonicalized.
      let parentCanonical: string | null = null;
      try {
        parentCanonical = realpathSync.native(path.dirname(candidate));
      } catch {
        parentCanonical = null;
      }
      if (parentCanonical !== null && isWithinRoot(rootReal, parentCanonical)) {
        const leaf = path.basename(candidate);
        const relParent = path.relative(rootReal, parentCanonical);
        relFromRoot = relParent.length > 0 ? path.join(relParent, leaf) : leaf;
      } else {
        throw new StudioPathContainmentError({
          reason: "outside_root",
          message: "Path escapes the managed Studio directory.",
        });
      }
    }
  } else {
    const candidate = path.resolve(rootReal, targetPath);
    relFromRoot = path.relative(rootReal, candidate);
  }

  if (
    relFromRoot === ".." ||
    relFromRoot.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relFromRoot)
  ) {
    throw new StudioPathContainmentError({
      reason: "outside_root",
      message: "Path escapes the managed Studio directory.",
    });
  }

  if (relFromRoot === "") {
    return rootReal;
  }

  const segments = relFromRoot.split(path.sep).filter((s) => s.length > 0);
  let cursor = rootReal;
  let existingPrefixEnded = false;

  for (const seg of segments) {
    if (seg === "." || seg === "..") {
      throw new StudioPathContainmentError({
        reason: "outside_root",
        message: "Path traversal segments are not permitted.",
      });
    }
    const next = path.join(cursor, seg);
    if (existingPrefixEnded) {
      cursor = next;
      continue;
    }

    const stat = lstatIfExists(next);
    if (stat === undefined) {
      if (allowNonExistent) {
        existingPrefixEnded = true;
        cursor = next;
        continue;
      }
      throw new StudioPathContainmentError({
        reason: "invalid_path",
        message: "Target path does not exist or cannot be inspected.",
      });
    }

    if (stat.isSymbolicLink()) {
      if (rejectSymlinks) {
        throw new StudioPathContainmentError({
          reason: "symlink_rejected",
          message: "Symlinks are not permitted inside managed Studio directories.",
        });
      }
      let resolved: string;
      try {
        resolved = realpathSync.native(next);
      } catch {
        throw new StudioPathContainmentError({
          reason: "symlink_rejected",
          message: "Dangling or unreadable symlink rejected.",
        });
      }
      if (!isWithinRoot(rootReal, resolved)) {
        throw new StudioPathContainmentError({
          reason: "outside_root",
          message: "Symlink resolves outside the managed Studio directory.",
        });
      }
      cursor = resolved;
      continue;
    }

    let resolved: string;
    try {
      resolved = realpathSync.native(next);
    } catch {
      throw new StudioPathContainmentError({
        reason: "invalid_path",
        message: "Path could not be canonicalized.",
      });
    }
    if (!isWithinRoot(rootReal, resolved)) {
      throw new StudioPathContainmentError({
        reason: "outside_root",
        message: "Canonical path escapes the managed Studio directory.",
      });
    }
    cursor = resolved;
  }

  return cursor;
};

const tryRealpath = (p: string): string | null => {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
};

/**
 * Proves that an agent-writable path lands strictly inside `chatPaths.workDir`
 * and explicitly refuses writes targeting `.zeke-versions/` or `inputs/`.
 */
export const assertAgentWritableWorkPath = (
  chatPaths: StudioChatPaths,
  targetPath: string,
  options?: { readonly allowNonExistent?: boolean },
): string => {
  if (targetPath.length === 0 || targetPath.includes("\0")) {
    throw new StudioPathContainmentError({
      reason: "invalid_path",
      message: "Path cannot be empty or contain NUL bytes.",
    });
  }
  if (process.platform !== "win32" && targetPath.includes("\\")) {
    throw new StudioPathContainmentError({
      reason: "invalid_path",
      message: "Backslashes are not permitted in Studio paths.",
    });
  }

  const chatRaw = path.resolve(chatPaths.chatDir);
  const workRaw = path.resolve(chatPaths.workDir);
  const inputsRaw = path.resolve(chatPaths.inputsDir);
  const versionsRaw = path.resolve(chatPaths.versionsDir);

  const chatReal = tryRealpath(chatRaw);
  const workReal = tryRealpath(workRaw);
  if (chatReal === null || workReal === null) {
    throw new StudioPathContainmentError({
      reason: "root_unavailable",
      message: "Managed Studio chat work directory is unavailable.",
    });
  }
  const inputsReal = tryRealpath(inputsRaw);
  const versionsReal = tryRealpath(versionsRaw);

  const resolvedRaw = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(workReal, targetPath);

  if (
    isWithinRoot(inputsRaw, resolvedRaw) ||
    (inputsReal !== null && isWithinRoot(inputsReal, resolvedRaw)) ||
    isWithinRoot(versionsRaw, resolvedRaw) ||
    (versionsReal !== null && isWithinRoot(versionsReal, resolvedRaw))
  ) {
    throw new StudioPathContainmentError({
      reason: "protected_directory",
      message: "Agents cannot write into inputs/ or .zeke-versions/.",
    });
  }

  const relFromChat = isWithinRoot(chatReal, resolvedRaw)
    ? path.relative(chatReal, resolvedRaw)
    : path.relative(chatRaw, resolvedRaw);
  const relNorm = normalizeForCompare(relFromChat);
  if (
    relNorm === ".zeke-versions" ||
    relNorm.startsWith(`.zeke-versions${path.sep}`) ||
    relNorm === "inputs" ||
    relNorm.startsWith(`inputs${path.sep}`)
  ) {
    throw new StudioPathContainmentError({
      reason: "protected_directory",
      message: "Agents cannot write into inputs/ or .zeke-versions/.",
    });
  }

  const verified = assertContainedPath(chatPaths.workDir, targetPath, {
    allowNonExistent: options?.allowNonExistent ?? false,
    rejectSymlinks: true,
  });

  if (normalizeForCompare(verified) === normalizeForCompare(workReal)) {
    throw new StudioPathContainmentError({
      reason: "invalid_path",
      message: "Target must name a file inside work/, not the work/ root itself.",
    });
  }
  return verified;
};

const fallbackCopyErrors = new Set(["EXDEV", "ENOTSUP", "EOPNOTSUPP", "EINVAL", "ENOSYS"]);

/**
 * Atomically copies `srcPath` to `dstPath` using APFS copy-on-write
 * (`COPYFILE_FICLONE`) when supported by the filesystem, falling back to a
 * standard copy across devices/filesystems that do not support clones.
 */
export const copyFileCoW = (srcPath: string, dstPath: string, mode = 0o600): void => {
  const dir = path.dirname(dstPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.tmp-${randomUUID()}`);
  try {
    try {
      copyFileSync(srcPath, tmpPath, constants.COPYFILE_FICLONE);
    } catch (error) {
      if (!fallbackCopyErrors.has(errnoCodeOf(error))) {
        throw error;
      }
      copyFileSync(srcPath, tmpPath);
    }
    if (process.platform !== "win32") {
      const { fd } = openFileNoFollow(tmpPath);
      try {
        fchmodSync(fd, mode);
      } finally {
        closeSync(fd);
      }
    }
    renameSync(tmpPath, dstPath);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failures.
    }
    throw error;
  }
};

/**
 * Asynchronous off-main-thread APFS copy-on-write (`COPYFILE_FICLONE`) copy
 * running on Node's libuv thread pool so large file snapshots and exports
 * never block Electron's main event loop.
 */
export const copyFileCoWAsync = async (
  srcPath: string,
  dstPath: string,
  mode = 0o600,
): Promise<void> => {
  const dir = path.dirname(dstPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.tmp-${randomUUID()}`);
  try {
    try {
      await copyFile(srcPath, tmpPath, constants.COPYFILE_FICLONE);
    } catch (error) {
      if (!fallbackCopyErrors.has(errnoCodeOf(error))) {
        throw error;
      }
      await copyFile(srcPath, tmpPath);
    }
    if (process.platform !== "win32") {
      const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
      const handle = await open(tmpPath, flags);
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) {
          throw new StudioPathContainmentError({
            reason: "invalid_path",
            message: "Expected a regular file.",
          });
        }
        await handle.chmod(mode);
      } finally {
        await handle.close();
      }
    }
    await rename(tmpPath, dstPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
};

/**
 * Resolves an attachment `relativePath` (`inputs/<name>`) strictly inside
 * `inputsDir`, verifying it is an existing regular non-symlink file.
 */
export const resolveContainedInputAttachment = (
  inputsDir: string,
  relativePath: string,
): string | null => {
  if (!relativePath.startsWith("inputs/")) {
    return null;
  }
  const relInsideInputs = relativePath.slice("inputs/".length);
  if (relInsideInputs.length === 0 || path.isAbsolute(relInsideInputs)) {
    return null;
  }
  try {
    const verified = assertContainedPath(inputsDir, relInsideInputs, {
      rejectSymlinks: true,
    });
    const stat = lstatIfExists(verified);
    if (stat === undefined || !stat.isFile()) {
      return null;
    }
    return verified;
  } catch {
    return null;
  }
};

/**
 * Verifies that every attachment ref submitted with `startRun` points to an
 * existing regular file strictly contained inside the chat's `inputs/` folder.
 */
export const areRunAttachmentsContainedInInputs = (
  inputsDir: string,
  attachments: ReadonlyArray<{ readonly relativePath: string }>,
): boolean =>
  attachments.every((att) => resolveContainedInputAttachment(inputsDir, att.relativePath) !== null);
