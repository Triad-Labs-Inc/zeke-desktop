import type { RunnerModelInfo, RunnerProviderCapability, StudioProvider } from "@zeke/shared";
import { accessSync, constants as fsConstants, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import semver from "semver";
import { resolveFinderSafePathAsync } from "../pathResolver.ts";
import { nonEmptyEnvValue, resolveConfigDir } from "../providerEnv.ts";
import { vendorInstallCommands } from "../../studio/providerSetup.ts";
import { buildProviderChildEnv, hashAccountFingerprint, isRecord } from "./adapterUtils.ts";
import {
  antigravityModelProbeTimeoutMillis,
  parseAntigravityAuthStatus,
  probeAntigravityModels,
} from "./antigravityProtocol.ts";
import { codexAccountProbeTimeoutMillis, probeCodexAccount } from "./codexAccount.ts";
import {
  type CodexModelCatalog,
  createProbeTracker,
  defaultModelProbeTimeoutMillis,
  probeClaudeModels,
  type ProbeTracker,
  type ProviderModelDiscoverer,
} from "./modelDiscovery.ts";

/**
 * Data-driven 4-state local CLI discovery and native auth status probes for
 * Studio's ToS-compliant user-installed CLI tools.
 *
 * Security & privacy invariants:
 * - Never auto-installs or downloads any CLI silently; returns exact vendor
 *   install and login commands for explicit user consent.
 * - Never reads, stores, or logs provider tokens, cookies, or personal emails
 *   returned by auth status commands, and never opens a CLI's own login files:
 *   each CLI is asked through its own status command or API.
 * - Runs all probes asynchronously with `shell: false`, bounded timeouts, and
 *   sanitized env (zero `ELECTRON_RUN_AS_NODE`), each in a tracked process group
 *   that is reaped on timeout, cancel, and `dispose()`.
 * - Each adapter supplies its own `ProviderCliSpec` so shared discovery code
 *   never switches on provider names.
 */

export interface CliExecResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export interface ProviderCliAuthStatus {
  readonly signedIn: boolean;
  readonly detail: string;
  readonly accountFingerprint?: string | null;
}

type ExecProbe = (
  binary: string,
  args: ReadonlyArray<string>,
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMillis: number;
    readonly signal?: AbortSignal;
    /** Owns the child, so an adapter's `dispose()` reaps it. */
    readonly tracker?: ProbeTracker;
    /**
     * When true, keeps a bounded tail of stdout/stderr instead of killing the
     * child at `maxExecProbeOutputBytes` (for verbose vendor installers).
     */
    readonly allowLargeOutput?: boolean;
  },
) => Promise<CliExecResult>;

export interface ProviderAuthProbeResult extends ProviderCliAuthStatus {
  /**
   * Models read in the same session, for a CLI that can answer both at once.
   * `null`: asked, but it named none. Absent: `discoverModels` asks separately.
   */
  readonly modelInfos?: ReadonlyArray<RunnerModelInfo> | null;
}

export type ProviderAuthProber = (input: {
  readonly binaryPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMillis: number;
  readonly execProbe: ExecProbe;
  readonly signal?: AbortSignal;
  /** Set when the caller also wants models; how long reading them may take. */
  readonly modelTimeoutMillis?: number;
}) => Promise<ProviderAuthProbeResult>;

export interface ProviderCliSpec {
  readonly provider: StudioProvider;
  readonly binaryName: string;
  readonly minimumVersion: string;
  readonly installCommand: string;
  readonly authCommand: string;
  readonly configDirEnvKey: string;
  readonly fallbackModels: ReadonlyArray<string>;
  readonly extraCandidates: (home: string) => ReadonlyArray<string>;
  readonly probeAuth: ProviderAuthProber;
  readonly probeTracker?: ProbeTracker;
  readonly authProbeTimeoutMillis?: number;
  readonly discoverModels?: ProviderModelDiscoverer;
  readonly defaultModelProbeTimeoutMillis?: number;
}

export interface CliDiscoveryDeps {
  readonly execProbe?: ExecProbe;
  readonly probeAuth?: ProviderAuthProber;
  readonly findBinary?: (spec: ProviderCliSpec, searchPath: string) => string | null;
  readonly resolvedPath?: () => string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly probeTimeoutMillis?: number;
  readonly modelProbeTimeoutMillis?: number;
  readonly discoverModels?: ProviderModelDiscoverer;
}

const defaultProbeTimeoutMillis = 5_000;
const defaultReadyCacheTtlMillis = 15_000;

const identityEmailPattern = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const identityFieldPattern =
  /\b(account|user|username|org|organization|workspace|email|profile|subject|sub)(?:[_ -]?(id|uuid|uid|name|handle|email))?[ \t]*[:=][ \t]*([^\s,;]+)/gi;

const genericIdentityPlaceholders = new Set([
  "unknown",
  "none",
  "null",
  "undefined",
  "n/a",
  "na",
  "nil",
  "empty",
  "unset",
  "anonymous",
  "guest",
  "default",
  "local",
  "active",
  "inactive",
  "authenticated",
  "authorized",
  "connected",
  "disconnected",
  "enabled",
  "disabled",
  "ok",
  "okay",
  "ready",
  "logged",
  "logged_in",
  "logged-in",
  "signed",
  "signed_in",
  "signed-in",
  "success",
  "successful",
  "succeeded",
  "true",
  "false",
  "valid",
  "invalid",
  "verified",
  "unverified",
  "yes",
  "no",
  "not",
  "pending",
  "expired",
  "missing",
  "unavailable",
  "unassigned",
  "unconfigured",
  "blank",
  "redacted",
  "hidden",
  "masked",
  "placeholder",
  "chatgpt",
  "openai",
  "claude",
  "anthropic",
  "google",
  "antigravity",
  "oauth",
  "sso",
  "api",
  "api_key",
  "apikey",
  "token",
  "cli",
  "user",
  "account",
  "profile",
  "workspace",
  "organization",
  "org",
  "personal",
  "individual",
  "pro",
  "plus",
  "max",
  "team",
  "business",
  "enterprise",
  "free",
  "plan",
  "subscription",
  "standard",
  "basic",
  "n_a",
  "unknown_user",
  "unknown_account",
  "unknown_org",
  "unknown_email",
  "unknown_id",
  "unknown_name",
  "unknown_profile",
  "unknown_value",
  "not_available",
  "not_set",
  "not_provided",
  "not_configured",
  "not_assigned",
  "not_found",
  "not_specified",
  "not_applicable",
  "no_account",
  "no_user",
  "no_org",
  "no_workspace",
  "no_email",
  "no_id",
  "no_name",
  "no_profile",
  "no_value",
  "no_identity",
  "no_data",
  "default_user",
  "default_account",
  "default_org",
  "default_workspace",
  "anonymous_user",
  "anonymous_account",
  "guest_user",
  "guest_account",
  "local_user",
  "local_account",
  "_",
]);

const negationPlaceholderPattern =
  /^(?:not|no|none|unknown|unavailable|unassigned|missing|unset|unverified|unauthenticated)_[a-z_]+$/;

const genericIdentityWords = new Set([
  ...genericIdentityPlaceholders,
  "id",
  "uuid",
  "uid",
  "name",
  "username",
  "email",
  "address",
  "handle",
  "value",
  "info",
  "data",
  "identity",
  "session",
  "login",
  "status",
  "key",
  "secret",
  "provided",
  "available",
  "set",
  "configured",
  "assigned",
  "found",
  "specified",
  "applicable",
  "disclosed",
  "known",
  "yet",
  "in",
]);

const isGenericIdentityToken = (token: string): boolean => {
  if (genericIdentityPlaceholders.has(token)) {
    return true;
  }
  const normalizedToken = token.replace(/[-_./]+/g, "_");
  if (
    genericIdentityPlaceholders.has(normalizedToken) ||
    negationPlaceholderPattern.test(normalizedToken)
  ) {
    return true;
  }
  const segments = normalizedToken.split("_").filter((segment) => segment.length > 0);
  return segments.every((segment) => genericIdentityWords.has(segment));
};

const sharedScopeOnlyKeys = new Set(["org", "organization", "workspace"]);

/**
 * Extracts explicit account-specific identity material (emails or non-generic
 * account/user identifiers, optionally paired with org/workspace fields) from
 * free-form CLI auth status text. Rejects complete placeholder tokens,
 * purely-generic multi-word tokens (`unknown-user-id`, `no-account-id`,
 * `api.key`), and alphabetic negation phrases (`not-known`, `not-yet-set`),
 * while preserving distinct real identifiers such as `guest-123` vs `guest-456`.
 */
const extractIdentitySignature = (text: string): string | null => {
  const parts = new Set<string>();
  let hasAccountSpecificEvidence = false;
  for (const match of text.matchAll(identityEmailPattern)) {
    const token = match[0]?.trim().toLowerCase();
    if (token !== undefined && token.length > 0) {
      parts.add(`email:${token}`);
      hasAccountSpecificEvidence = true;
    }
  }
  for (const match of text.matchAll(identityFieldPattern)) {
    const baseKey = match[1]?.trim().toLowerCase();
    const suffix = match[2]?.trim().toLowerCase();
    const token = match[3]
      ?.trim()
      .replace(/^['"([]+/, "")
      .replace(/['")\].:]+$/, "")
      .toLowerCase();
    if (
      baseKey !== undefined &&
      token !== undefined &&
      token.length >= 2 &&
      !isGenericIdentityToken(token)
    ) {
      const normalizedKey =
        suffix !== undefined && suffix.length > 0 ? `${baseKey}_${suffix}` : baseKey;
      parts.add(`field:${normalizedKey}=${token}`);
      if (!sharedScopeOnlyKeys.has(baseKey)) {
        hasAccountSpecificEvidence = true;
      }
    }
  }
  if (parts.size === 0 || !hasAccountSpecificEvidence) {
    return null;
  }
  return Array.from(parts).toSorted().join("\0");
};

const claudeIdentityFields = [
  "email",
  "accountId",
  "userId",
  "orgId",
  "organizationId",
  "organizationUuid",
  "orgName",
  "authMethod",
  "apiProvider",
  "subscriptionType",
] as const;

const claudeSignedOut: ProviderCliAuthStatus = {
  signedIn: false,
  detail: "Sign in with `claude auth login`.",
};

const claudeEnvCredentialKeys = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;

const isEnabledEnvValue = (value: string | undefined): boolean =>
  value !== undefined && !["", "0", "false", "no", "off"].includes(value.trim().toLowerCase());

const parseJsonRecord = (text: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

/**
 * Reads `claude auth status --json`, which covers Claude.ai sign-ins, API keys,
 * and Bedrock, Vertex, or Foundry alike. A version that exits without answering
 * in JSON is too old to know the flag, so `env` itself says whether it carries a
 * key or cloud backend. One that hung or crashed said nothing: not signed in.
 */
export const parseClaudeAuthStatus = (
  result: CliExecResult,
  env: Readonly<Record<string, string | undefined>> = {},
): ProviderCliAuthStatus => {
  if (result.timedOut || result.exitCode === null) {
    return claudeSignedOut;
  }
  const status = parseJsonRecord(result.stdout);
  if (status === null) {
    const configured = claudeEnvCredentialKeys.filter((key) => isEnabledEnvValue(env[key]));
    return configured.length > 0
      ? {
          signedIn: true,
          detail: "Claude Code is using the credentials in your environment.",
          accountFingerprint: hashAccountFingerprint("claude-code", configured.join("\0")),
        }
      : claudeSignedOut;
  }
  if (result.exitCode !== 0 || status.loggedIn !== true) {
    return claudeSignedOut;
  }
  const identityParts: Array<string> = [];
  for (const field of claudeIdentityFields) {
    const val = status[field];
    if (typeof val === "string" && val.trim().length > 0) {
      identityParts.push(`${field}=${val.trim()}`);
    }
  }
  return {
    signedIn: true,
    detail:
      status.authMethod === "third_party"
        ? "Claude Code is using your cloud provider."
        : status.authMethod === "api_key"
          ? "Claude Code is using an API key."
          : "Signed in to Claude Code.",
    accountFingerprint:
      identityParts.length > 0
        ? hashAccountFingerprint("claude-code", identityParts.join("\0"))
        : null,
  };
};

export const makeClaudeCliSpec = (probeTracker?: ProbeTracker): ProviderCliSpec => ({
  provider: "claude-code",
  binaryName: "claude",
  // Older ones can start in a mode that allows more when Auto is unavailable, and before
  // 2.1.243 an organization's `disableAllHooks` also stops Zeke's own hook for read-only folders.
  minimumVersion: "2.1.323",
  installCommand: vendorInstallCommands["claude-code"],
  authCommand: "claude auth login",
  // Keep `configDir: null` for default profile: setting `CLAUDE_CONFIG_DIR`
  // to `~/.claude` changes Claude Code's macOS Keychain service-name hash.
  configDirEnvKey: "CLAUDE_CONFIG_DIR",
  fallbackModels: ["claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5"],
  extraCandidates: (home) => [path.join(home, ".local", "bin", "claude")],
  probeAuth: async ({ binaryPath, env, timeoutMillis, execProbe }) =>
    parseClaudeAuthStatus(
      await execProbe(binaryPath, ["auth", "status", "--json"], { env, timeoutMillis }),
      env,
    ),
  ...(probeTracker !== undefined ? { probeTracker } : {}),
  discoverModels: (input) => probeClaudeModels(input, probeTracker),
  defaultModelProbeTimeoutMillis,
});

/**
 * `beginCatalogRead` runs as a models read starts; what it returns receives the
 * catalog, so its owner can drop one that a sign-out overtook.
 */
export const makeCodexCliSpec = (
  probeTracker?: ProbeTracker,
  beginCatalogRead?: () => (catalog: CodexModelCatalog) => void,
): ProviderCliSpec => ({
  provider: "codex",
  binaryName: "codex",
  // First version with both `auto_review` (0.124.0) and `app-server --stdio` (0.136.0).
  minimumVersion: "0.136.0",
  installCommand: vendorInstallCommands.codex,
  authCommand: "codex login",
  configDirEnvKey: "CODEX_HOME",
  fallbackModels: ["gpt-5.4", "gpt-5.3-codex"],
  extraCandidates: (home) => [
    path.join(home, ".local", "bin", "codex"),
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
  ],
  probeAuth: async (input) => {
    const wantsModels = input.modelTimeoutMillis !== undefined;
    const onCatalog = wantsModels ? beginCatalogRead?.() : undefined;
    const { catalog, ...status } = await probeCodexAccount(input, probeTracker);
    if (catalog !== null) {
      onCatalog?.(catalog);
    }
    return wantsModels ? { ...status, modelInfos: catalog?.models ?? null } : status;
  },
  ...(probeTracker !== undefined ? { probeTracker } : {}),
  authProbeTimeoutMillis: codexAccountProbeTimeoutMillis,
  defaultModelProbeTimeoutMillis,
});

export const makeAntigravityCliSpec = (
  probeTracker?: ProbeTracker,
  discoverModels?: ProviderModelDiscoverer,
): ProviderCliSpec => ({
  provider: "antigravity",
  binaryName: "agy",
  minimumVersion: "1.5.1",
  installCommand: vendorInstallCommands.antigravity,
  authCommand: "agy login",
  configDirEnvKey: "ANTIGRAVITY_HOME",
  fallbackModels: ["gemini-3.1-pro", "gemini-3-flash"],
  extraCandidates: (home) => [
    "/Applications/Antigravity.app/Contents/Resources/app/bin/agy",
    path.join(home, ".antigravity", "bin", "agy"),
    path.join(home, ".local", "bin", "agy"),
  ],
  probeAuth: async ({ binaryPath, env, timeoutMillis, execProbe }) => {
    const result = await execProbe(binaryPath, ["login", "--status"], { env, timeoutMillis });
    const auth = parseAntigravityAuthStatus(result);
    if (!auth.signedIn) {
      return auth;
    }
    const identity = extractIdentitySignature(`${result.stdout}\n${result.stderr}`);
    return {
      ...auth,
      accountFingerprint:
        identity !== null ? hashAccountFingerprint("antigravity", identity) : null,
    };
  },
  ...(probeTracker !== undefined ? { probeTracker } : {}),
  discoverModels: discoverModels ?? ((input) => probeAntigravityModels(input, probeTracker)),
  defaultModelProbeTimeoutMillis: antigravityModelProbeTimeoutMillis,
});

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

/**
 * Returns every unique executable candidate for `spec` in priority order:
 * `PATH` entries first, then `spec.extraCandidates(home)`.
 * Duplicates and symlinks pointing to the same real path are kept once.
 */
export const findCliBinaries = (
  spec: Pick<ProviderCliSpec, "binaryName" | "extraCandidates">,
  searchPath: string,
  home = homedir(),
): ReadonlyArray<string> => {
  const pathDirs = searchPath
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const seen = new Set<string>();
  const matches: Array<string> = [];

  const consider = (candidate: string) => {
    if (!isExecutableFile(candidate)) {
      return;
    }
    let canonical = candidate;
    try {
      canonical = realpathSync(candidate);
    } catch {
      // Fall back to the raw path if `realpathSync` fails.
    }
    if (seen.has(canonical)) {
      return;
    }
    seen.add(canonical);
    matches.push(candidate);
  };

  for (const dir of pathDirs) {
    consider(path.join(dir, spec.binaryName));
  }
  for (const candidate of spec.extraCandidates(home)) {
    consider(candidate);
  }
  return matches;
};

export const findCliBinary = (
  spec: Pick<ProviderCliSpec, "binaryName" | "extraCandidates">,
  searchPath: string,
  home = homedir(),
): string | null => findCliBinaries(spec, searchPath, home)[0] ?? null;

const maxExecProbeOutputBytes = 256 * 1024;
/** How long an exited CLI's pipes may stay open, held by a worker it left behind. */
const execProbeDrainMillis = 250;

/**
 * Runs one short CLI command as a tracked probe. Every way out (exit, timeout,
 * abort, too much output, or the tracker's own `terminateAll`) ends the whole
 * process group and answers without waiting on pipes a worker still holds.
 */
export const defaultExecProbe: ExecProbe = (binary, args, options) => {
  const { signal } = options;
  if (signal?.aborted === true) {
    return Promise.resolve({ exitCode: null, stdout: "", stderr: "", timedOut: false });
  }
  const tracker = options.tracker ?? createProbeTracker();
  const handle = tracker.spawnTrackedProbeChild(binary, args, options.env);
  if (handle === null) {
    return Promise.resolve({ exitCode: 1, stdout: "", stderr: "", timedOut: false });
  }
  const { child } = handle;
  return new Promise<CliExecResult>((resolve) => {
    const stdout: Array<Buffer> = [];
    const stderr: Array<Buffer> = [];
    let outputBytes = 0;
    let settled = false;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (exitCode: number | null, timedOut = false) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(drainTimer);
      signal?.removeEventListener("abort", onAbort);
      tracker.terminateProbeHandle(handle);
      resolve({
        exitCode,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        timedOut,
      });
    };
    const onAbort = () => finish(null);
    const timeoutTimer = setTimeout(() => finish(null, true), options.timeoutMillis);
    signal?.addEventListener("abort", onAbort, { once: true });

    const collect = (chunks: Array<Buffer>) => (chunk: Buffer) => {
      if (settled) {
        return;
      }
      if (options.allowLargeOutput === true) {
        chunks.push(chunk);
        outputBytes += chunk.byteLength;
        while (outputBytes > maxExecProbeOutputBytes && chunks.length > 1) {
          const dropped = chunks.shift();
          if (dropped !== undefined) {
            outputBytes -= dropped.byteLength;
          }
        }
        if (
          chunks.length === 1 &&
          chunks[0] !== undefined &&
          chunks[0].byteLength > maxExecProbeOutputBytes
        ) {
          const kept = chunks[0].subarray(chunks[0].byteLength - maxExecProbeOutputBytes);
          chunks[0] = kept;
          outputBytes = kept.byteLength;
        }
        return;
      }
      const room = maxExecProbeOutputBytes - outputBytes;
      chunks.push(chunk.subarray(0, room));
      outputBytes += chunk.byteLength;
      if (outputBytes > maxExecProbeOutputBytes) {
        finish(1);
      }
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.once("error", () => finish(1));
    child.once("exit", (code) => {
      drainTimer = setTimeout(() => finish(code), execProbeDrainMillis);
    });
    child.once("close", (code) => finish(code));
    // Nothing is ever typed at a probe: end stdin so a CLI that reads it cannot wait.
    child.stdin.end();
  });
};

/** Extracts the first semantic version (`x.y.z`) from CLI `--version` output. */
export const parseCliVersion = (output: string): string | null => {
  const match = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(output);
  if (match === null) {
    return null;
  }
  const coerced = semver.valid(match[1]) ?? semver.coerce(match[1])?.version;
  return coerced ?? null;
};

const buildCapability = (
  spec: ProviderCliSpec,
  overrides: {
    readonly status: RunnerProviderCapability["status"];
    readonly binaryPath: string | null;
    readonly version: string | null;
    readonly configDir: string | null;
    readonly accountFingerprint?: string | null;
    readonly detail: string;
    readonly modelInfos?: ReadonlyArray<RunnerModelInfo> | null;
  },
): RunnerProviderCapability => {
  const discovered =
    overrides.modelInfos !== undefined &&
    overrides.modelInfos !== null &&
    overrides.modelInfos.length > 0
      ? overrides.modelInfos
      : undefined;
  return {
    provider: spec.provider,
    status: overrides.status,
    binaryPath: overrides.binaryPath,
    version: overrides.version,
    minimumVersion: spec.minimumVersion,
    configDir: overrides.configDir,
    ...(overrides.accountFingerprint !== undefined
      ? { accountFingerprint: overrides.accountFingerprint }
      : {}),
    models: discovered !== undefined ? discovered.map((m) => m.id) : spec.fallbackModels,
    ...(discovered !== undefined ? { modelInfos: discovered } : {}),
    authCommand: spec.authCommand,
    installCommand: spec.installCommand,
    detail: overrides.detail,
  };
};

export const probeProviderCapability = async (
  spec: ProviderCliSpec,
  options?: {
    readonly configDir?: string | null;
    readonly deps?: CliDiscoveryDeps;
    readonly includeModels?: boolean;
    readonly signal?: AbortSignal;
  },
): Promise<RunnerProviderCapability> => {
  const deps = options?.deps ?? {};
  const baseEnv = deps.baseEnv ?? process.env;
  const explicitHome =
    typeof baseEnv.HOME === "string" && baseEnv.HOME.trim().length > 0 ? baseEnv.HOME : undefined;
  const resolvedPath = deps.resolvedPath
    ? deps.resolvedPath()
    : await resolveFinderSafePathAsync({
        ...(baseEnv.PATH !== undefined ? { currentPath: baseEnv.PATH } : {}),
        ...(explicitHome !== undefined ? { home: explicitHome } : {}),
        ...(baseEnv.SHELL !== undefined ? { shell: baseEnv.SHELL } : {}),
      });
  const candidates =
    deps.findBinary !== undefined
      ? (() => {
          const found = deps.findBinary(spec, resolvedPath);
          return found !== null ? [found] : [];
        })()
      : findCliBinaries(spec, resolvedPath, explicitHome);
  const signalOption = options?.signal !== undefined ? { signal: options.signal } : {};
  const rawExecProbe = deps.execProbe ?? defaultExecProbe;
  const execProbe: ExecProbe = (binary, args, execOptions) =>
    rawExecProbe(binary, args, {
      ...(spec.probeTracker !== undefined ? { tracker: spec.probeTracker } : {}),
      ...signalOption,
      ...execOptions,
    });
  const timeoutMillis = deps.probeTimeoutMillis ?? defaultProbeTimeoutMillis;
  const modelTimeoutMillis =
    deps.modelProbeTimeoutMillis ??
    spec.defaultModelProbeTimeoutMillis ??
    defaultModelProbeTimeoutMillis;
  const requestedConfigDir = nonEmptyEnvValue(options?.configDir) ?? null;
  const includeModels = options?.includeModels !== false;
  // Avoid spawning real OS CLIs inside unit tests that mock `execProbe` without `discoverModels`.
  const modelDiscoverer =
    deps.discoverModels ?? (deps.execProbe === undefined ? spec.discoverModels : undefined);

  if (candidates.length === 0) {
    return buildCapability(spec, {
      status: "not_installed",
      binaryPath: null,
      version: null,
      configDir: requestedConfigDir,
      detail: `${spec.binaryName} CLI was not found on PATH.`,
    });
  }

  const probeEnv = buildProviderChildEnv({
    provider: spec.provider,
    configDirEnvKey: spec.configDirEnvKey,
    configDir: requestedConfigDir,
    baseEnv,
    resolvedPath,
  });

  // Prefer the first candidate on PATH that meets `minimumVersion`; only fall
  // through to later PATH entries / `extraCandidates` (e.g. `~/.local/bin`)
  // when an earlier copy is outdated or unreadable.
  let binaryPath: string | null = null;
  let version: string | null = null;
  let firstCandidateVersion: string | null = null;
  for (let index = 0; index < candidates.length; index += 1) {
    if (options?.signal?.aborted === true) {
      break;
    }
    const candidate = candidates[index];
    if (candidate === undefined) {
      continue;
    }
    const versionResult = await execProbe(candidate, ["--version"], {
      env: probeEnv,
      timeoutMillis,
    });
    const candidateVersion =
      versionResult.timedOut || versionResult.exitCode !== 0
        ? null
        : parseCliVersion(`${versionResult.stdout}\n${versionResult.stderr}`);
    if (index === 0) {
      firstCandidateVersion = candidateVersion;
    }
    if (candidateVersion !== null && semver.gte(candidateVersion, spec.minimumVersion)) {
      binaryPath = candidate;
      version = candidateVersion;
      break;
    }
  }

  if (binaryPath === null || version === null) {
    return buildCapability(spec, {
      status: "unsupported_version",
      binaryPath: candidates[0] ?? null,
      version: firstCandidateVersion,
      configDir: requestedConfigDir,
      detail:
        firstCandidateVersion === null
          ? `Could not determine ${spec.binaryName} CLI version (requires >= ${spec.minimumVersion}).`
          : `${spec.binaryName} ${firstCandidateVersion} is below the required minimum ${spec.minimumVersion}.`,
    });
  }

  const readsModelsWithAuth =
    includeModels && deps.discoverModels === undefined && deps.execProbe === undefined;
  const auth = await (deps.probeAuth ?? spec.probeAuth)({
    binaryPath,
    env: probeEnv,
    timeoutMillis: deps.probeTimeoutMillis ?? spec.authProbeTimeoutMillis ?? timeoutMillis,
    execProbe,
    ...signalOption,
    ...(readsModelsWithAuth ? { modelTimeoutMillis } : {}),
  });
  let modelInfos: ReadonlyArray<RunnerModelInfo> | null = auth.modelInfos ?? null;
  if (
    auth.signedIn &&
    includeModels &&
    auth.modelInfos === undefined &&
    modelDiscoverer !== undefined
  ) {
    try {
      modelInfos = await modelDiscoverer({
        binaryPath,
        env: probeEnv,
        timeoutMillis: modelTimeoutMillis,
        ...signalOption,
      });
    } catch {
      modelInfos = null;
    }
  }
  const resolvedConfigDir = resolveConfigDir(requestedConfigDir, baseEnv[spec.configDirEnvKey]);
  return buildCapability(spec, {
    status: auth.signedIn ? "ready" : "signed_out",
    binaryPath,
    version,
    configDir: resolvedConfigDir,
    ...(auth.signedIn && auth.accountFingerprint !== undefined
      ? { accountFingerprint: auth.accountFingerprint }
      : {}),
    detail: auth.detail,
    modelInfos,
  });
};

export interface ProbedCliIdentity {
  readonly binaryPath: string | null;
  readonly version: string | null;
  readonly configDir: string | null;
  readonly accountFingerprint?: string | null;
}

const cliIdentityKeyOf = (identity: ProbedCliIdentity): string =>
  `${identity.binaryPath ?? ""}\0${identity.version ?? ""}\0${identity.configDir ?? ""}\0${identity.accountFingerprint ?? ""}`;

const withModelInfos = (
  capability: RunnerProviderCapability,
  modelInfos: ReadonlyArray<RunnerModelInfo>,
): RunnerProviderCapability => ({
  ...capability,
  models: modelInfos.map((m) => m.id),
  modelInfos,
});

/**
 * Short-lived `"ready"` capability cache, so a harness that can vouch for the
 * account behind a follow-up turn some other way (Codex's pooled server) skips
 * the probe. Harnesses that cannot pass `bypassCache` and ask on every run.
 *
 * `probeFresh()` replaces the entry; `invalidate()` and any answer other than
 * `"ready"` drop it. An aborted probe learned nothing, so it leaves it alone.
 *
 * Cached `modelInfos` are keyed by `(binaryPath, version, configDir,
 * accountFingerprint)`, so an upgrade, a profile switch, or another account
 * never carries over earlier models.
 */
export const createCapabilityProber = (options: {
  readonly spec: ProviderCliSpec;
  readonly configDir?: string | null;
  readonly deps?: CliDiscoveryDeps;
  readonly readyTtlMillis?: number;
}) => {
  const readyTtlMillis = options.readyTtlMillis ?? defaultReadyCacheTtlMillis;
  let invalidationEpoch = 0;
  let cachedReady:
    | {
        readonly capability: RunnerProviderCapability;
        readonly expiresAt: number;
      }
    | undefined;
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
      invalidationEpoch += 1;
      cachedReady = undefined;
      lastModels = undefined;
      return capability;
    }
    const identity = cliIdentityKeyOf(capability);
    if (capability.modelInfos !== undefined && capability.modelInfos.length > 0) {
      lastModels = { identity, modelInfos: capability.modelInfos };
      cachedReady = {
        capability,
        expiresAt: Date.now() + readyTtlMillis,
      };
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
    cachedReady = {
      capability: merged,
      expiresAt: Date.now() + readyTtlMillis,
    };
    return merged;
  };

  return {
    currentEpoch: (): number => invalidationEpoch,
    probeFresh: async (signal?: AbortSignal): Promise<RunnerProviderCapability> => {
      const startEpoch = invalidationEpoch;
      const capability = await probeProviderCapability(options.spec, {
        configDir: options.configDir ?? null,
        includeModels: true,
        ...(signal !== undefined ? { signal } : {}),
        ...(options.deps !== undefined ? { deps: options.deps } : {}),
      });
      return signal?.aborted === true ? capability : commitProbeResult(startEpoch, capability);
    },
    probeForRun: async (probeOptions?: {
      readonly bypassCache?: boolean;
      readonly signal?: AbortSignal;
      /** Replaces the spec's own sign-in check for this one run. */
      readonly probeAuth?: ProviderAuthProber;
    }): Promise<RunnerProviderCapability> => {
      if (
        probeOptions?.bypassCache !== true &&
        cachedReady !== undefined &&
        Date.now() < cachedReady.expiresAt
      ) {
        return cachedReady.capability;
      }
      const startEpoch = invalidationEpoch;
      const capability = await probeProviderCapability(options.spec, {
        configDir: options.configDir ?? null,
        includeModels: false,
        ...(probeOptions?.signal !== undefined ? { signal: probeOptions.signal } : {}),
        deps: {
          ...options.deps,
          ...(probeOptions?.probeAuth !== undefined ? { probeAuth: probeOptions.probeAuth } : {}),
        },
      });
      return probeOptions?.signal?.aborted === true
        ? capability
        : commitProbeResult(startEpoch, capability);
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
