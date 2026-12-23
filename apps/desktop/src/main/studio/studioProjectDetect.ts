import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Pure filesystem classifier distinguishing real repositories and scaffolded
 * multi-file code projects from throwaway helper scripts or document folders
 * (Paper boards 01, 02, R2, R3).
 */

export type DetectedProjectKind = "cloned" | "created";

export interface DetectedProjectFolder {
  readonly absolutePath: string;
  readonly name: string;
  readonly kind: DetectedProjectKind;
  /** `true` when `.git` is a file (submodule or linked worktree) rather than a real directory. */
  readonly hasGitFile: boolean;
}

const maxGitConfigBytes = 1024 * 1024;
const maxCodeProbeEntries = 120;
const maxCodeProbeEntriesPerDir = 32;
const maxCodeProbeDepth = 3;

/** Directories ignored when probing inside a candidate project or walking `work/`. */
export const studioIgnoredProjectDirs = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "__pycache__",
  ".venv",
  "venv",
  ".tox",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".zeke-versions",
  ".DS_Store",
  "target",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".astro",
  ".turbo",
  ".parcel-cache",
  ".cache",
  ".vite",
  ".gradle",
  ".mvn",
  "Pods",
  ".dart_tool",
  ".zig-cache",
  "zig-out",
  "coverage",
  ".nyc_output",
]);

/** Unambiguous project manifests (require at least 1 code file or source directory). */
const strongProjectManifests = new Set([
  "package.json",
  "Cargo.toml",
  "go.mod",
  "pyproject.toml",
  "setup.py",
  "setup.cfg",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "Gemfile",
  "composer.json",
  "mix.exs",
  "Package.swift",
  "CMakeLists.txt",
  "pubspec.yaml",
  "deno.json",
  "deno.jsonc",
  "bunfig.toml",
  "flake.nix",
  "project.clj",
  "deps.edn",
  "stack.yaml",
  "cabal.project",
  "build.zig",
  "meson.build",
  "tsconfig.json",
]);

const strongManifestSuffixes = [".csproj", ".fsproj", ".vbproj", ".sln", ".xcodeproj"];

/** Weaker manifests that only signal a real code project when paired with multiple code files or a source dir. */
const weakProjectManifests = new Set(["requirements.txt", "Makefile"]);

const commonSourceDirs = new Set([
  "src",
  "app",
  "lib",
  "cmd",
  "pkg",
  "packages",
  "crates",
  "pages",
  "components",
  "server",
  "client",
  "web",
  "api",
]);

const codeFileExtensions = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".kt",
  ".kts",
  ".swift",
  ".c",
  ".cc",
  ".cpp",
  ".cxx",
  ".h",
  ".hh",
  ".hpp",
  ".cs",
  ".fs",
  ".rb",
  ".php",
  ".ex",
  ".exs",
  ".erl",
  ".zig",
  ".dart",
  ".scala",
  ".clj",
  ".cljs",
  ".hs",
  ".ml",
  ".mli",
  ".vue",
  ".svelte",
  ".astro",
  ".html",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".sh",
  ".bash",
  ".zsh",
  ".sql",
  ".prisma",
  ".graphql",
  ".proto",
]);

const safeLstat = (target: string) => {
  try {
    return lstatSync(target);
  } catch {
    return null;
  }
};

const safeReaddir = (dir: string): ReadonlyArray<string> => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

const hasStrongManifest = (names: ReadonlyArray<string>): boolean =>
  names.some(
    (name) =>
      strongProjectManifests.has(name) ||
      strongManifestSuffixes.some((suffix) => name.endsWith(suffix) && name.length > suffix.length),
  );

const hasWeakManifest = (names: ReadonlyArray<string>): boolean =>
  names.some((name) => weakProjectManifests.has(name));

const isCodeFileName = (name: string): boolean => {
  const ext = path.extname(name).toLowerCase();
  return ext.length > 0 && codeFileExtensions.has(ext);
};

/**
 * Whether `dir` is a repository fetched from elsewhere: its Git config names a
 * remote, or `.git` is a file (as in a submodule or linked worktree).
 */
export const isClonedGitRepository = (dir: string, names?: ReadonlyArray<string>): boolean => {
  const entries = names ?? safeReaddir(dir);
  if (!entries.includes(".git")) {
    return false;
  }
  const gitPath = path.join(dir, ".git");
  const gitStat = safeLstat(gitPath);
  if (gitStat === null || gitStat.isSymbolicLink()) {
    return false;
  }
  if (gitStat.isFile()) {
    return true;
  }
  if (!gitStat.isDirectory()) {
    return false;
  }
  const configPath = path.join(gitPath, "config");
  const configStat = safeLstat(configPath);
  if (
    configStat === null ||
    configStat.isSymbolicLink() ||
    !configStat.isFile() ||
    configStat.size > maxGitConfigBytes
  ) {
    return false;
  }
  try {
    return /^\s*\[remote\s/m.test(readFileSync(configPath, "utf8"));
  } catch {
    return false;
  }
};

/** Whether `dir` has a `.git` file (submodule or linked worktree). */
export const hasGitPointerFile = (dir: string): boolean => {
  const gitStat = safeLstat(path.join(dir, ".git"));
  return gitStat !== null && !gitStat.isSymbolicLink() && gitStat.isFile();
};

/** Whether `dir` currently holds a Git lock file indicating an in-progress clone or checkout. */
export const hasActiveGitLock = (dir: string): boolean => {
  const gitPath = path.join(dir, ".git");
  const gitStat = safeLstat(gitPath);
  if (gitStat === null || !gitStat.isDirectory()) {
    return false;
  }
  return (
    safeLstat(path.join(gitPath, "index.lock")) !== null ||
    safeLstat(path.join(gitPath, "shallow.lock")) !== null ||
    safeLstat(path.join(gitPath, "HEAD.lock")) !== null
  );
};

/** Whether `dir` is a local Git repository (`git init`) with at least one non-`.git` entry. */
export const isLocalGitRepository = (dir: string, names?: ReadonlyArray<string>): boolean => {
  const entries = names ?? safeReaddir(dir);
  if (!entries.includes(".git") || isClonedGitRepository(dir, entries)) {
    return false;
  }
  const gitStat = safeLstat(path.join(dir, ".git"));
  if (gitStat === null || gitStat.isSymbolicLink() || !gitStat.isDirectory()) {
    return false;
  }
  return entries.some((name) => name !== ".git" && name !== ".DS_Store");
};

const probeCodeContent = (
  rootDir: string,
  rootNames: ReadonlyArray<string>,
): { readonly codeFiles: number; readonly hasSourceDir: boolean } => {
  let codeFiles = 0;
  let hasSourceDir = false;
  let visited = 0;

  // Check ALL top-level entries first (breadth-first) so a large sibling folder
  // like `assets/` can never starve `src/` or top-level source files.
  const queue: Array<{ readonly dir: string; readonly depth: number }> = [];
  for (const name of rootNames) {
    if (studioIgnoredProjectDirs.has(name) || name.startsWith(".")) {
      continue;
    }
    const fullPath = path.join(rootDir, name);
    const stat = safeLstat(fullPath);
    if (stat === null || stat.isSymbolicLink()) {
      continue;
    }
    if (stat.isDirectory()) {
      if (commonSourceDirs.has(name)) {
        hasSourceDir = true;
      }
      queue.push({ dir: fullPath, depth: 1 });
    } else if (stat.isFile() && isCodeFileName(name)) {
      codeFiles += 1;
    }
    if (codeFiles >= 2 && hasSourceDir) {
      return { codeFiles, hasSourceDir };
    }
  }

  const targetCodeFiles = hasSourceDir ? 1 : 2;
  let head = 0;
  while (head < queue.length && visited < maxCodeProbeEntries && codeFiles < targetCodeFiles) {
    const current = queue[head++]!;
    let perDirCount = 0;
    for (const name of safeReaddir(current.dir)) {
      if (
        visited >= maxCodeProbeEntries ||
        perDirCount >= maxCodeProbeEntriesPerDir ||
        codeFiles >= targetCodeFiles
      ) {
        break;
      }
      if (studioIgnoredProjectDirs.has(name) || name.startsWith(".")) {
        continue;
      }
      visited += 1;
      perDirCount += 1;
      const fullPath = path.join(current.dir, name);
      const stat = safeLstat(fullPath);
      if (stat === null || stat.isSymbolicLink()) {
        continue;
      }
      if (stat.isDirectory()) {
        if (current.depth < maxCodeProbeDepth) {
          queue.push({ dir: fullPath, depth: current.depth + 1 });
        }
      } else if (stat.isFile() && isCodeFileName(name)) {
        codeFiles += 1;
      }
    }
  }

  return { codeFiles, hasSourceDir };
};

/**
 * Whether `dir` is a scaffolded/created multi-file code project (as opposed to
 * a throwaway helper script or a folder of documents/images).
 */
export const isScaffoldedCodeProject = (dir: string, names?: ReadonlyArray<string>): boolean => {
  const dirStat = safeLstat(dir);
  if (dirStat === null || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return false;
  }
  const entries = names ?? safeReaddir(dir);
  if (entries.length === 0) {
    return false;
  }
  if (isClonedGitRepository(dir, entries)) {
    return false;
  }
  if (isLocalGitRepository(dir, entries)) {
    return true;
  }
  const strong = hasStrongManifest(entries);
  const weak = !strong && hasWeakManifest(entries);
  if (!strong && !weak) {
    return false;
  }
  const { codeFiles, hasSourceDir } = probeCodeContent(dir, entries);
  if (strong) {
    return codeFiles >= 1 || hasSourceDir;
  }
  return codeFiles >= 2 || (codeFiles >= 1 && hasSourceDir);
};

/** Classifies a directory as `"cloned"`, `"created"`, or `null` (not a codebase). */
export const classifyProjectFolder = (
  dir: string,
  names?: ReadonlyArray<string>,
): DetectedProjectKind | null => {
  const dirStat = safeLstat(dir);
  if (dirStat === null || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return null;
  }
  const entries = names ?? safeReaddir(dir);
  if (isClonedGitRepository(dir, entries)) {
    return "cloned";
  }
  if (isScaffoldedCodeProject(dir, entries)) {
    return "created";
  }
  return null;
};

const matchesKindFilter = (
  kind: DetectedProjectKind | null,
  options: { readonly includeCloned: boolean; readonly includeCreated: boolean },
): kind is DetectedProjectKind =>
  (kind === "cloned" && options.includeCloned) || (kind === "created" && options.includeCreated);

/**
 * Scans direct non-symlink child directories of `parentDir` (e.g. a configured
 * managed Codebases root) and returns those matching the requested kinds.
 */
export const scanDirectChildProjects = (
  parentDir: string,
  options: {
    readonly includeCloned: boolean;
    readonly includeCreated: boolean;
    readonly ignoreNames?: ReadonlySet<string>;
  },
): ReadonlyArray<DetectedProjectFolder> => {
  if (!options.includeCloned && !options.includeCreated) {
    return [];
  }
  const parentStat = safeLstat(parentDir);
  if (parentStat === null || parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    return [];
  }
  const found: Array<DetectedProjectFolder> = [];
  for (const name of safeReaddir(parentDir).toSorted()) {
    if (
      name.startsWith(".") ||
      studioIgnoredProjectDirs.has(name) ||
      options.ignoreNames?.has(name) === true
    ) {
      continue;
    }
    const fullPath = path.join(parentDir, name);
    const stat = safeLstat(fullPath);
    if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) {
      continue;
    }
    const kind = classifyProjectFolder(fullPath);
    if (matchesKindFilter(kind, options)) {
      found.push({
        absolutePath: fullPath,
        name,
        kind,
        hasGitFile: hasGitPointerFile(fullPath),
      });
    }
  }
  return found;
};

/**
 * Scans subdirectories of a chat's `work/` folder (up to depth 2) for cloned
 * repositories and scaffolded projects. Stops descending into a matched project
 * so nested packages or submodules inside a repo are never split out.
 */
export const scanWorkDirProjects = (
  workDir: string,
  options: {
    readonly includeCloned: boolean;
    readonly includeCreated: boolean;
    readonly maxDepth?: number;
  },
): ReadonlyArray<DetectedProjectFolder> => {
  if (!options.includeCloned && !options.includeCreated) {
    return [];
  }
  const rootStat = safeLstat(workDir);
  if (rootStat === null || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return [];
  }
  const maxDepth = options.maxDepth ?? 2;
  const found: Array<DetectedProjectFolder> = [];

  const visit = (dir: string, depth: number): void => {
    for (const name of safeReaddir(dir).toSorted()) {
      if (name.startsWith(".") || studioIgnoredProjectDirs.has(name)) {
        continue;
      }
      const fullPath = path.join(dir, name);
      const stat = safeLstat(fullPath);
      if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) {
        continue;
      }
      const kind = classifyProjectFolder(fullPath);
      if (kind !== null) {
        if (matchesKindFilter(kind, options)) {
          found.push({
            absolutePath: fullPath,
            name,
            kind,
            hasGitFile: hasGitPointerFile(fullPath),
          });
        }
        // Never descend into a detected repository/project even if its kind is filtered out.
        continue;
      }
      if (depth < maxDepth) {
        visit(fullPath, depth + 1);
      }
    }
  };

  visit(workDir, 1);
  return found;
};
