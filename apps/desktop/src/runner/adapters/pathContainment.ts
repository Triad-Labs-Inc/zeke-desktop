import type { StudioPermissionMode } from "@zeke/shared";
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";

/**
 * Symlink-safe path containment, Studio protected-folder guards, and strict
 * Google OAuth URL validation for local CLI harness adapters.
 *
 * Security invariants:
 * - Never collapses `..` lexically before checking symlinks on disk (defeats
 *   `symlink-dir/../escape` POSIX VFS traversal attacks).
 * - Walks path segments step-by-step via `lstatSync` + `readlinkSync` (bounded
 *   by POSIX `SYMLOOP_MAX = 40`), so dangling symlinks pointing into protected
 *   folders (`.zeke-versions/`, `inputs/`) or outside `workDir` are resolved
 *   and rejected even in `full_access` mode.
 * - Allows only OS/parent ancestor symlinks of `workDir` itself (e.g. macOS
 *   `/var -> private/var`, `/tmp -> private/tmp`) while denying every symlink
 *   inside `workDir` and any external alias symlink pointing into `workDir`.
 * - Fails closed on NUL bytes, unreadable paths, symlink loops, and missing
 *   `workDir`, and folds case on macOS/Windows APFS/NTFS protected-folder checks.
 */

export type PathContainmentDenialReason =
  | "invalid_target_path"
  | "work_dir_unavailable"
  | "path_escapes_work_dir"
  | "protected_versions_dir"
  | "protected_inputs_dir"
  | "symlink_target_forbidden"
  | "dangling_symlink_ancestor"
  | "symlink_loop_or_unreadable"
  | "existing_file_requires_approval"
  | "stat_failed";

export interface PathContainmentCheck {
  readonly allowed: boolean;
  readonly canonicalWorkDir: string | null;
  readonly canonicalTarget: string | null;
  readonly reason: PathContainmentDenialReason | null;
}

export type StudioFileWritePolicyDecision =
  | { readonly decision: "allow"; readonly canonicalTarget: string }
  | { readonly decision: "prompt"; readonly canonicalTarget: string }
  | { readonly decision: "deny"; readonly reason: PathContainmentDenialReason };

const maxSymlinkHops = 40;
const isCaseInsensitivePlatform = process.platform === "darwin" || process.platform === "win32";

const foldPathSegment = (value: string): string =>
  isCaseInsensitivePlatform ? value.toLowerCase() : value;

const isWithinDirectory = (rootDir: string, candidate: string): boolean => {
  const rel = path.relative(
    isCaseInsensitivePlatform ? rootDir.toLowerCase() : rootDir,
    isCaseInsensitivePlatform ? candidate.toLowerCase() : candidate,
  );
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

/** Splits raw paths strictly on host-platform separators so POSIX treats `\` as a filename character. */
const splitPathSegments = (raw: string): Array<string> =>
  raw
    .split(process.platform === "win32" ? /[\\/]+/ : /\/+/)
    .filter((segment) => segment.length > 0 && segment !== ".");

/**
 * Collects exact non-dangling symlink paths along `path.resolve(dir)`'s own
 * ancestor chain (e.g. `/var` on macOS where `/var -> private/var`).
 * Only these exact literal paths are exempted from triggering `sawSymlink`
 * when an adapter passes an absolute path inside `workDir`.
 */
const collectAllowedAncestorSymlinks = (dir: string): ReadonlySet<string> => {
  const allowed = new Set<string>();
  const resolved = path.resolve(dir);
  const root = path.parse(resolved).root;
  const segments = splitPathSegments(resolved.slice(root.length));
  let currentDir = root;

  for (const segment of segments) {
    const candidate = path.join(currentDir, segment);
    try {
      const stat = lstatSync(candidate);
      if (stat.isSymbolicLink()) {
        const real = realpathSync.native(candidate);
        allowed.add(candidate);
        currentDir = real;
      } else {
        currentDir = realpathSync.native(candidate);
      }
    } catch {
      break;
    }
  }
  return allowed;
};

interface WalkedPathResult {
  readonly ok: true;
  readonly resolvedPath: string;
  readonly exists: boolean;
  readonly sawSymlink: boolean;
  readonly danglingSymlink: boolean;
}

interface WalkedPathError {
  readonly ok: false;
  readonly reason:
    "invalid_target_path" | "work_dir_unavailable" | "symlink_loop_or_unreadable" | "stat_failed";
}

const isMissingErrno = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  return error.code === "ENOENT" || error.code === "ENOTDIR";
};

/**
 * Resolves `targetPath` relative to `baseDir` component-by-component following
 * POSIX VFS semantics: every existing segment is checked with `lstatSync`, and
 * symlinks (including dangling ones) are expanded with `readlinkSync` BEFORE
 * any subsequent `..` segment is evaluated.
 */
const walkPathResolvingSymlinks = (
  baseDir: string,
  targetPath: string,
  allowedAncestorSymlinks?: ReadonlySet<string>,
): WalkedPathResult | WalkedPathError => {
  if (targetPath.trim().length === 0 || targetPath.includes("\0")) {
    return { ok: false, reason: "invalid_target_path" };
  }

  let canonicalBase: string;
  try {
    canonicalBase = realpathSync.native(baseDir);
  } catch {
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

const checkProtectedStudioFolder = (
  resolvedPath: string,
  canonicalWorkDir: string,
  canonicalInputsDir: string | null,
): "protected_versions_dir" | "protected_inputs_dir" | null => {
  if (canonicalInputsDir !== null && isWithinDirectory(canonicalInputsDir, resolvedPath)) {
    return "protected_inputs_dir";
  }
  const chatRoot = path.dirname(canonicalWorkDir);
  if (isWithinDirectory(chatRoot, resolvedPath)) {
    const relFromChat = path.relative(chatRoot, resolvedPath);
    const firstSegment = foldPathSegment(relFromChat.split(path.sep)[0] ?? "");
    if (firstSegment === ".zeke-versions") {
      return "protected_versions_dir";
    }
    if (firstSegment === "inputs") {
      return "protected_inputs_dir";
    }
  }
  if (isWithinDirectory(canonicalWorkDir, resolvedPath)) {
    const relFromWork = path.relative(canonicalWorkDir, resolvedPath);
    const firstWorkSegment = foldPathSegment(relFromWork.split(path.sep)[0] ?? "");
    if (firstWorkSegment === ".zeke-versions") {
      return "protected_versions_dir";
    }
  }
  return null;
};

const canonicalizeOptionalDir = (dir: string | null | undefined): string | null => {
  if (dir === null || dir === undefined || dir.trim().length === 0) {
    return null;
  }
  try {
    return realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
};

interface InspectedWorkDirTarget {
  readonly canonicalWorkDir: string | null;
  readonly canonicalTarget: string | null;
  readonly exists: boolean;
  readonly protectedReason: "protected_versions_dir" | "protected_inputs_dir" | null;
  readonly hardDenial: PathContainmentDenialReason | null;
}

/** Shared single-pass inspection backing `verifyPathContainedInWorkDir` and `evaluateStudioFileWritePolicy`. */
const inspectWorkDirTarget = (
  workDir: string,
  targetPath: string,
  inputsDir?: string | null,
): InspectedWorkDirTarget => {
  let canonicalWorkDir: string;
  try {
    canonicalWorkDir = realpathSync.native(workDir);
  } catch {
    return {
      canonicalWorkDir: null,
      canonicalTarget: null,
      exists: false,
      protectedReason: null,
      hardDenial: "work_dir_unavailable",
    };
  }

  const allowedAncestors = collectAllowedAncestorSymlinks(workDir);
  const walked = walkPathResolvingSymlinks(canonicalWorkDir, targetPath, allowedAncestors);
  if (!walked.ok) {
    return {
      canonicalWorkDir,
      canonicalTarget: null,
      exists: false,
      protectedReason: null,
      hardDenial: walked.reason,
    };
  }

  const canonicalInputsDir = canonicalizeOptionalDir(inputsDir);
  const protectedReason = checkProtectedStudioFolder(
    walked.resolvedPath,
    canonicalWorkDir,
    canonicalInputsDir,
  );
  if (protectedReason !== null) {
    return {
      canonicalWorkDir,
      canonicalTarget: walked.resolvedPath,
      exists: walked.exists,
      protectedReason,
      hardDenial: protectedReason,
    };
  }

  if (walked.danglingSymlink) {
    return {
      canonicalWorkDir,
      canonicalTarget: walked.resolvedPath,
      exists: walked.exists,
      protectedReason: null,
      hardDenial: "dangling_symlink_ancestor",
    };
  }

  if (walked.sawSymlink) {
    return {
      canonicalWorkDir,
      canonicalTarget: walked.resolvedPath,
      exists: walked.exists,
      protectedReason: null,
      hardDenial: isWithinDirectory(canonicalWorkDir, walked.resolvedPath)
        ? "symlink_target_forbidden"
        : "path_escapes_work_dir",
    };
  }

  if (!isWithinDirectory(canonicalWorkDir, walked.resolvedPath)) {
    return {
      canonicalWorkDir,
      canonicalTarget: walked.resolvedPath,
      exists: walked.exists,
      protectedReason: null,
      hardDenial: "path_escapes_work_dir",
    };
  }

  return {
    canonicalWorkDir,
    canonicalTarget: walked.resolvedPath,
    exists: walked.exists,
    protectedReason: null,
    hardDenial: null,
  };
};

/**
 * Verifies that `targetPath` is strictly contained within `workDir` for writes,
 * defeating symlinks, dangling symlinks, `symlink/../escape` VFS traversal,
 * and protected Studio folders (`.zeke-versions/`, `inputs/`).
 */
export const verifyPathContainedInWorkDir = (
  workDir: string,
  targetPath: string,
  options?: {
    readonly createOnly?: boolean;
    readonly inputsDir?: string | null;
  },
): PathContainmentCheck => {
  const inspected = inspectWorkDirTarget(workDir, targetPath, options?.inputsDir);
  if (inspected.hardDenial !== null) {
    return {
      allowed: false,
      canonicalWorkDir: inspected.canonicalWorkDir,
      canonicalTarget: inspected.canonicalTarget,
      reason: inspected.hardDenial,
    };
  }
  if (options?.createOnly === true && inspected.exists) {
    return {
      allowed: false,
      canonicalWorkDir: inspected.canonicalWorkDir,
      canonicalTarget: inspected.canonicalTarget,
      reason: "existing_file_requires_approval",
    };
  }
  return {
    allowed: true,
    canonicalWorkDir: inspected.canonicalWorkDir,
    canonicalTarget: inspected.canonicalTarget,
    reason: null,
  };
};

/**
 * Pure read-containment check verifying `targetPath` (resolved relative to
 * `baseCwd`, defaulting to `rootDir`) resolves inside `rootDir`. Does NOT
 * apply write-only `inputs/` rejection so read tools can safely read user
 * attachments inside `inputsDir` while still blocking symlink escapes.
 */
export const isPathWithinRoot = (
  rootDir: string,
  targetPath: string,
  baseCwd?: string,
): boolean => {
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync.native(rootDir);
  } catch {
    return false;
  }
  const walked = walkPathResolvingSymlinks(baseCwd ?? canonicalRoot, targetPath);
  if (!walked.ok || walked.danglingSymlink) {
    return false;
  }
  return isWithinDirectory(canonicalRoot, walked.resolvedPath);
};

/**
 * Hard invariant across ALL permission modes (including `full_access`):
 * returns `true` if `targetPath` resolves (including via dangling symlinks or
 * `symlink/../` traversal) into `.zeke-versions/`, `inputs/`, or explicit
 * `inputsDir` — or fails closed (`true`) on NUL bytes / symlink loops / stat errors.
 */
export const isProtectedStudioWritePath = (
  workDir: string,
  targetPath: string,
  inputsDir?: string | null,
): boolean => {
  const inspected = inspectWorkDirTarget(workDir, targetPath, inputsDir);
  if (inspected.canonicalTarget === null) {
    return true;
  }
  return inspected.protectedReason !== null;
};

/**
 * Single centralized fail-closed file-write policy evaluator shared by all
 * three adapters (`claude-code`, `codex`, `antigravity`).
 */
export const evaluateStudioFileWritePolicy = (options: {
  readonly workDir: string;
  readonly inputsDir?: string | null;
  readonly targetPath: string;
  readonly mode: StudioPermissionMode;
  readonly allowCreateInSupervised: boolean;
}): StudioFileWritePolicyDecision => {
  const inspected = inspectWorkDirTarget(options.workDir, options.targetPath, options.inputsDir);
  if (inspected.canonicalTarget === null) {
    return { decision: "deny", reason: inspected.hardDenial ?? "invalid_target_path" };
  }
  if (inspected.protectedReason !== null) {
    return { decision: "deny", reason: inspected.protectedReason };
  }
  if (options.mode === "full_access") {
    return { decision: "allow", canonicalTarget: inspected.canonicalTarget };
  }
  if (inspected.hardDenial !== null) {
    return { decision: "deny", reason: inspected.hardDenial };
  }
  if (options.mode === "supervised" && inspected.exists) {
    return { decision: "prompt", canonicalTarget: inspected.canonicalTarget };
  }
  if (options.mode === "allow_edits" || options.allowCreateInSupervised) {
    return { decision: "allow", canonicalTarget: inspected.canonicalTarget };
  }
  return { decision: "prompt", canonicalTarget: inspected.canonicalTarget };
};

/**
 * Strictly validates any Google OAuth login URL surfaced by Antigravity `agy`
 * so Studio will never present or open a spoofed/phishing URL.
 */
export const validateGoogleAuthUrl = (rawUrl: string): string | null => {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.hostname !== "accounts.google.com") {
      return null;
    }
    if (parsed.port !== "" || parsed.username !== "" || parsed.password !== "") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
};
