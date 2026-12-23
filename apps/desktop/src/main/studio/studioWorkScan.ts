import type { StudioLibraryFile, StudioScope } from "@zeke/shared";
import { Effect } from "effect";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import {
  lstatIfExists,
  sha256FileNoFollowAsync,
  studioMaxFileBytes,
} from "../../studio/fsHelpers.ts";
import { assertContainedPath } from "../../studio/pathContainment.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import { sanitizeAttachmentName, type StudioDirectoriesService } from "./StudioDirectories.ts";
import { isClonedGitRepository, studioIgnoredProjectDirs } from "./studioProjectDetect.ts";

/**
 * Bounded working-directory file scanner and strict protected-copy verifier
 * for Studio chat capture and pre-delete drain.
 */

export const studioMaxScanFiles = 500;
const studioMaxScanDepth = 12;
const maxGitignoreBytes = 64 * 1024;
const maxGitignoreRulesPerFile = 256;

const ignoredDirNames = studioIgnoredProjectDirs;
const alwaysIgnoredEntryNames = new Set([".git", ".hg", ".svn", ".zeke-versions", ".DS_Store"]);

interface GitignoreRule {
  readonly baseRel: string;
  readonly negated: boolean;
  readonly directoryOnly: boolean;
  readonly anchoredToBase: boolean;
  readonly matchPath: (candidate: string) => boolean;
}

type GlobToken =
  | { readonly kind: "globstar_slash" }
  | { readonly kind: "globstar" }
  | { readonly kind: "star" }
  | { readonly kind: "qmark" }
  | { readonly kind: "char"; readonly ch: string };

const tokenizeGitignoreGlob = (pattern: string): ReadonlyArray<GlobToken> => {
  const tokens: Array<GlobToken> = [];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        while (pattern[i + 1] === "*") {
          i += 1;
        }
        if (pattern[i + 1] === "/") {
          if (tokens[tokens.length - 1]?.kind !== "globstar_slash") {
            tokens.push({ kind: "globstar_slash" });
          }
          i += 2;
          continue;
        }
        if (tokens[tokens.length - 1]?.kind !== "globstar") {
          tokens.push({ kind: "globstar" });
        }
        i += 1;
        continue;
      }
      if (tokens[tokens.length - 1]?.kind !== "star") {
        tokens.push({ kind: "star" });
      }
      i += 1;
      continue;
    }
    if (ch === "?") {
      tokens.push({ kind: "qmark" });
      i += 1;
      continue;
    }
    tokens.push({ kind: "char", ch });
    i += 1;
  }
  return tokens;
};

/**
 * Non-backtracking O(|tokens| * |candidate|) `.gitignore` glob matcher.
 * Immune to ReDoS / exponential NFA backtracking on adversarial patterns.
 */
const compileGitignoreGlob = (pattern: string): ((candidate: string) => boolean) => {
  const tokens = tokenizeGitignoreGlob(pattern);
  const m = tokens.length;
  return (candidate) => {
    const n = candidate.length;
    let prev = new Uint8Array(n + 1);
    let curr = new Uint8Array(n + 1);
    prev[0] = 1;
    for (let ti = 0; ti < m; ti += 1) {
      const token = tokens[ti]!;
      curr.fill(0);
      if (token.kind === "globstar") {
        let seen = false;
        for (let ci = 0; ci <= n; ci += 1) {
          if (prev[ci] === 1) {
            seen = true;
          }
          if (seen) {
            curr[ci] = 1;
          }
        }
      } else if (token.kind === "globstar_slash") {
        let seen = false;
        for (let ci = 0; ci <= n; ci += 1) {
          if (prev[ci] === 1) {
            curr[ci] = 1;
            seen = true;
          }
          if (seen && ci > 0 && candidate[ci - 1] === "/") {
            curr[ci] = 1;
          }
        }
      } else if (token.kind === "star") {
        let active = false;
        for (let ci = 0; ci <= n; ci += 1) {
          if (ci > 0 && candidate[ci - 1] === "/") {
            active = false;
          }
          if (prev[ci] === 1) {
            active = true;
          }
          if (active) {
            curr[ci] = 1;
          }
        }
      } else if (token.kind === "qmark") {
        for (let ci = 1; ci <= n; ci += 1) {
          if (prev[ci - 1] === 1 && candidate[ci - 1] !== "/") {
            curr[ci] = 1;
          }
        }
      } else {
        for (let ci = 1; ci <= n; ci += 1) {
          if (prev[ci - 1] === 1 && candidate[ci - 1] === token.ch) {
            curr[ci] = 1;
          }
        }
      }
      const swap = prev;
      prev = curr;
      curr = swap;
    }
    return prev[n] === 1;
  };
};

const loadGitignoreRules = (dir: string, baseRel: string): ReadonlyArray<GitignoreRule> => {
  const filePath = path.join(dir, ".gitignore");
  const stat = lstatIfExists(filePath);
  if (
    stat === undefined ||
    stat.isSymbolicLink() ||
    !stat.isFile() ||
    stat.size === 0 ||
    stat.size > maxGitignoreBytes
  ) {
    return [];
  }
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const rules: Array<GitignoreRule> = [];
  for (const rawLine of raw.split(/\r?\n/u)) {
    if (rules.length >= maxGitignoreRulesPerFile) {
      break;
    }
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    const negated = trimmed.startsWith("!");
    let pattern = negated ? trimmed.slice(1) : trimmed;
    if (pattern.length === 0 || pattern.length > 256) {
      continue;
    }
    const directoryOnly = pattern.endsWith("/");
    if (directoryOnly) {
      pattern = pattern.slice(0, -1);
    }
    const leadingSlash = pattern.startsWith("/");
    if (leadingSlash) {
      pattern = pattern.slice(1);
    }
    if (pattern.length === 0) {
      continue;
    }
    const anchoredToBase = leadingSlash || pattern.includes("/");
    rules.push({
      baseRel,
      negated,
      directoryOnly,
      anchoredToBase,
      matchPath: compileGitignoreGlob(pattern),
    });
  }
  return rules;
};

const isIgnoredByGitignore = (
  relFromWork: string,
  name: string,
  isDirectory: boolean,
  rules: ReadonlyArray<GitignoreRule>,
): boolean => {
  if (rules.length === 0) {
    return false;
  }
  let ignored = false;
  for (const rule of rules) {
    if (rule.directoryOnly && !isDirectory) {
      continue;
    }
    let relFromBase: string;
    if (rule.baseRel.length === 0) {
      relFromBase = relFromWork;
    } else if (relFromWork.startsWith(`${rule.baseRel}/`)) {
      relFromBase = relFromWork.slice(rule.baseRel.length + 1);
    } else {
      continue;
    }
    const matched = rule.anchoredToBase ? rule.matchPath(relFromBase) : rule.matchPath(name);
    if (matched) {
      ignored = !rule.negated;
    }
  }
  return ignored;
};

const isIgnoredFileName = (name: string): boolean =>
  name === ".DS_Store" ||
  name.startsWith("~$") ||
  name.startsWith(".tmp-") ||
  name.startsWith(".stage-") ||
  name.endsWith(".tmp") ||
  name.endsWith(".part") ||
  name.endsWith(".crdownload");

export interface DiscoveredWorkFile {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly displayName: string;
  readonly sizeBytes: number;
  readonly dev: number;
  readonly ino: number;
}

export interface WalkWorkFilesResult {
  readonly workReal: string;
  readonly files: ReadonlyArray<DiscoveredWorkFile>;
  readonly truncated: boolean;
  readonly skippedRegularFiles: number;
  readonly retryableWalkErrors: number;
}

export const collectWorkFiles = (
  workDir: string,
  excludeRelativePaths?: ReadonlySet<string>,
  studioRoot?: string,
): WalkWorkFilesResult => {
  const rootStat = lstatIfExists(workDir);
  if (rootStat === undefined || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return {
      workReal: workDir,
      files: [],
      truncated: false,
      skippedRegularFiles: 0,
      retryableWalkErrors: 0,
    };
  }
  let workReal: string;
  try {
    if (studioRoot !== undefined) {
      assertContainedPath(studioRoot, workDir, { rejectSymlinks: true });
    }
    workReal = realpathSync.native(workDir);
  } catch {
    return {
      workReal: workDir,
      files: [],
      truncated: false,
      skippedRegularFiles: 1,
      retryableWalkErrors: 1,
    };
  }

  const discovered: Array<DiscoveredWorkFile> = [];
  let truncated = false;
  let skippedRegularFiles = 0;
  let retryableWalkErrors = 0;

  const walk = (
    dir: string,
    relPrefix: string,
    depth: number,
    inheritedRules: ReadonlyArray<GitignoreRule>,
  ): void => {
    if (truncated) {
      return;
    }
    if (depth > studioMaxScanDepth) {
      skippedRegularFiles += 1;
      return;
    }
    let names: Array<string>;
    try {
      names = readdirSync(dir).toSorted();
    } catch {
      skippedRegularFiles += 1;
      retryableWalkErrors += 1;
      return;
    }
    // A clone inside `work/` is code the agent fetched, like an attached codebase, so it never
    // enters the library. `work/` itself always counts as the chat's own folder.
    if (depth > 0 && isClonedGitRepository(dir, names)) {
      return;
    }
    const localRules = names.includes(".gitignore") ? loadGitignoreRules(dir, relPrefix) : [];
    const activeRules = localRules.length > 0 ? [...inheritedRules, ...localRules] : inheritedRules;
    for (const name of names) {
      if (alwaysIgnoredEntryNames.has(name) || isIgnoredFileName(name)) {
        continue;
      }
      const fullPath = path.join(dir, name);
      let stat: ReturnType<typeof lstatSync>;
      try {
        stat = lstatSync(fullPath);
      } catch {
        skippedRegularFiles += 1;
        retryableWalkErrors += 1;
        continue;
      }
      if (stat.isSymbolicLink()) {
        continue;
      }
      const rel = relPrefix.length > 0 ? `${relPrefix}/${name}` : name;
      if (stat.isDirectory()) {
        if (ignoredDirNames.has(name) || isIgnoredByGitignore(rel, name, true, activeRules)) {
          continue;
        }
        walk(fullPath, rel, depth + 1, activeRules);
        if (truncated) {
          return;
        }
        continue;
      }
      if (!stat.isFile()) {
        continue;
      }
      if (isIgnoredByGitignore(rel, name, false, activeRules)) {
        continue;
      }
      if (stat.size > studioMaxFileBytes) {
        skippedRegularFiles += 1;
        continue;
      }
      try {
        const verified = assertContainedPath(workReal, fullPath, { rejectSymlinks: true });
        if (studioRoot !== undefined) {
          assertContainedPath(studioRoot, verified, { rejectSymlinks: true });
        }
        const relFromWork = path.relative(workReal, verified).split(path.sep).join("/");
        if (relFromWork.length === 0 || relFromWork.length > 1024) {
          skippedRegularFiles += 1;
          continue;
        }
        if (excludeRelativePaths?.has(relFromWork) === true) {
          continue;
        }
        if (discovered.length >= studioMaxScanFiles) {
          truncated = true;
          return;
        }
        discovered.push({
          absolutePath: verified,
          relativePath: relFromWork,
          displayName: sanitizeAttachmentName(name),
          sizeBytes: stat.size,
          dev: stat.dev,
          ino: stat.ino,
        });
      } catch {
        skippedRegularFiles += 1;
      }
    }
  };

  walk(workReal, "", 0, []);
  return { workReal, files: discovered, truncated, skippedRegularFiles, retryableWalkErrors };
};

/**
 * Whether `workDir` holds a cloned repository `collectWorkFiles` leaves out, so
 * the delete dialog can say its files have no library copy.
 */
export const hasClonedRepositoryInWorkDir = async (workDir: string): Promise<boolean> => {
  const visit = async (dir: string, depth: number): Promise<boolean> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    if (
      depth > 0 &&
      isClonedGitRepository(
        dir,
        entries.map((entry) => entry.name),
      )
    ) {
      return true;
    }
    if (depth >= studioMaxScanDepth) {
      return false;
    }
    for (const entry of entries) {
      if (
        entry.isDirectory() &&
        !ignoredDirNames.has(entry.name) &&
        !isIgnoredFileName(entry.name) &&
        (await visit(path.join(dir, entry.name), depth + 1))
      ) {
        return true;
      }
    }
    return false;
  };
  return lstatIfExists(workDir)?.isDirectory() === true && (await visit(workDir, 0));
};

/**
 * Verifies during `strictVerify` pre-delete scans that an actual protected
 * copy of `file` matching `expectedSha256` currently exists on disk inside
 * `library/` or `imports/` (never trusting stale manifest provenance alone).
 */
export const verifyProtectedCopyExists = (
  store: StudioStoreService,
  directories: StudioDirectoriesService,
  scope: StudioScope,
  file: StudioLibraryFile,
  expectedSha256: string,
): Effect.Effect<boolean, StudioStoreError> =>
  Effect.gen(function* () {
    const versions = yield* store.listLibraryFileVersions(scope, file.fileId);
    const candidateRelPaths: Array<string> = [];
    for (const v of versions) {
      if (v.sha256 === expectedSha256) {
        candidateRelPaths.push(v.snapshotPath);
      }
    }
    candidateRelPaths.push(file.storagePath);
    if (file.originalPath !== null) {
      candidateRelPaths.push(file.originalPath);
    }

    const seen = new Set<string>();
    for (const relPath of candidateRelPaths) {
      if (seen.has(relPath)) {
        continue;
      }
      seen.add(relPath);
      const abs = yield* directories
        .validateAttachmentRelativePath(scope, relPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (abs === null) {
        continue;
      }
      const hashed = yield* Effect.tryPromise({
        try: () =>
          sha256FileNoFollowAsync(abs, studioMaxFileBytes, {
            containmentRoot: directories.studioRoot,
          }),
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => null));
      if (hashed !== null && hashed.sha256 === expectedSha256) {
        return true;
      }
    }
    return false;
  });
