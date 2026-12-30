import type { StudioPermissionMode } from "@zeke/shared/studioState";
import path from "node:path";
import { isInGitFolder } from "./gitFolders.ts";
import {
  canonicalizePathWithMissingTail,
  collectAllowedAncestorSymlinks,
  isPathWithinRoot,
  isWithinDirectory,
  isWithinDirectoryCaseInsensitive,
  resolveExistingDirectory,
  walkPathResolvingSymlinks,
} from "./pathContainment.ts";

/**
 * What a run's file edits may touch, for Electron main and the runner adapters.
 *
 * Plain Node/TypeScript with zero Electron, Effect, or `node:sqlite` imports.
 */

export type StudioFileWriteDenialReason =
  | "invalid_target_path"
  | "work_dir_unavailable"
  | "read_only_root"
  | "symlink_loop_or_unreadable"
  | "stat_failed";

export type StudioFileWritePromptReason =
  | "outside_work_dir"
  | "git_folder_requires_approval"
  | "existing_file_requires_approval"
  | "new_file_enforcement_unavailable"
  | "supervised_requires_approval";

export interface StudioFileWritePolicyOptions {
  readonly workDir: string;
  readonly targetPath: string;
  readonly mode: StudioPermissionMode;
  /**
   * Folders the run may read but never write, denied before `full_access`
   * allows anything. A root that holds `workDir` still lets `workDir` itself be written.
   */
  readonly readOnlyRoots?: ReadonlyArray<string> | null;
  /**
   * Folders outside `workDir` that count as inside it (a linked worktree's Git
   * common dir and, in Full access, the project's other codebases).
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
  | { readonly decision: "deny"; readonly reason: StudioFileWriteDenialReason };

type InspectedWorkDirTarget =
  | { readonly ok: false; readonly reason: StudioFileWriteDenialReason }
  | {
      readonly ok: true;
      readonly canonicalTarget: string;
      readonly exists: boolean;
      readonly isReadOnly: boolean;
      /** The target is outside every writable root, or behind a link in one. */
      readonly isOutside: boolean;
      /** `workDir` and the extra writable roots that hold the target. */
      readonly rootsHoldingTarget: ReadonlyArray<string>;
    };

/** The extra roots a write may be checked against beside `workDir`. */
export interface StudioWriteRoots {
  readonly readOnlyRoots?: ReadonlyArray<string> | null;
  readonly extraWritableRoots?: ReadonlyArray<string> | null;
}

const canonicalizeRoots = (roots?: ReadonlyArray<string> | null): ReadonlyArray<string> | null => {
  if (roots === null || roots === undefined || roots.length === 0) {
    return [];
  }
  const result: Array<string> = [];
  for (const entry of roots) {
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

/**
 * Filters `extraWritableRoots` to canonical directories safe to grant beside
 * `workDir` (e.g. a linked worktree's `.git` common dir). Fails closed (`[]`)
 * if any non-empty read-only root cannot be canonicalized, and rejects disk
 * roots, `workDir` itself/ancestors, and anything equal to or enclosing a
 * read-only root.
 */
export const filterVerifiedExtraWritableRoots = (
  canonicalWorkDir: string,
  roots: StudioWriteRoots,
): ReadonlyArray<string> => {
  const canonicalReadOnly = canonicalizeRoots(roots.readOnlyRoots);
  if (canonicalReadOnly === null) {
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
    return { ok: false, reason: "work_dir_unavailable" };
  }
  const canonicalReadOnlyRoots = canonicalizeRoots(roots.readOnlyRoots);
  if (canonicalReadOnlyRoots === null) {
    return { ok: false, reason: "invalid_target_path" };
  }
  const allowedAncestors = collectAllowedAncestorSymlinks(workDir, canonicalWorkDir);
  const walked = walkPathResolvingSymlinks(canonicalWorkDir, targetPath, allowedAncestors);
  if (!walked.ok) {
    return { ok: false, reason: walked.reason };
  }

  const canonicalExtraRoots = filterVerifiedExtraWritableRoots(canonicalWorkDir, roots);
  const rootsHoldingTarget = [canonicalWorkDir, ...canonicalExtraRoots].filter((root) =>
    isWithinDirectory(root, walked.resolvedPath),
  );
  const isInExtraRoot = rootsHoldingTarget.some((root) => root !== canonicalWorkDir);
  const isReadOnly =
    !isInExtraRoot &&
    canonicalReadOnlyRoots.some(
      (root) =>
        isWithinDirectoryCaseInsensitive(root, walked.resolvedPath) &&
        // A read-only root that holds `workDir` keeps `workDir` itself writable.
        !(
          isWithinDirectory(root, canonicalWorkDir) &&
          isWithinDirectory(canonicalWorkDir, walked.resolvedPath)
        ),
    );
  return {
    ok: true,
    canonicalTarget: walked.resolvedPath,
    exists: walked.exists,
    isReadOnly,
    isOutside: rootsHoldingTarget.length === 0 || walked.sawSymlink || walked.danglingSymlink,
    rootsHoldingTarget,
  };
};

/**
 * Returns `true` (fail closed) when a candidate write/delete/directory-grant path
 * cannot be canonicalized, traverses a dangling symlink, or encloses a read-only
 * root (including via `symlink/..` POSIX VFS traversal).
 */
export const doesGrantEncloseReadOnlyRoot = (
  candidatePath: string,
  workDir: string,
  readOnlyRoots: ReadonlyArray<string>,
): boolean => {
  if (readOnlyRoots.length === 0) {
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
  for (const rawRoot of readOnlyRoots) {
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
 * Whether an edit goes ahead, needs the person, or is refused. Only a read-only root is
 * refused, in every mode; Claude Code and Codex decide most of the rest themselves.
 */
export const evaluateStudioFileWritePolicy = (
  options: StudioFileWritePolicyOptions,
): StudioFileWritePolicyDecision => {
  const inspected = inspectWorkDirTarget(options.workDir, options.targetPath, options);
  if (!inspected.ok) {
    return { decision: "deny", reason: inspected.reason };
  }
  if (inspected.isReadOnly) {
    return { decision: "deny", reason: "read_only_root" };
  }
  if (options.mode === "full_access") {
    return { decision: "allow", canonicalTarget: inspected.canonicalTarget };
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
  if (inspected.isOutside) {
    return {
      decision: "prompt",
      canonicalTarget: inspected.canonicalTarget,
      reason: "outside_work_dir",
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

/** `true` when `candidatePath` resolves inside a read-only root (and outside any extra writable root). */
export const isReadOnlyRootWritePath = (
  workDir: string,
  targetPath: string,
  roots: StudioWriteRoots,
): boolean => {
  const inspected = inspectWorkDirTarget(workDir, targetPath, roots);
  return !inspected.ok || inspected.isReadOnly;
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
    readonly readOnlyRoots?: ReadonlyArray<string>;
    readonly privateRoots?: ReadonlyArray<string>;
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

/**
 * A run's roots in the shape every write check takes, with missing lists as empty ones. What a
 * run may not even read (`privateFolders.ts`) it may not write either.
 */
export const writeRootsOf = (input: {
  readonly readOnlyRoots?: ReadonlyArray<string>;
  readonly privateRoots?: ReadonlyArray<string>;
  readonly extraWritableRoots?: ReadonlyArray<string>;
}): {
  readonly readOnlyRoots: ReadonlyArray<string>;
  readonly extraWritableRoots: ReadonlyArray<string>;
} => ({
  readOnlyRoots: [...(input.readOnlyRoots ?? []), ...(input.privateRoots ?? [])],
  extraWritableRoots: input.extraWritableRoots ?? [],
});
