import type { RunnerModelInfo, RunnerProviderCapability, StudioProvider } from "@zeke/shared";
import { execFile } from "node:child_process";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import semver from "semver";
import { resolveFinderSafePath } from "../pathResolver.ts";
import { buildProviderChildEnv, isRecord } from "./adapterUtils.ts";
import {
  defaultDiscoverProviderModels,
  defaultModelProbeTimeoutForProvider,
  type ProviderModelDiscoverer,
} from "./modelDiscovery.ts";
import { validateGoogleAuthUrl } from "./pathContainment.ts";

/**
 * 4-state local CLI discovery and native auth status probes for Studio's
 * three ToS-compliant user-installed harnesses (`claude`, `codex`, `agy`).
 *
 * Security & privacy invariants:
 * - Never auto-installs or downloads any CLI silently; returns exact vendor
 *   install and login commands for explicit user consent.
 * - Never reads, stores, or logs provider tokens, cookies, or personal emails
 *   returned by auth status commands.
 * - Runs all probes with `shell: false`, bounded timeouts, and sanitized env
 *   (zero `ELECTRON_RUN_AS_NODE`).
 */

interface ProviderCliMetadata {
  readonly binaryName: string;
  readonly minimumVersion: string;
  readonly installCommand: string;
  readonly authCommand: string;
  readonly models: ReadonlyArray<string>;
  readonly extraCandidates: (home: string) => ReadonlyArray<string>;
}

const providerMetadata: Readonly<Record<StudioProvider, ProviderCliMetadata>> = {
  "claude-code": {
    binaryName: "claude",
    minimumVersion: "2.0.0",
    installCommand: "curl -fsSL https://claude.ai/install.sh | bash",
    authCommand: "claude auth login",
    models: ["claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5"],
    extraCandidates: (home) => [path.join(home, ".local", "bin", "claude")],
  },
  codex: {
    binaryName: "codex",
    minimumVersion: "0.100.0",
    installCommand: "npm install -g @openai/codex",
    authCommand: "codex login",
    models: ["gpt-5.4", "gpt-5.3-codex"],
    extraCandidates: () => ["/opt/homebrew/bin/codex", "/usr/local/bin/codex"],
  },
  antigravity: {
    binaryName: "agy",
    minimumVersion: "1.5.1",
    installCommand: "Download Antigravity (>= 1.5.1) from https://antigravity.google/download",
    authCommand: "agy login",
    models: ["gemini-3.1-pro", "gemini-3-flash"],
    extraCandidates: (home) => [
      "/Applications/Antigravity.app/Contents/Resources/app/bin/agy",
      path.join(home, ".antigravity", "bin", "agy"),
      path.join(home, ".local", "bin", "agy"),
    ],
  },
};

export interface CliExecResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export interface CliDiscoveryDeps {
  readonly execProbe?: (
    binary: string,
    args: ReadonlyArray<string>,
    options: {
      readonly env: NodeJS.ProcessEnv;
      readonly timeoutMillis: number;
    },
  ) => Promise<CliExecResult>;
  readonly findBinary?: (provider: StudioProvider, searchPath: string) => string | null;
  readonly resolvedPath?: () => string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly probeTimeoutMillis?: number;
  readonly modelProbeTimeoutMillis?: number;
  readonly discoverModels?: ProviderModelDiscoverer;
}

const defaultProbeTimeoutMillis = 5_000;
const defaultReadyCacheTtlMillis = 15_000;

/** Verifies `candidate` is an executable regular file (never a directory on `PATH`). */
const isExecutableFile = (candidate: string): boolean => {
  try {
    if (!statSync(candidate).isFile()) {
      return false;
    }
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
};

export const findCliBinary = (
  provider: StudioProvider,
  searchPath: string,
  home = homedir(),
): string | null => {
  const meta = providerMetadata[provider];
  const pathDirs = searchPath
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  for (const dir of pathDirs) {
    const candidate = path.join(dir, meta.binaryName);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  for (const candidate of meta.extraCandidates(home)) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
};

export const defaultExecProbe = (
  binary: string,
  args: ReadonlyArray<string>,
  options: { readonly env: NodeJS.ProcessEnv; readonly timeoutMillis: number },
): Promise<CliExecResult> =>
  new Promise<CliExecResult>((resolve) => {
    execFile(
      binary,
      [...args],
      {
        env: options.env,
        timeout: options.timeoutMillis,
        maxBuffer: 256 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ exitCode: 0, stdout, stderr, timedOut: false });
          return;
        }
        const killedByTimeout = Boolean(error.killed) && error.signal === "SIGTERM";
        const numericCode = typeof error.code === "number" ? error.code : 1;
        resolve({
          exitCode: killedByTimeout ? null : numericCode,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          timedOut: killedByTimeout,
        });
      },
    );
  });

/** Extracts the first semantic version (`x.y.z`) from CLI `--version` output. */
export const parseCliVersion = (output: string): string | null => {
  const match = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(output);
  if (match === null) {
    return null;
  }
  const coerced = semver.valid(match[1]) ?? semver.coerce(match[1])?.version;
  return coerced ?? null;
};

const parseClaudeAuthStatus = (result: CliExecResult): { readonly signedIn: boolean } => {
  if (result.timedOut || result.exitCode !== 0) {
    return { signedIn: false };
  }
  try {
    const parsed: unknown = JSON.parse(result.stdout);
    if (!isRecord(parsed)) {
      return { signedIn: false };
    }
    return { signedIn: parsed.loggedIn === true };
  } catch {
    return { signedIn: false };
  }
};

const parseCodexAuthStatus = (result: CliExecResult): { readonly signedIn: boolean } => {
  if (result.timedOut || result.exitCode !== 0) {
    return { signedIn: false };
  }
  const combined = `${result.stdout}\n${result.stderr}`.toLowerCase();
  if (
    combined.includes("not logged in") ||
    combined.includes("logged out") ||
    combined.includes("unauthenticated") ||
    combined.includes("no active")
  ) {
    return { signedIn: false };
  }
  return { signedIn: combined.includes("logged in") || combined.includes("authenticated") };
};

const extractValidatedGoogleAuthUrl = (text: string): string | null => {
  for (const match of text.matchAll(/https:\/\/[^\s"'<>]+/g)) {
    const cleaned = match[0].replace(/[),.;:!?]+$/, "");
    const validated = validateGoogleAuthUrl(cleaned);
    if (validated !== null) {
      return validated;
    }
  }
  return null;
};

const parseAntigravityAuthStatus = (
  result: CliExecResult,
): { readonly signedIn: boolean; readonly authUrl: string | null } => {
  const combined = `${result.stdout}\n${result.stderr}`;
  const authUrl = extractValidatedGoogleAuthUrl(combined);
  if (result.timedOut || result.exitCode !== 0 || authUrl !== null) {
    return { signedIn: false, authUrl };
  }
  const lower = combined.toLowerCase();
  if (
    lower.includes("not logged in") ||
    lower.includes("not signed in") ||
    lower.includes("signed out") ||
    lower.includes("logged out") ||
    lower.includes("unauthenticated")
  ) {
    return { signedIn: false, authUrl: null };
  }
  const positiveAuth =
    lower.includes("authenticated") ||
    lower.includes("signed in") ||
    lower.includes("logged in") ||
    lower.includes("ready");
  return { signedIn: positiveAuth, authUrl: null };
};

const buildCapability = (
  provider: StudioProvider,
  overrides: {
    readonly status: RunnerProviderCapability["status"];
    readonly binaryPath: string | null;
    readonly version: string | null;
    readonly configDir: string | null;
    readonly detail: string;
    readonly modelInfos?: ReadonlyArray<RunnerModelInfo> | null;
  },
): RunnerProviderCapability => {
  const meta = providerMetadata[provider];
  const discovered =
    overrides.modelInfos !== undefined &&
    overrides.modelInfos !== null &&
    overrides.modelInfos.length > 0
      ? overrides.modelInfos
      : undefined;
  return {
    provider,
    status: overrides.status,
    binaryPath: overrides.binaryPath,
    version: overrides.version,
    minimumVersion: meta.minimumVersion,
    configDir: overrides.configDir,
    models: discovered !== undefined ? discovered.map((m) => m.id) : meta.models,
    ...(discovered !== undefined ? { modelInfos: discovered } : {}),
    authCommand: meta.authCommand,
    installCommand: meta.installCommand,
    detail: overrides.detail,
  };
};

/**
 * Probes a single CLI provider into one of the 4 locked Studio discovery states:
 * `not_installed | unsupported_version | signed_out | ready`.
 *
 * When `status === "ready"` and `includeModels !== false`, also queries the
 * installed CLI for its live model catalog (with bounded timeout and clean
 * fallback to static models on failure).
 */
export const probeProviderCapability = async (
  provider: StudioProvider,
  options?: {
    readonly configDir?: string | null;
    readonly deps?: CliDiscoveryDeps;
    readonly includeModels?: boolean;
  },
): Promise<RunnerProviderCapability> => {
  const meta = providerMetadata[provider];
  const deps = options?.deps ?? {};
  const baseEnv = deps.baseEnv ?? process.env;
  const resolvedPath = deps.resolvedPath
    ? deps.resolvedPath()
    : resolveFinderSafePath(baseEnv.PATH !== undefined ? { currentPath: baseEnv.PATH } : undefined);
  const findBinary = deps.findBinary ?? ((p, sp) => findCliBinary(p, sp));
  const execProbe = deps.execProbe ?? defaultExecProbe;
  const timeoutMillis = deps.probeTimeoutMillis ?? defaultProbeTimeoutMillis;
  const modelTimeoutMillis =
    deps.modelProbeTimeoutMillis ?? defaultModelProbeTimeoutForProvider(provider);
  const requestedConfigDir = options?.configDir ?? null;
  const includeModels = options?.includeModels !== false;
  // Avoid spawning real OS CLIs inside unit tests that mock `execProbe` without `discoverModels`.
  const modelDiscoverer =
    deps.discoverModels ??
    (deps.execProbe === undefined ? defaultDiscoverProviderModels : undefined);

  const probeLiveModels = async (
    binaryPath: string,
    probeEnv: NodeJS.ProcessEnv,
  ): Promise<ReadonlyArray<RunnerModelInfo> | null> => {
    if (!includeModels || modelDiscoverer === undefined) {
      return null;
    }
    try {
      return await modelDiscoverer(provider, {
        binaryPath,
        env: probeEnv,
        timeoutMillis: modelTimeoutMillis,
      });
    } catch {
      return null;
    }
  };

  const binaryPath = findBinary(provider, resolvedPath);
  if (binaryPath === null) {
    return buildCapability(provider, {
      status: "not_installed",
      binaryPath: null,
      version: null,
      configDir: requestedConfigDir,
      detail: `${meta.binaryName} CLI was not found on PATH.`,
    });
  }

  const probeEnv = buildProviderChildEnv({
    provider,
    configDir: requestedConfigDir,
    baseEnv,
    resolvedPath,
  });
  const versionResult = await execProbe(binaryPath, ["--version"], {
    env: probeEnv,
    timeoutMillis,
  });
  const version =
    versionResult.timedOut || versionResult.exitCode !== 0
      ? null
      : parseCliVersion(`${versionResult.stdout}\n${versionResult.stderr}`);

  if (version === null || !semver.gte(version, meta.minimumVersion)) {
    return buildCapability(provider, {
      status: "unsupported_version",
      binaryPath,
      version,
      configDir: requestedConfigDir,
      detail:
        version === null
          ? `Could not determine ${meta.binaryName} CLI version (requires >= ${meta.minimumVersion}).`
          : `${meta.binaryName} ${version} is below the required minimum ${meta.minimumVersion}.`,
    });
  }

  if (provider === "claude-code") {
    const authResult = await execProbe(binaryPath, ["auth", "status", "--json"], {
      env: probeEnv,
      timeoutMillis,
    });
    const parsed = parseClaudeAuthStatus(authResult);
    const modelInfos = parsed.signedIn ? await probeLiveModels(binaryPath, probeEnv) : null;
    return buildCapability(provider, {
      status: parsed.signedIn ? "ready" : "signed_out",
      binaryPath,
      version,
      // Keep `configDir: null` for default profile: setting `CLAUDE_CONFIG_DIR`
      // to `~/.claude` changes Claude Code's macOS Keychain service-name hash.
      configDir: requestedConfigDir ?? baseEnv.CLAUDE_CONFIG_DIR ?? null,
      detail: parsed.signedIn ? "Signed in to Claude Code." : "Sign in with `claude auth login`.",
      modelInfos,
    });
  }

  if (provider === "codex") {
    const authResult = await execProbe(binaryPath, ["login", "status"], {
      env: probeEnv,
      timeoutMillis,
    });
    const parsed = parseCodexAuthStatus(authResult);
    const modelInfos = parsed.signedIn ? await probeLiveModels(binaryPath, probeEnv) : null;
    return buildCapability(provider, {
      status: parsed.signedIn ? "ready" : "signed_out",
      binaryPath,
      version,
      configDir: requestedConfigDir ?? baseEnv.CODEX_HOME ?? null,
      detail: parsed.signedIn ? "Signed in to Codex." : "Sign in with `codex login`.",
      modelInfos,
    });
  }

  const authResult = await execProbe(binaryPath, ["login", "--status"], {
    env: probeEnv,
    timeoutMillis,
  });
  const parsed = parseAntigravityAuthStatus(authResult);
  const modelInfos = parsed.signedIn ? await probeLiveModels(binaryPath, probeEnv) : null;
  return buildCapability(provider, {
    status: parsed.signedIn ? "ready" : "signed_out",
    binaryPath,
    version,
    configDir: requestedConfigDir ?? baseEnv.ANTIGRAVITY_HOME ?? null,
    detail: parsed.signedIn
      ? "Signed in to Antigravity."
      : parsed.authUrl !== null
        ? `Sign in with \`agy login\` (${parsed.authUrl}).`
        : "Sign in with `agy login`.",
    modelInfos,
  });
};

export interface ProbedCliIdentity {
  readonly binaryPath: string | null;
  readonly version: string | null;
  readonly configDir: string | null;
}

const cliIdentityKeyOf = (identity: ProbedCliIdentity): string =>
  `${identity.binaryPath ?? ""}\0${identity.version ?? ""}\0${identity.configDir ?? ""}`;

const withModelInfos = (
  capability: RunnerProviderCapability,
  modelInfos: ReadonlyArray<RunnerModelInfo>,
): RunnerProviderCapability => ({
  ...capability,
  models: modelInfos.map((m) => m.id),
  modelInfos,
});

/**
 * Short-lived `"ready"` capability cache so follow-up turns do not pay
 * sequential OS subprocess spawns on every prompt, while explicit
 * `probeCapability()` calls and `retireSessions` / errors always invalidate it.
 *
 * Cached `modelInfos` are keyed by `(binaryPath, version, configDir)` so CLI
 * upgrades or profile switches never carry over stale models from an earlier
 * binary/version, and `recordDiscoveredModels` requires matching `invalidationEpoch`.
 */
export const createCapabilityProber = (options: {
  readonly provider: StudioProvider;
  readonly configDir?: string | null;
  readonly deps?: CliDiscoveryDeps;
  readonly readyTtlMillis?: number;
}) => {
  const readyTtlMillis = options.readyTtlMillis ?? defaultReadyCacheTtlMillis;
  let invalidationEpoch = 0;
  let cachedReady:
    { readonly capability: RunnerProviderCapability; readonly expiresAt: number } | undefined;
  let lastModels:
    { readonly identity: string; readonly modelInfos: ReadonlyArray<RunnerModelInfo> } | undefined;

  const commitProbeResult = (
    startEpoch: number,
    capability: RunnerProviderCapability,
  ): RunnerProviderCapability => {
    if (startEpoch !== invalidationEpoch) {
      return capability;
    }
    if (capability.status !== "ready") {
      cachedReady = undefined;
      lastModels = undefined;
      return capability;
    }
    const identity = cliIdentityKeyOf(capability);
    if (capability.modelInfos !== undefined && capability.modelInfos.length > 0) {
      lastModels = { identity, modelInfos: capability.modelInfos };
      cachedReady = { capability, expiresAt: Date.now() + readyTtlMillis };
      return capability;
    }
    if (lastModels !== undefined && lastModels.identity !== identity) {
      // CLI binary, version, or configDir changed: never attach prior version's models.
      lastModels = undefined;
    }
    const merged =
      lastModels !== undefined && lastModels.modelInfos.length > 0
        ? withModelInfos(capability, lastModels.modelInfos)
        : capability;
    cachedReady = { capability: merged, expiresAt: Date.now() + readyTtlMillis };
    return merged;
  };

  const probeFresh = async (): Promise<RunnerProviderCapability> => {
    const startEpoch = invalidationEpoch;
    const capability = await probeProviderCapability(options.provider, {
      configDir: options.configDir ?? null,
      includeModels: true,
      ...(options.deps !== undefined ? { deps: options.deps } : {}),
    });
    return commitProbeResult(startEpoch, capability);
  };

  return {
    currentEpoch: (): number => invalidationEpoch,
    probeFresh,
    probeForRun: async (): Promise<RunnerProviderCapability> => {
      if (cachedReady !== undefined && Date.now() < cachedReady.expiresAt) {
        return cachedReady.capability;
      }
      const startEpoch = invalidationEpoch;
      const capability = await probeProviderCapability(options.provider, {
        configDir: options.configDir ?? null,
        includeModels: false,
        ...(options.deps !== undefined ? { deps: options.deps } : {}),
      });
      return commitProbeResult(startEpoch, capability);
    },
    recordDiscoveredModels: (
      models: ReadonlyArray<RunnerModelInfo>,
      identity: ProbedCliIdentity,
      expectedEpoch: number,
    ) => {
      if (models.length === 0 || expectedEpoch !== invalidationEpoch) {
        return;
      }
      const identityKey = cliIdentityKeyOf(identity);
      if (cachedReady !== undefined && cliIdentityKeyOf(cachedReady.capability) !== identityKey) {
        return;
      }
      lastModels = { identity: identityKey, modelInfos: models };
      if (cachedReady !== undefined) {
        cachedReady = {
          ...cachedReady,
          capability: withModelInfos(cachedReady.capability, models),
        };
      }
    },
    invalidate: () => {
      invalidationEpoch += 1;
      cachedReady = undefined;
      lastModels = undefined;
    },
  };
};
