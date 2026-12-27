import type { StudioPermissionMode } from "@zeke/shared/studioState";
import path from "node:path";
import { isInGitFolder } from "./gitFolders.ts";
import {
  canonicalizePathWithMissingTail,
  collectAllowedAncestorSymlinks,
  foldPathSegment,
  isPathWithinRoot,
  isWithinDirectory,
  isWithinDirectoryCaseInsensitive,
  resolveExistingDirectory,
  walkPathResolvingSymlinks,
} from "./pathContainment.ts";

/**
 * Shared Studio file-write policy evaluator and protected-root guards for
 * Electron main and all runner adapters (`claude-code`, `codex`, `antigravity`,
 * `opencode`, `pi`).
 *
 * Plain Node/TypeScript with zero Electron, Effect, or `node:sqlite` imports.
 */

export type PathContainmentDenialReason =
  | "invalid_target_path"
  | "work_dir_unavailable"
  | "path_escapes_work_dir"
  | "protected_studio_root"
  | "protected_versions_dir"
  | "protected_inputs_dir"
  | "read_only_root"
  | "symlink_target_forbidden"
  | "dangling_symlink_ancestor"
  | "symlink_loop_or_unreadable"
  | "existing_file_requires_approval"
  | "stat_failed";

export type StudioFileWritePromptReason =
  | "git_folder_requires_approval"
  | "existing_file_requires_approval"
  | "new_file_enforcement_unavailable"
  | "supervised_requires_approval";

export interface PathContainmentCheck {
  readonly allowed: boolean;
  readonly canonicalWorkDir: string | null;
  readonly canonicalTarget: string | null;
  readonly reason: PathContainmentDenialReason | null;
}

export interface StudioFileWritePolicyOptions {
  readonly workDir: string;
  readonly targetPath: string;
  readonly mode: StudioPermissionMode;
  readonly protectedRoots?: ReadonlyArray<string> | null;
  /**
   * Folders the run may read but never write, denied before `full_access`
   * allows anything. A root that holds `workDir` still lets `workDir` itself be written.
   */
  readonly readOnlyRoots?: ReadonlyArray<string> | null;
  /**
   * Folders outside `workDir` that count as inside it (a linked worktree's Git
   * common dir and, in Full access, the project's other codebases). They never override `protectedRoots`.
   */
  readonly extraWritableRoots?: ReadonlyArray<string> | null;
  readonly allowCreateInSupervised: boolean;
  /**
   * Whether the caller/tool can enforce new-file-only creation atomically.
   * When `false`, nonexistent targets in `supervised` mode fall back to
   * approval (`prompt`, `new_file_enforcement_unavailable`).
   */
  readonly canEnforceNewFileOnly?: boolean;
}

export type StudioFileWritePolicyDecision =
  | { readonly decision: "allow"; readonly canonicalTarget: string }
  | {
      readonly decision: "prompt";
      readonly canonicalTarget: string;
      readonly reason: StudioFileWritePromptReason;
    }
  | { readonly decision: "deny"; readonly reason: PathContainmentDenialReason };

type ProtectedFolderReason =
  "protected_studio_root" | "protected_versions_dir" | "protected_inputs_dir";

type InspectedWorkDirTarget =
  | {
      readonly ok: false;
      readonly canonicalWorkDir: string | null;
      readonly reason: PathContainmentDenialReason;
    }
  | {
      readonly ok: true;
      readonly canonicalWorkDir: string;
      readonly canonicalTarget: string;
      readonly exists: boolean;
      readonly protectedReason: ProtectedFolderReason | null;
      readonly readOnlyDenial: "read_only_root" | null;
      readonly containmentDenial: PathContainmentDenialReason | null;
      /** `workDir` and the extra writable roots that hold the target. */
      readonly rootsHoldingTarget: ReadonlyArray<string>;
    };

/** The extra roots a write may be checked against beside `workDir`. */
export interface StudioWriteRoots {
  readonly protectedRoots?: ReadonlyArray<string> | null;
  readonly readOnlyRoots?: ReadonlyArray<string> | null;
  readonly extraWritableRoots?: ReadonlyArray<string> | null;
}

const canonicalizeProtectedRoots = (
  protectedRoots?: ReadonlyArray<string> | null,
): ReadonlyArray<string> | null => {
  if (protectedRoots === null || protectedRoots === undefined || protectedRoots.length === 0) {
    return [];
  }
  const result: Array<string> = [];
  for (const entry of protectedRoots) {
    if (entry.includes("\0")) {
      return null;
    }
    if (entry.trim().length === 0) {
      continue;
    }
    const canonical = canonicalizePathWithMissingTail(entry);
    if (canonical === null) {
      return null;
    }
    result.push(canonical);
  }
  return result;
};

/** Returns the case-folded first path segment of `resolvedPath` inside `baseDir`, or `null` if outside. */
export const firstRelativeSegment = (baseDir: string, resolvedPath: string): string | null => {
  if (!isWithinDirectoryCaseInsensitive(baseDir, resolvedPath)) {
    return null;
  }
  const rel = path.relative(foldPathSegment(baseDir), foldPathSegment(resolvedPath));
  return rel.split(path.sep)[0] ?? "";
};

export const checkProtectedStudioFolder = (
  resolvedPath: string,
  canonicalWorkDir: string,
  canonicalProtectedRoots: ReadonlyArray<string>,
  canonicalExtraRoots: ReadonlyArray<string> = [],
): ProtectedFolderReason | null => {
  const insideExtraRoot = canonicalExtraRoots.some((extra) =>
    isWithinDirectory(extra, resolvedPath),
  );
  for (const root of canonicalProtectedRoots) {
    if (!isWithinDirectoryCaseInsensitive(root, resolvedPath)) {
      continue;
    }
    // When a protected root encloses `workDir` (e.g. `~/.zeke/studio`), allow
    // writes strictly inside the active `workDir` (or a verified sibling extra
    // writable root such as a managed repo's `.git` common dir) while protecting
    // every other account, workspace, chat, `imports/`, and `library/` under that root.
    if (
      isWithinDirectory(root, canonicalWorkDir) &&
      root !== canonicalWorkDir &&
      (isWithinDirectory(canonicalWorkDir, resolvedPath) || insideExtraRoot)
    ) {
      continue;
    }
    return "protected_studio_root";
  }

  const chatRoot = path.dirname(canonicalWorkDir);
  const firstChatSegment = firstRelativeSegment(chatRoot, resolvedPath);
  if (firstChatSegment === ".zeke-versions") {
    return "protected_versions_dir";
  }
  if (firstChatSegment === "inputs") {
    return "protected_inputs_dir";
  }

  if (firstRelativeSegment(canonicalWorkDir, resolvedPath) === ".zeke-versions") {
    return "protected_versions_dir";
  }

  // Defense-in-depth for managed `<scopeDir>/chats/<chatId>/work` layout:
  // protect sibling `<scopeDir>/imports` and `<scopeDir>/library` even when
  // `protectedRoots` was omitted by a caller.
  if (foldPathSegment(path.basename(canonicalWorkDir)) === "work") {
    const chatsDir = path.dirname(chatRoot);
    if (foldPathSegment(path.basename(chatsDir)) === "chats") {
      const scopeDir = path.dirname(chatsDir);
      const firstScopeSegment = firstRelativeSegment(scopeDir, resolvedPath);
      if (firstScopeSegment === "imports" || firstScopeSegment === "library") {
        return "protected_studio_root";
      }
    }
  }

  return null;
};

/**
 * Filters `extraWritableRoots` to canonical directories safe to grant beside
 * `workDir` (e.g. a linked worktree's `.git` common dir). Fails closed (`[]`)
 * if any non-empty protected or read-only root cannot be canonicalized, and
 * rejects disk roots, `workDir` itself/ancestors, anything inside or enclosing
 * a protected root, and anything equal to or enclosing a read-only root.
 */
export const filterVerifiedExtraWritableRoots = (
  canonicalWorkDir: string,
  roots: StudioWriteRoots,
): ReadonlyArray<string> => {
  const canonicalProtected = canonicalizeProtectedRoots(roots.protectedRoots);
  const canonicalReadOnly = canonicalizeProtectedRoots(roots.readOnlyRoots);
  if (canonicalProtected === null || canonicalReadOnly === null) {
    return [];
  }
  const verified: Array<string> = [];
  for (const raw of roots.extraWritableRoots ?? []) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.includes("\0") || !path.isAbsolute(trimmed)) {
      continue;
    }
    const canonical = canonicalizePathWithMissingTail(trimmed);
    if (
      canonical === null ||
      canonical === canonicalWorkDir ||
      path.dirname(canonical) === canonical ||
      isWithinDirectory(canonical, canonicalWorkDir) ||
      canonicalProtected.some(
        (root) =>
          isWithinDirectoryCaseInsensitive(canonical, root) ||
          (isWithinDirectoryCaseInsensitive(root, canonical) &&
            !(isWithinDirectory(root, canonicalWorkDir) && root !== canonicalWorkDir)),
      ) ||
      canonicalReadOnly.some((root) => isWithinDirectoryCaseInsensitive(canonical, root))
    ) {
      continue;
    }
    if (!verified.includes(canonical)) {
      verified.push(canonical);
    }
  }
  return verified;
};

const inspectWorkDirTarget = (
  workDir: string,
  targetPath: string,
  roots: StudioWriteRoots = {},
): InspectedWorkDirTarget => {
  const canonicalWorkDir = resolveExistingDirectory(workDir);
  if (canonicalWorkDir === null) {
    return { ok: false, canonicalWorkDir: null, reason: "work_dir_unavailable" };
  }

  const canonicalProtectedRoots = canonicalizeProtectedRoots(roots.protectedRoots);
  const canonicalReadOnlyRoots = canonicalizeProtectedRoots(roots.readOnlyRoots);
  const canonicalExtraRoots = filterVerifiedExtraWritableRoots(canonicalWorkDir, roots);
  if (canonicalProtectedRoots === null || canonicalReadOnlyRoots === null) {
    return { ok: false, canonicalWorkDir, reason: "invalid_target_path" };
  }

  const allowedAncestors = collectAllowedAncestorSymlinks(workDir, canonicalWorkDir);
  const walked = walkPathResolvingSymlinks(canonicalWorkDir, targetPath, allowedAncestors);
  if (!walked.ok) {
    return { ok: false, canonicalWorkDir, reason: walked.reason };
  }

  const protectedReason = checkProtectedStudioFolder(
    walked.resolvedPath,
    canonicalWorkDir,
    canonicalProtectedRoots,
    canonicalExtraRoots,
  );
  const insideExtraRoot = canonicalExtraRoots.some((root) =>
    isWithinDirectory(root, walked.resolvedPath),
  );
  const rootsHoldingTarget = [canonicalWorkDir, ...canonicalExtraRoots].filter((root) =>
    isWithinDirectory(root, walked.resolvedPath),
  );
  const readOnlyDenial =
    !insideExtraRoot &&
    canonicalReadOnlyRoots.some(
      (root) =>
        isWithinDirectoryCaseInsensitive(root, walked.resolvedPath) &&
        // A read-only root that holds `workDir` keeps `workDir` itself writable.
        !(
          isWithinDirectory(root, canonicalWorkDir) &&
          isWithinDirectory(canonicalWorkDir, walked.resolvedPath)
        ),
    )
      ? ("read_only_root" as const)
      : null;
  const containmentDenial: PathContainmentDenialReason | null = walked.danglingSymlink
    ? "dangling_symlink_ancestor"
    : rootsHoldingTarget.length === 0
      ? "path_escapes_work_dir"
      : walked.sawSymlink
        ? "symlink_target_forbidden"
        : null;

  return {
    ok: true,
    canonicalWorkDir,
    canonicalTarget: walked.resolvedPath,
    exists: walked.exists,
    protectedReason,
    readOnlyDenial,
    containmentDenial,
    rootsHoldingTarget,
  };
};

/**
 * Verifies that `targetPath` is strictly contained within `workDir` for writes,
 * defeating symlinks, dangling symlinks, `symlink/../escape` VFS traversal, and
 * protected Studio roots (`imports/`, `library/`, SQLite store dir, legacy
 * `.zeke-versions/` and `inputs/`).
 */
export const verifyPathContainedInWorkDir = (
  workDir: string,
  targetPath: string,
  options?: StudioWriteRoots & {
    readonly createOnly?: boolean;
  },
): PathContainmentCheck => {
  const inspected = inspectWorkDirTarget(workDir, targetPath, options);
  if (!inspected.ok) {
    return {
      allowed: false,
      canonicalWorkDir: inspected.canonicalWorkDir,
      canonicalTarget: null,
      reason: inspected.reason,
    };
  }
  const denial =
    inspected.protectedReason ?? inspected.readOnlyDenial ?? inspected.containmentDenial;
  if (denial !== null) {
    return {
      allowed: false,
      canonicalWorkDir: inspected.canonicalWorkDir,
      canonicalTarget: inspected.canonicalTarget,
      reason: denial,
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
 * Hard invariant across ALL permission modes (including `full_access`):
 * returns `true` if `targetPath` resolves (including via dangling symlinks or
 * `symlink/../` traversal) into any protected root (`imports/`, `library/`,
 * SQLite store dir, legacy `.zeke-versions/` or `inputs/`), or fails closed
 * (`true`) on NUL bytes, symlink loops, missing `workDir`, or stat errors.
 */
export const isProtectedStudioWritePath = (
  workDir: string,
  targetPath: string,
  protectedRoots?: ReadonlyArray<string> | null,
  extraWritableRoots?: ReadonlyArray<string> | null,
  readOnlyRoots?: ReadonlyArray<string> | null,
): boolean => {
  const inspected = inspectWorkDirTarget(workDir, targetPath, {
    protectedRoots: protectedRoots ?? null,
    extraWritableRoots: extraWritableRoots ?? null,
    readOnlyRoots: readOnlyRoots ?? null,
  });
  return !inspected.ok || inspected.protectedReason !== null;
};

/**
 * Returns `true` (fail closed) when a candidate write/delete/directory-grant path
 * cannot be canonicalized, traverses a dangling symlink, or encloses any
 * protected Studio root (including via `symlink/..` POSIX VFS traversal).
 */
export const doesDirectoryGrantEncloseProtectedRoot = (
  candidatePath: string,
  workDir: string,
  protectedRoots: ReadonlyArray<string>,
): boolean => {
  if (protectedRoots.length === 0) {
    return false;
  }
  const trimmedCandidate = candidatePath.trim();
  if (trimmedCandidate.length === 0) {
    return true;
  }
  const canonicalWorkDir = resolveExistingDirectory(workDir);
  if (canonicalWorkDir === null) {
    return true;
  }
  const allowedAncestors = collectAllowedAncestorSymlinks(workDir, canonicalWorkDir);
  const walked = walkPathResolvingSymlinks(canonicalWorkDir, trimmedCandidate, allowedAncestors);
  if (!walked.ok || walked.danglingSymlink) {
    return true;
  }
  for (const rawRoot of protectedRoots) {
    const trimmedRoot = rawRoot.trim();
    if (trimmedRoot.length === 0) {
      continue;
    }
    const canonicalRoot = canonicalizePathWithMissingTail(path.resolve(trimmedRoot));
    if (
      canonicalRoot === null ||
      isWithinDirectoryCaseInsensitive(walked.resolvedPath, canonicalRoot)
    ) {
      return true;
    }
  }
  return false;
};

/**
 * Single centralized fail-closed file-write policy evaluator shared by Main
 * and all runner adapters (`claude-code`, `codex`, `antigravity`).
 */
export const evaluateStudioFileWritePolicy = (
  options: StudioFileWritePolicyOptions,
): StudioFileWritePolicyDecision => {
  const inspected = inspectWorkDirTarget(options.workDir, options.targetPath, options);
  if (!inspected.ok) {
    return { decision: "deny", reason: inspected.reason };
  }
  if (inspected.protectedReason !== null) {
    return { decision: "deny", reason: inspected.protectedReason };
  }
  // Read-only roots stay unwritable even in `full_access`.
  if (inspected.readOnlyDenial !== null) {
    return { decision: "deny", reason: inspected.readOnlyDenial };
  }
  if (options.mode === "full_access") {
    return { decision: "allow", canonicalTarget: inspected.canonicalTarget };
  }
  if (inspected.containmentDenial !== null) {
    return { decision: "deny", reason: inspected.containmentDenial };
  }
  // Git runs hooks and settings from its own folder by itself, so an edit there can run a
  // command later.
  if (inspected.rootsHoldingTarget.some((root) => isInGitFolder(inspected.canonicalTarget, root))) {
    return {
      decision: "prompt",
      canonicalTarget: inspected.canonicalTarget,
      reason: "git_folder_requires_approval",
    };
  }
  // `auto` edits like `allow_edits`; it only differs in how commands are approved.
  if (options.mode === "allow_edits" || options.mode === "auto") {
    return { decision: "allow", canonicalTarget: inspected.canonicalTarget };
  }
  if (inspected.exists) {
    return {
      decision: "prompt",
      canonicalTarget: inspected.canonicalTarget,
      reason: "existing_file_requires_approval",
    };
  }
  if (options.allowCreateInSupervised) {
    if (options.canEnforceNewFileOnly !== true) {
      return {
        decision: "prompt",
        canonicalTarget: inspected.canonicalTarget,
        reason: "new_file_enforcement_unavailable",
      };
    }
    return { decision: "allow", canonicalTarget: inspected.canonicalTarget };
  }
  return {
    decision: "prompt",
    canonicalTarget: inspected.canonicalTarget,
    reason: "supervised_requires_approval",
  };
};

/**
 * The roots a directory grant (a command's working folder, a Codex `grantRoot`)
 * must never enclose: protected roots and read-only roots alike.
 */
export const rootsGrantsMustNotEnclose = (roots: StudioWriteRoots): ReadonlyArray<string> => [
  ...(roots.protectedRoots ?? []),
  ...(roots.readOnlyRoots ?? []),
];

/** `true` when `candidatePath` resolves inside a read-only root (and outside any extra writable root). */
export const isReadOnlyRootWritePath = (
  workDir: string,
  targetPath: string,
  roots: StudioWriteRoots,
): boolean => {
  const inspected = inspectWorkDirTarget(workDir, targetPath, roots);
  return !inspected.ok || inspected.readOnlyDenial !== null;
};

/**
 * Whether `candidate` resolves inside a directory this run is always allowed to
 * read without prompting: `workDir`, `inputsDir`, `readOnlyRoots`, or a verified
 * `extraWritableRoot` (e.g. a worktree's `.git` common dir).
 */
export const isReadableStudioPath = (
  input: {
    readonly workDir: string;
    readonly inputsDir: string | null;
    readonly protectedRoots: ReadonlyArray<string>;
    readonly readOnlyRoots?: ReadonlyArray<string>;
    readonly extraWritableRoots?: ReadonlyArray<string>;
  },
  candidate: string,
  baseCwd: string = input.workDir,
): boolean => {
  if (candidate.includes("\0")) {
    return false;
  }
  const canonicalWorkDir = resolveExistingDirectory(input.workDir);
  const verifiedExtra =
    canonicalWorkDir === null
      ? []
      : filterVerifiedExtraWritableRoots(canonicalWorkDir, writeRootsOf(input));
  const roots = [
    input.workDir,
    ...(input.inputsDir !== null ? [input.inputsDir] : []),
    ...(input.readOnlyRoots ?? []),
    ...verifiedExtra,
  ];
  return roots.some((root) => isPathWithinRoot(root, candidate, baseCwd));
};

/** A run's roots in the shape every write check takes, with missing lists as empty ones. */
export const writeRootsOf = (input: {
  readonly protectedRoots: ReadonlyArray<string>;
  readonly readOnlyRoots?: ReadonlyArray<string>;
  readonly extraWritableRoots?: ReadonlyArray<string>;
}): {
  readonly protectedRoots: ReadonlyArray<string>;
  readonly readOnlyRoots: ReadonlyArray<string>;
  readonly extraWritableRoots: ReadonlyArray<string>;
} => ({
  protectedRoots: input.protectedRoots,
  readOnlyRoots: input.readOnlyRoots ?? [],
  extraWritableRoots: input.extraWritableRoots ?? [],
});
