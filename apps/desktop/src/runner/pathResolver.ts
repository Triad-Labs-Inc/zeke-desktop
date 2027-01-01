import { execFile } from "node:child_process";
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
 * - Runs the login-shell probe asynchronously (never blocking the runner event
 *   loop with `execFileSync`), deduplicates concurrent probes per `(shell, home)`,
 *   and retries failed/timed-out probes after a short backoff.
 * - Never leaks `ELECTRON_RUN_AS_NODE` or cross-provider API keys into child
 *   processes (each adapter opts in to its own env vars through `providerEnv.ts`).
 */

const loginShellProbeTimeoutMs = 2_000;
const failedProbeBackoffMs = 30_000;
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

export const allowlistedEnvKeys = [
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
  "ALL_PROXY",
  "all_proxy",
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

interface CachedShellPathEntry {
  readonly value: string | null;
  readonly retryAfterMs: number;
}

const cachedShellPaths = new Map<string, CachedShellPathEntry>();
const inFlightShellProbes = new Map<string, Promise<string | undefined>>();

const readCachedShellPath = (cacheKey: string): string | undefined => {
  const entry = cachedShellPaths.get(cacheKey);
  return entry?.value ?? undefined;
};

/**
 * Asynchronously probes an allowlisted login shell for its `PATH` with a hard
 * 2s timeout, deduplicated and cached per `(shell, home)`. Failed probes back
 * off for 30s rather than poisoning the cache forever. Never throws.
 */
export const probeLoginShellPath = (options?: {
  readonly shell?: string;
  readonly timeoutMs?: number;
  readonly home?: string;
  readonly forceRefresh?: boolean;
}): Promise<string | undefined> => {
  if (process.platform === "win32") {
    return Promise.resolve(undefined);
  }
  const shell = resolveSafeLoginShell(options?.shell ?? process.env.SHELL);
  const home = options?.home ?? homedir();
  const cacheKey = `${shell}\0${home}`;
  const now = Date.now();
  const cached = cachedShellPaths.get(cacheKey);
  if (!options?.forceRefresh && cached !== undefined) {
    if (cached.value !== null || now < cached.retryAfterMs) {
      return Promise.resolve(cached.value ?? undefined);
    }
  }
  if (!options?.forceRefresh) {
    const existing = inFlightShellProbes.get(cacheKey);
    if (existing !== undefined) {
      return existing;
    }
  }

  const timeout = options?.timeoutMs ?? loginShellProbeTimeoutMs;
  const promise = new Promise<string | undefined>((resolve) => {
    execFile(
      shell,
      ["-lc", `printf "${pathSentinelStart}%s${pathSentinelEnd}" "$PATH"`],
      {
        timeout,
        encoding: "utf8",
        env: {
          HOME: home,
          USER: process.env.USER ?? "",
          SHELL: shell,
          TERM: "dumb",
        },
        maxBuffer: 64 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error !== null) {
          cachedShellPaths.set(cacheKey, {
            value: null,
            retryAfterMs: Date.now() + failedProbeBackoffMs,
          });
          resolve(undefined);
          return;
        }
        const extracted = extractDelimitedPath(stdout ?? "");
        cachedShellPaths.set(
          cacheKey,
          extracted !== undefined
            ? { value: extracted, retryAfterMs: Number.POSITIVE_INFINITY }
            : { value: null, retryAfterMs: Date.now() + failedProbeBackoffMs },
        );
        resolve(extracted);
      },
    );
  }).finally(() => {
    if (inFlightShellProbes.get(cacheKey) === promise) {
      inFlightShellProbes.delete(cacheKey);
    }
  });
  inFlightShellProbes.set(cacheKey, promise);
  return promise;
};

/**
 * Asynchronously resolves a Finder-safe `PATH` by warming the cached login-shell
 * probe and merging it with `currentPath` and standard macOS/Unix bin dirs.
 */
export const resolveFinderSafePathAsync = async (options?: {
  readonly forceRefresh?: boolean;
  readonly currentPath?: string;
  readonly home?: string;
  readonly shell?: string;
  readonly skipShellProbe?: boolean;
}): Promise<string> => {
  const home = options?.home ?? homedir();
  const shellPath = options?.skipShellProbe
    ? undefined
    : await probeLoginShellPath({
        home,
        ...(options?.shell !== undefined ? { shell: options.shell } : {}),
        ...(options?.forceRefresh !== undefined ? { forceRefresh: options.forceRefresh } : {}),
      });
  return mergePathEntries([
    shellPath,
    options?.currentPath ?? process.env.PATH,
    fallbackBinDirectories(home),
  ]);
};

/**
 * Synchronous, non-blocking Finder-safe `PATH` merger using any previously
 * cached login-shell `PATH` (never invoking `execFileSync`).
 */
export const resolveFinderSafePath = (options?: {
  readonly currentPath?: string;
  readonly home?: string;
  readonly shell?: string;
  readonly skipShellProbe?: boolean;
}): string => {
  const home = options?.home ?? homedir();
  const shell = resolveSafeLoginShell(options?.shell ?? process.env.SHELL);
  const shellPath = options?.skipShellProbe ? undefined : readCachedShellPath(`${shell}\0${home}`);
  return mergePathEntries([
    shellPath,
    options?.currentPath ?? process.env.PATH,
    fallbackBinDirectories(home),
  ]);
};

/**
 * Builds an allowlisted child-process environment.
 * Guarantees `ELECTRON_RUN_AS_NODE` is NEVER inherited by spawned CLI tools.
 * Provider credentials are opted in per harness (`pickProviderEnv`) via `extraEnv`.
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
  const explicitHome =
    typeof source.HOME === "string" && source.HOME.trim().length > 0 ? source.HOME : undefined;
  env.PATH =
    options?.resolvedPath ??
    resolveFinderSafePath({
      ...(source.PATH !== undefined ? { currentPath: source.PATH } : {}),
      ...(explicitHome !== undefined ? { home: explicitHome } : {}),
      ...(source.SHELL !== undefined ? { shell: source.SHELL } : {}),
    });
  if (options?.extraEnv !== undefined) {
    for (const [key, value] of Object.entries(options.extraEnv)) {
      // Windows env names ignore case, so any spelling would reach the child.
      if (key.toUpperCase() === "ELECTRON_RUN_AS_NODE") {
        continue;
      }
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }
  }
  return env;
};
