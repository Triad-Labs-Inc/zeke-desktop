import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";

/**
 * Finder-safe `PATH` resolver and child environment sanitizer for spawning
 * user-installed CLI harnesses (`claude`, `codex`, `agy`).
 *
 * Security & performance invariants:
 * - Restricts the login-shell probe to canonical POSIX shell binaries.
 * - Wraps `printf` output with sentinel delimiters so shell startup banners
 *   never corrupt `PATH`.
 * - Caches the login-shell probe result per `(shell, home)` so spawning child
 *   processes never re-runs synchronous `execFileSync`.
 * - Never leaks `ELECTRON_RUN_AS_NODE` or cross-provider API keys into child
 *   processes (each adapter opts in to its own env vars via `extraEnv`).
 */

const loginShellProbeTimeoutMs = 2_000;
const pathSentinelStart = "__ZEKE_PATH_START__";
const pathSentinelEnd = "__ZEKE_PATH_END__";

const allowedLoginShells: ReadonlySet<string> = new Set([
  "/bin/zsh",
  "/bin/bash",
  "/bin/sh",
  "/usr/bin/zsh",
  "/usr/bin/bash",
  "/opt/homebrew/bin/zsh",
  "/opt/homebrew/bin/bash",
  "/usr/local/bin/zsh",
  "/usr/local/bin/bash",
]);

const allowlistedEnvKeys = [
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TERM",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
] as const;

export const fallbackBinDirectories = (home = homedir()): ReadonlyArray<string> => [
  path.join(home, ".local", "bin"),
  "/opt/homebrew/bin",
  "/opt/homebrew/sbin",
  "/usr/local/bin",
  path.join(home, ".npm-global", "bin"),
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
];

/** Deduplicates `PATH` entries while preserving priority order. */
export const mergePathEntries = (
  sources: ReadonlyArray<string | ReadonlyArray<string> | undefined>,
): string => {
  const seen = new Set<string>();
  const ordered: Array<string> = [];
  for (const source of sources) {
    if (source === undefined) {
      continue;
    }
    const parts = typeof source === "string" ? source.split(path.delimiter) : source;
    for (const raw of parts) {
      const entry = raw.trim();
      if (
        entry.length === 0 ||
        entry.includes("\n") ||
        entry.includes("\r") ||
        entry.includes("\0")
      ) {
        continue;
      }
      if (seen.has(entry)) {
        continue;
      }
      seen.add(entry);
      ordered.push(entry);
    }
  }
  return ordered.join(path.delimiter);
};

/** Extracts the sentinel-delimited `PATH` string, ignoring any shell startup noise. */
export const extractDelimitedPath = (stdout: string): string | undefined => {
  const start = stdout.lastIndexOf(pathSentinelStart);
  if (start === -1) {
    return undefined;
  }
  const valueStart = start + pathSentinelStart.length;
  const end = stdout.indexOf(pathSentinelEnd, valueStart);
  if (end === -1) {
    return undefined;
  }
  const extracted = stdout.slice(valueStart, end).trim();
  if (
    extracted.length === 0 ||
    extracted.includes("\n") ||
    extracted.includes("\r") ||
    extracted.includes("\0")
  ) {
    return undefined;
  }
  return extracted;
};

const resolveSafeLoginShell = (candidate: string | undefined): string => {
  if (candidate !== undefined && allowedLoginShells.has(candidate)) {
    return candidate;
  }
  return process.platform === "darwin" ? "/bin/zsh" : "/bin/sh";
};

const cachedShellPaths = new Map<string, string | null>();

/**
 * Probes an allowlisted login shell for its `PATH` with a hard 2s timeout,
 * cached per `(shell, home)`. Never throws.
 */
export const probeLoginShellPath = (options?: {
  readonly shell?: string;
  readonly timeoutMs?: number;
  readonly home?: string;
  readonly forceRefresh?: boolean;
}): string | undefined => {
  if (process.platform === "win32") {
    return undefined;
  }
  const shell = resolveSafeLoginShell(options?.shell ?? process.env.SHELL);
  const home = options?.home ?? homedir();
  const cacheKey = `${shell}\0${home}`;
  if (!options?.forceRefresh && cachedShellPaths.has(cacheKey)) {
    return cachedShellPaths.get(cacheKey) ?? undefined;
  }

  const timeout = options?.timeoutMs ?? loginShellProbeTimeoutMs;
  try {
    const output = execFileSync(
      shell,
      ["-lc", `printf "${pathSentinelStart}%s${pathSentinelEnd}" "$PATH"`],
      {
        timeout,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env: {
          HOME: home,
          USER: process.env.USER ?? "",
          SHELL: shell,
          TERM: "dumb",
        },
        maxBuffer: 64 * 1024,
      },
    );
    const extracted = extractDelimitedPath(output);
    cachedShellPaths.set(cacheKey, extracted ?? null);
    return extracted;
  } catch {
    cachedShellPaths.set(cacheKey, null);
    return undefined;
  }
};

export const resolveFinderSafePath = (options?: {
  readonly forceRefresh?: boolean;
  readonly currentPath?: string;
  readonly home?: string;
  readonly skipShellProbe?: boolean;
}): string => {
  const home = options?.home ?? homedir();
  const shellPath = options?.skipShellProbe
    ? undefined
    : probeLoginShellPath({
        home,
        ...(options?.forceRefresh !== undefined ? { forceRefresh: options.forceRefresh } : {}),
      });
  return mergePathEntries([
    shellPath,
    options?.currentPath ?? process.env.PATH,
    fallbackBinDirectories(home),
  ]);
};

/**
 * Builds an allowlisted child-process environment.
 * Guarantees `ELECTRON_RUN_AS_NODE` is NEVER inherited by spawned CLI tools.
 * Provider-specific credentials/config paths are opted in per adapter via `extraEnv`.
 */
export const buildSanitizedChildEnv = (options?: {
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly extraEnv?: Readonly<Record<string, string | undefined>>;
  readonly resolvedPath?: string;
}): Record<string, string> => {
  const source = options?.baseEnv ?? process.env;
  const env: Record<string, string> = {};
  for (const key of allowlistedEnvKeys) {
    const value = source[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  env.PATH =
    options?.resolvedPath ??
    resolveFinderSafePath(source.PATH === undefined ? undefined : { currentPath: source.PATH });
  if (options?.extraEnv !== undefined) {
    for (const [key, value] of Object.entries(options.extraEnv)) {
      if (key === "ELECTRON_RUN_AS_NODE") {
        continue;
      }
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }
  }
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
};
