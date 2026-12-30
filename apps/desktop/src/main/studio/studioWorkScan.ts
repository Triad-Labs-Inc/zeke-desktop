import type { StudioLibraryFile, StudioScope } from "@zeke/shared";
import { Effect } from "effect";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import {
  lstatIfExists,
  makeBreather,
  sha256FileNoFollowAsync,
  studioMaxFileBytes,
} from "../../studio/fsHelpers.ts";
import {
  assertContainedPath,
  type ContainmentRoot,
  verifyContainmentRoot,
} from "../../studio/pathContainment.ts";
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
  | {
      readonly kind: "class";
      readonly negated: boolean;
      readonly chars: ReadonlySet<string>;
      readonly ranges: ReadonlyArray<readonly [number, number]>;
    }
  | { readonly kind: "char"; readonly ch: string };

const parseBracketClass = (
  pattern: string,
  startIndex: number,
): {
  readonly token: Extract<GlobToken, { readonly kind: "class" }>;
  readonly nextIndex: number;
} | null => {
  let i = startIndex + 1;
  if (i >= pattern.length) {
    return null;
  }
  let negated = false;
  if (pattern[i] === "!" || pattern[i] === "^") {
    negated = true;
    i += 1;
  }
  const chars = new Set<string>();
  const ranges: Array<readonly [number, number]> = [];
  let first = true;
  while (i < pattern.length) {
    if (pattern[i] === "]" && !first) {
      return { token: { kind: "class", negated, chars, ranges }, nextIndex: i + 1 };
    }
    first = false;
    let ch = pattern[i]!;
    if (ch === "\\" && i + 1 < pattern.length) {
      i += 1;
      ch = pattern[i]!;
    }
    // Check for `a-z` range (when `-` is not immediately followed by `]`).
    if (pattern[i + 1] === "-" && i + 2 < pattern.length && pattern[i + 2] !== "]") {
      i += 2;
      let endCh = pattern[i]!;
      if (endCh === "\\" && i + 1 < pattern.length) {
        i += 1;
        endCh = pattern[i]!;
      }
      const lo = ch.codePointAt(0);
      const hi = endCh.codePointAt(0);
      if (lo !== undefined && hi !== undefined && lo <= hi) {
        ranges.push([lo, hi]);
      } else {
        chars.add(ch);
        chars.add(endCh);
      }
      i += 1;
      continue;
    }
    chars.add(ch);
    i += 1;
  }
  return null;
};

const matchesCharClass = (
  token: Extract<GlobToken, { readonly kind: "class" }>,
  ch: string,
): boolean => {
  if (ch === "/") {
    return false;
  }
  let inSet = token.chars.has(ch);
  if (!inSet && token.ranges.length > 0) {
    const code = ch.codePointAt(0);
    if (code !== undefined) {
      for (const [lo, hi] of token.ranges) {
        if (code >= lo && code <= hi) {
          inSet = true;
          break;
        }
      }
    }
  }
  return token.negated ? !inSet : inSet;
};

const tokenizeGitignoreGlob = (pattern: string): ReadonlyArray<GlobToken> => {
  const tokens: Array<GlobToken> = [];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "\\" && i + 1 < pattern.length) {
      tokens.push({ kind: "char", ch: pattern[i + 1]! });
      i += 2;
      continue;
    }
    if (ch === "[") {
      const parsed = parseBracketClass(pattern, i);
      if (parsed !== null) {
        tokens.push(parsed.token);
        i = parsed.nextIndex;
        continue;
      }
      tokens.push({ kind: "char", ch });
      i += 1;
      continue;
    }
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
      } else if (token.kind === "class") {
        for (let ci = 1; ci <= n; ci += 1) {
          if (prev[ci - 1] === 1 && matchesCharClass(token, candidate[ci - 1]!)) {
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
    // Strip unescaped trailing spaces/tabs per gitignore(5), preserving `\ `.
    let end = rawLine.length;
    while (end > 0 && (rawLine[end - 1] === " " || rawLine[end - 1] === "\t")) {
      let backslashes = 0;
      let idx = end - 2;
      while (idx >= 0 && rawLine[idx] === "\\") {
        backslashes += 1;
        idx -= 1;
      }
      if (backslashes % 2 === 1) {
        break;
      }
      end -= 1;
    }
    const line = rawLine.slice(0, end);
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    const negated = line.startsWith("!");
    let pattern = negated ? line.slice(1) : line;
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

export const collectWorkFiles = async (
  workDir: string,
  excludeRelativePaths?: ReadonlySet<string>,
  studioRoot?: ContainmentRoot,
): Promise<WalkWorkFilesResult> => {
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
  let verifiedWorkRoot: ContainmentRoot;
  try {
    if (studioRoot !== undefined) {
      assertContainedPath(studioRoot, workDir, { rejectSymlinks: true });
    }
    workReal = realpathSync.native(workDir);
    verifiedWorkRoot = verifyContainmentRoot(workReal);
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
  const breathe = makeBreather();

  const walk = async (
    dir: string,
    relPrefix: string,
    depth: number,
    inheritedRules: ReadonlyArray<GitignoreRule>,
  ): Promise<void> => {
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
      await breathe();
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
        await walk(fullPath, rel, depth + 1, activeRules);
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
        const verified = assertContainedPath(verifiedWorkRoot, fullPath, {
          rejectSymlinks: true,
        });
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

  await walk(workReal, "", 0, []);
  return { workReal, files: discovered, truncated, skippedRegularFiles, retryableWalkErrors };
};

export type LocatedWorkFile =
  | { readonly kind: "found"; readonly workReal: string; readonly file: DiscoveredWorkFile }
  /** No such file, or not a regular one. */
  | { readonly kind: "none" }
  | { readonly kind: "outside" }
  | { readonly kind: "symlink" }
  | { readonly kind: "too_large" }
  /** It, or a folder on the way to it, does not let us in. */
  | { readonly kind: "unreadable" }
  /** There, but in a place or of a kind `collectWorkFiles` leaves out; `part` is what it goes by. */
  | { readonly kind: "left_out"; readonly part: string };

/** `given` as the parts of a path below the folder, or `null` when it leads out of it. */
const partsBelow = (roots: ReadonlyArray<string>, given: string): ReadonlyArray<string> | null => {
  const root = roots.find((each) => given === each || given.startsWith(`${each}${path.sep}`));
  if (path.isAbsolute(given) && root === undefined) {
    return null;
  }
  const parts = path
    .normalize(root === undefined ? given : given.slice(root.length + 1))
    .split(path.sep)
    .filter((part) => part !== "" && part !== ".");
  return parts.includes("..") ? null : parts;
};

/**
 * One file of a run's folder by the path its agent gave, relative or whole, under
 * the very rules `collectWorkFiles` scans by, without scanning: a checkout may
 * hold any number of files.
 */
export const locateWorkFile = (workDir: string, given: string): LocatedWorkFile => {
  try {
    return locateReadableWorkFile(workDir, given);
  } catch {
    return { kind: "unreadable" };
  }
};

/** Throws for a folder that can't be listed, or whose files can't be looked at. */
const locateReadableWorkFile = (workDir: string, given: string): LocatedWorkFile => {
  let workReal: string;
  try {
    if (!lstatSync(workDir).isDirectory()) {
      return { kind: "none" };
    }
    workReal = realpathSync.native(workDir);
  } catch {
    return { kind: "none" };
  }
  const parts = partsBelow([workReal, path.resolve(workDir)], given);
  if (parts === null) {
    return { kind: "outside" };
  }
  let dir = workReal;
  let relPrefix = "";
  let rules: ReadonlyArray<GitignoreRule> = [];
  for (const [depth, part] of parts.entries()) {
    const names = readdirSync(dir);
    if (depth > studioMaxScanDepth || (depth > 0 && isClonedGitRepository(dir, names))) {
      return { kind: "left_out", part: relPrefix };
    }
    if (names.includes(".gitignore")) {
      rules = [...rules, ...loadGitignoreRules(dir, relPrefix)];
    }
    // The name as it is on disk, or a disk that ignores case would give one file two names.
    const name =
      names.find((each) => each === part) ??
      names.find((each) => each.normalize("NFC") === part.normalize("NFC"));
    const stat = name === undefined ? undefined : lstatIfExists(path.join(dir, name));
    if (name === undefined || stat === undefined) {
      return { kind: "none" };
    }
    if (stat.isSymbolicLink()) {
      return { kind: "symlink" };
    }
    const fullPath = path.join(dir, name);
    const rel = relPrefix.length > 0 ? `${relPrefix}/${name}` : name;
    const isLast = depth === parts.length - 1;
    if (isLast ? !stat.isFile() : !stat.isDirectory()) {
      return { kind: "none" };
    }
    if (
      alwaysIgnoredEntryNames.has(name) ||
      isIgnoredFileName(name) ||
      (!isLast && ignoredDirNames.has(name)) ||
      isIgnoredByGitignore(rel, name, !isLast, rules)
    ) {
      return { kind: "left_out", part: rel };
    }
    if (!isLast) {
      dir = fullPath;
      relPrefix = rel;
      continue;
    }
    if (stat.size > studioMaxFileBytes) {
      return { kind: "too_large" };
    }
    if (rel.length > 1024) {
      return { kind: "left_out", part: rel };
    }
    return {
      kind: "found",
      workReal,
      file: {
        absolutePath: fullPath,
        relativePath: rel,
        displayName: sanitizeAttachmentName(name),
        sizeBytes: stat.size,
        dev: stat.dev,
        ino: stat.ino,
      },
    };
  }
  return { kind: "none" };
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
