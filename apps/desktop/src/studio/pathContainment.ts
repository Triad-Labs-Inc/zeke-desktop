import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";

/**
 * Shared symlink-safe path containment primitives for Electron main and the
 * Studio runner.
 *
 * Plain Node/TypeScript with zero Electron, Effect, or `node:sqlite` imports
 * so main and runner enforce the exact same security policy without drift.
 *
 * Security invariants:
 * - Never collapses `..` lexically before checking symlinks on disk (defeats
 *   `symlink-dir/../escape` POSIX VFS traversal attacks).
 * - Walks path segments component-by-component via `lstatSync` + `readlinkSync`
 *   (bounded by POSIX `SYMLOOP_MAX = 40`), resolving dangling symlinks too.
 * - Splits case sensitivity by security direction: ALLOW containment checks
 *   (`isWithinDirectory`) use exact case on POSIX (preventing bypasses on
 *   case-sensitive APFS volumes while still working on case-insensitive APFS
 *   because existing segments pass through `realpathSync.native`), while DENY
 *   checks (`isWithinDirectoryCaseInsensitive` / `foldPathSegment`) case-fold
 *   on `darwin`/`win32` so nonexistent lazy roots fail closed.
 * - Fails closed on NUL bytes, empty paths, symlink loops, missing roots, and
 *   stat errors.
 */

export type StudioPathContainmentErrorReason =
  "invalid_id" | "invalid_path" | "outside_root" | "symlink_rejected" | "root_unavailable";

export class StudioPathContainmentError extends Error {
  readonly _tag = "StudioPathContainmentError";
  readonly reason: StudioPathContainmentErrorReason;

  constructor(params: {
    readonly reason: StudioPathContainmentErrorReason;
    readonly message: string;
  }) {
    super(params.message);
    this.name = "StudioPathContainmentError";
    this.reason = params.reason;
  }
}

export interface WalkedPathResult {
  readonly ok: true;
  readonly resolvedPath: string;
  readonly exists: boolean;
  readonly sawSymlink: boolean;
  readonly danglingSymlink: boolean;
}

export interface WalkedPathError {
  readonly ok: false;
  readonly reason:
    "invalid_target_path" | "work_dir_unavailable" | "symlink_loop_or_unreadable" | "stat_failed";
}

export interface ContainedPathOptions {
  /** Allow the final leaf (and intermediate non-existent directories) not to exist yet. */
  readonly allowNonExistent?: boolean;
  /** Disallow any symlink along the path relative to `rootDir` (default `true`). */
  readonly rejectSymlinks?: boolean;
}

const maxSymlinkHops = 40;
const isWindows = process.platform === "win32";
const isCaseInsensitivePlatform = process.platform === "darwin" || isWindows;
const macOsRootAliases = ["/var", "/tmp", "/etc"] as const;

const foldPathSegment = (value: string): string =>
  isCaseInsensitivePlatform ? value.toLowerCase() : value;

const isRelativeInside = (rel: string): boolean =>
  rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));

/**
 * Containment check for ALLOW decisions: exact case on POSIX (`darwin`/`linux`),
 * case-folded only on Windows.
 */
export const isWithinDirectory = (rootDir: string, candidate: string): boolean =>
  isRelativeInside(
    path.relative(
      isWindows ? rootDir.toLowerCase() : rootDir,
      isWindows ? candidate.toLowerCase() : candidate,
    ),
  );

/**
 * Containment check for DENY decisions (read-only roots, managed storage
 * refusals): case-folds on `darwin`/`win32` so nonexistent lazy roots fail
 * closed on case-insensitive APFS/NTFS volumes.
 */
export const isWithinDirectoryCaseInsensitive = (rootDir: string, candidate: string): boolean =>
  isRelativeInside(path.relative(foldPathSegment(rootDir), foldPathSegment(candidate)));

/** Splits raw paths on host-platform separators so POSIX treats `\` as a filename character. */
const splitPathSegments = (raw: string): Array<string> =>
  raw
    .split(isWindows ? /[\\/]+/ : /\/+/)
    .filter((segment) => segment.length > 0 && segment !== ".");

const isEnoent = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

const isMissingErrno = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  return error.code === "ENOENT" || error.code === "ENOTDIR";
};

/** Resolves an existing directory to its real canonical path, or `null` if unavailable. */
export const resolveExistingDirectory = (dir: string): string | null => {
  if (dir.trim().length === 0 || dir.includes("\0")) {
    return null;
  }
  try {
    const canonical = realpathSync.native(path.resolve(dir));
    return lstatSync(canonical).isDirectory() ? canonical : null;
  } catch {
    return null;
  }
};

/**
 * Canonicalizes a path even if its leaf segments do not exist yet (e.g. lazy
 * `imports/` or `library/` under macOS `/var -> /private/var`). Preserves raw
 * whitespace in filenames and fails closed (`null`) on dangling symlinks,
 * `ENOTDIR`, any non-`ENOENT` error, or unresolvable roots.
 */
export const canonicalizePathWithMissingTail = (rawPath: string): string | null => {
  if (rawPath.trim().length === 0 || rawPath.includes("\0")) {
    return null;
  }
  const resolved = path.resolve(rawPath);
  const tail: Array<string> = [];
  let current = resolved;
  while (true) {
    try {
      const canonical = realpathSync.native(current);
      return tail.length > 0 ? path.join(canonical, ...tail) : canonical;
    } catch (error) {
      if (!isEnoent(error)) {
        return null;
      }
      // Verify `current` truly does not exist rather than being a dangling symlink.
      try {
        lstatSync(current);
        return null;
      } catch (lstatError) {
        if (!isEnoent(lstatError)) {
          return null;
        }
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return null;
      }
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
};

/**
 * Collects exact non-dangling symlink paths along `dir`'s own ancestor chain
 * (plus macOS root OS symlinks such as `/var -> /private/var` when they are
 * ancestors of `canonicalDir`). Only these exact paths are exempted from
 * triggering `sawSymlink` when absolute paths are checked.
 */
export const collectAllowedAncestorSymlinks = (
  dir: string,
  canonicalDir: string,
): ReadonlySet<string> => {
  const allowed = new Set<string>();
  const resolved = path.resolve(dir);
  const root = path.parse(resolved).root;
  const segments = splitPathSegments(resolved.slice(root.length));
  let currentDir = root;

  for (const segment of segments) {
    const candidate = path.join(currentDir, segment);
    try {
      const stat = lstatSync(candidate);
      const real = realpathSync.native(candidate);
      if (stat.isSymbolicLink()) {
        allowed.add(candidate);
      }
      currentDir = real;
    } catch {
      break;
    }
  }

  if (process.platform === "darwin") {
    for (const alias of macOsRootAliases) {
      try {
        const stat = lstatSync(alias);
        if (stat.isSymbolicLink()) {
          const real = realpathSync.native(alias);
          if (isWithinDirectory(real, canonicalDir)) {
            allowed.add(alias);
          }
        }
      } catch {
        // Ignore unavailable OS aliases.
      }
    }
  }

  return allowed;
};

/**
 * Resolves `targetPath` relative to `baseDir` component-by-component following
 * POSIX VFS semantics: every existing segment is checked with `lstatSync`, and
 * symlinks (including dangling ones) are expanded with `readlinkSync` BEFORE
 * any subsequent `..` segment is evaluated.
 */
export const walkPathResolvingSymlinks = (
  baseDir: string,
  targetPath: string,
  allowedAncestorSymlinks?: ReadonlySet<string>,
): WalkedPathResult | WalkedPathError => {
  if (targetPath.trim().length === 0 || targetPath.includes("\0") || baseDir.includes("\0")) {
    return { ok: false, reason: "invalid_target_path" };
  }

  const canonicalBase = resolveExistingDirectory(baseDir);
  if (canonicalBase === null) {
    return { ok: false, reason: "work_dir_unavailable" };
  }

  let currentDir: string;
  const queue: Array<string> = [];
  if (path.isAbsolute(targetPath)) {
    currentDir = path.parse(targetPath).root;
    queue.push(...splitPathSegments(targetPath.slice(currentDir.length)));
  } else {
    currentDir = canonicalBase;
    queue.push(...splitPathSegments(targetPath));
  }

  const missingTail: Array<string> = [];
  let sawSymlink = false;
  let danglingSymlink = false;
  let symlinkHops = 0;

  while (queue.length > 0) {
    const segment = queue.shift();
    if (segment === undefined || segment === "" || segment === ".") {
      continue;
    }

    if (segment === "..") {
      if (missingTail.length > 0) {
        missingTail.pop();
      } else {
        currentDir = path.dirname(currentDir);
      }
      continue;
    }

    if (missingTail.length > 0) {
      missingTail.push(segment);
      continue;
    }

    const nextCandidate = path.join(currentDir, segment);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(nextCandidate);
    } catch (error) {
      if (isMissingErrno(error)) {
        missingTail.push(segment);
        continue;
      }
      return { ok: false, reason: "stat_failed" };
    }

    if (stat.isSymbolicLink()) {
      symlinkHops += 1;
      if (symlinkHops > maxSymlinkHops) {
        return { ok: false, reason: "symlink_loop_or_unreadable" };
      }

      let linkTarget: string;
      try {
        linkTarget = readlinkSync(nextCandidate);
      } catch {
        return { ok: false, reason: "symlink_loop_or_unreadable" };
      }

      let isDangling = false;
      try {
        realpathSync.native(nextCandidate);
      } catch (error) {
        if (isMissingErrno(error)) {
          isDangling = true;
          danglingSymlink = true;
        }
      }

      const isAllowedAncestor =
        !isDangling &&
        allowedAncestorSymlinks !== undefined &&
        allowedAncestorSymlinks.has(nextCandidate);
      if (!isAllowedAncestor) {
        sawSymlink = true;
      }

      if (path.isAbsolute(linkTarget)) {
        const root = path.parse(linkTarget).root;
        currentDir = root;
        queue.unshift(...splitPathSegments(linkTarget.slice(root.length)));
      } else {
        queue.unshift(...splitPathSegments(linkTarget));
      }
      continue;
    }

    if (!stat.isDirectory() && queue.length > 0) {
      return { ok: false, reason: "invalid_target_path" };
    }

    try {
      currentDir = realpathSync.native(nextCandidate);
    } catch (error) {
      if (isMissingErrno(error)) {
        missingTail.push(segment);
        continue;
      }
      return { ok: false, reason: "stat_failed" };
    }
  }

  const resolvedPath = missingTail.length > 0 ? path.join(currentDir, ...missingTail) : currentDir;
  return {
    ok: true,
    resolvedPath,
    exists: missingTail.length === 0,
    sawSymlink,
    danglingSymlink,
  };
};

/**
 * Pure read-containment check verifying `targetPath` (resolved relative to
 * `baseCwd`, defaulting to `rootDir`) resolves inside `rootDir`. Supports
 * `workDir`, `importsDir`, and `libraryDir` while blocking cross-account,
 * cross-scope, and symlink escapes (including dangling symlinks).
 */
export const isPathWithinRoot = (
  rootDir: string,
  targetPath: string,
  baseCwd?: string,
): boolean => {
  const canonicalRoot = resolveExistingDirectory(rootDir);
  if (canonicalRoot === null) {
    return false;
  }
  const walked = walkPathResolvingSymlinks(baseCwd ?? canonicalRoot, targetPath);
  if (!walked.ok || walked.danglingSymlink) {
    return false;
  }
  return isWithinDirectory(canonicalRoot, walked.resolvedPath);
};

/** A root that `verifyContainmentRoot` resolved, for a pass that checks many files below it. */
export interface VerifiedContainmentRoot {
  readonly rootDir: string;
  readonly realPath: string;
  readonly dev: number;
  readonly ino: number;
}

export type ContainmentRoot = string | VerifiedContainmentRoot;

/** Answers `rootDir` itself when it can't be resolved now, so every check runs in full and fails. */
export const verifyContainmentRoot = (rootDir: string): ContainmentRoot => {
  const realPath = resolveExistingDirectory(rootDir);
  if (realPath === null) {
    return rootDir;
  }
  try {
    const { dev, ino } = lstatSync(realPath);
    return { rootDir: path.resolve(rootDir), realPath, dev, ino };
  } catch {
    return rootDir;
  }
};

/**
 * The real path of `targetPath`, when it plainly exists below a verified root:
 * the root is still the folder that was verified, no part below it is a
 * symlink, and the system resolves it to itself. `null` says nothing about the
 * path, only that it needs the full check.
 *
 * It leaves out resolving the root and its ancestors again. So if one of those is
 * a symlink that is pointed elsewhere meanwhile, `assertContainedPath` refuses
 * what is in the old folder and this still accepts it. That folder is the very
 * one that was verified, by device and inode. And a file is read only when, once
 * open, it is the one at the path answered here (`openFileNoFollow`), so nothing
 * is taken from where the link leads now. Copies are written after a full check.
 */
const plainPathBelow = (root: VerifiedContainmentRoot, targetPath: string): string | null => {
  const base = [root.realPath, root.rootDir].find((dir) =>
    targetPath.startsWith(`${dir}${path.sep}`),
  );
  if (base === undefined) {
    return null;
  }
  const segments = splitPathSegments(targetPath.slice(base.length));
  try {
    const rootStat = lstatSync(root.realPath);
    if (!rootStat.isDirectory() || rootStat.dev !== root.dev || rootStat.ino !== root.ino) {
      return null;
    }
    let current = root.realPath;
    for (const [index, segment] of segments.entries()) {
      current = path.join(current, segment);
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || (index < segments.length - 1 && !stat.isDirectory())) {
        return null;
      }
    }
    return realpathSync.native(current) === current ? current : null;
  } catch {
    return null;
  }
};

const hasTraversalSegment = (rawPath: string): boolean =>
  rawPath.split(/[\\/]/).some((segment) => segment === "..");

/**
 * Resolves `targetPath` relative to `rootDir` (if relative) or directly (if
 * absolute) via the POSIX VFS symlink walker and throws
 * `StudioPathContainmentError` if it escapes `rootDir`, traverses `..`,
 * encounters a forbidden symlink, or does not exist when required.
 */
export const assertContainedPath = (
  root: ContainmentRoot,
  targetPath: string,
  options?: ContainedPathOptions,
): string => {
  const rootDir = typeof root === "string" ? root : root.rootDir;
  const allowNonExistent = options?.allowNonExistent ?? false;
  const rejectSymlinks = options?.rejectSymlinks ?? true;

  if (targetPath.length === 0 || targetPath.includes("\0") || rootDir.includes("\0")) {
    throw new StudioPathContainmentError({
      reason: "invalid_path",
      message: "Path cannot be empty or contain NUL bytes.",
    });
  }

  if (!isWindows && targetPath.includes("\\")) {
    throw new StudioPathContainmentError({
      reason: "invalid_path",
      message: "Backslashes are not permitted in Studio paths.",
    });
  }

  if (hasTraversalSegment(targetPath)) {
    throw new StudioPathContainmentError({
      reason: "outside_root",
      message: "Path traversal segments are not permitted.",
    });
  }

  const plainPath = typeof root === "string" ? null : plainPathBelow(root, targetPath);
  if (plainPath !== null) {
    return plainPath;
  }

  const rootReal = resolveExistingDirectory(rootDir);
  if (rootReal === null) {
    throw new StudioPathContainmentError({
      reason: "root_unavailable",
      message: "Managed Studio root directory is unavailable.",
    });
  }

  const allowedAncestors = collectAllowedAncestorSymlinks(rootDir, rootReal);
  const walked = walkPathResolvingSymlinks(rootReal, targetPath, allowedAncestors);
  if (!walked.ok) {
    const reason =
      walked.reason === "work_dir_unavailable"
        ? "root_unavailable"
        : walked.reason === "symlink_loop_or_unreadable"
          ? "symlink_rejected"
          : "invalid_path";
    throw new StudioPathContainmentError({
      reason,
      message: "Path could not be safely resolved inside managed Studio root.",
    });
  }

  if (walked.danglingSymlink) {
    throw new StudioPathContainmentError({
      reason: "symlink_rejected",
      message: "Dangling or unreadable symlink rejected.",
    });
  }

  if (rejectSymlinks && walked.sawSymlink) {
    throw new StudioPathContainmentError({
      reason: "symlink_rejected",
      message: "Symlinks are not permitted inside managed Studio directories.",
    });
  }

  if (!isWithinDirectory(rootReal, walked.resolvedPath)) {
    throw new StudioPathContainmentError({
      reason: "outside_root",
      message: "Path escapes the managed Studio directory.",
    });
  }

  if (!allowNonExistent && !walked.exists) {
    throw new StudioPathContainmentError({
      reason: "invalid_path",
      message: "Target path does not exist or cannot be inspected.",
    });
  }

  return walked.resolvedPath;
};
