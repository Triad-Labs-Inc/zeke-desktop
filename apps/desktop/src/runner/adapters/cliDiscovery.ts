import type { RunnerModelInfo, RunnerProviderCapability, StudioProvider } from "@zeke/shared";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readFileSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import semver from "semver";
import { resolveFinderSafePathAsync } from "../pathResolver.ts";
import { buildProviderChildEnv, isRecord } from "./adapterUtils.ts";
import {
  antigravityModelProbeTimeoutMillis,
  parseAntigravityAuthStatus,
  probeAntigravityModels,
} from "./antigravityProtocol.ts";
import {
  defaultModelProbeTimeoutMillis,
  probeClaudeModels,
  probeCodexModels,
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
 *   returned by auth status commands.
 * - Runs all probes asynchronously with `shell: false`, bounded timeouts, and
 *   sanitized env (zero `ELECTRON_RUN_AS_NODE`).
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

export interface ProviderCliSpec {
  readonly provider: StudioProvider;
  readonly binaryName: string;
  readonly minimumVersion: string;
  readonly installCommand: string;
  readonly authCommand: string;
  readonly configDirEnvKey: string;
  readonly authArgs: ReadonlyArray<string>;
  readonly fallbackModels: ReadonlyArray<string>;
  readonly extraCandidates: (home: string) => ReadonlyArray<string>;
  readonly parseAuthStatus: (result: CliExecResult) => ProviderCliAuthStatus;
  readonly discoverModels?: ProviderModelDiscoverer;
  readonly defaultModelProbeTimeoutMillis?: number;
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
  readonly findBinary?: (spec: ProviderCliSpec, searchPath: string) => string | null;
  readonly resolvedPath?: () => string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly probeTimeoutMillis?: number;
  readonly modelProbeTimeoutMillis?: number;
  readonly discoverModels?: ProviderModelDiscoverer;
}

const defaultProbeTimeoutMillis = 5_000;
const defaultReadyCacheTtlMillis = 15_000;

const hashAccountFingerprint = (provider: StudioProvider, material: string): string =>
  `${provider}:${createHash("sha256").update(`${provider}\0${material}`).digest("hex").slice(0, 16)}`;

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

const readSafeSmallFileText = (filePath: string): string | null => {
  const flags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(filePath, flags);
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size === 0 || stats.size > 64 * 1024) {
      return null;
    }
    return readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors on read-only fd.
      }
    }
  }
};

const decodeJwtPayload = (token: unknown): Record<string, unknown> | null => {
  if (typeof token !== "string") {
    return null;
  }
  const segments = token.split(".");
  if (segments.length < 2 || segments[1] === undefined || segments[1].length === 0) {
    return null;
  }
  try {
    const decoded: unknown = JSON.parse(Buffer.from(segments[1], "base64url").toString("utf8"));
    return isRecord(decoded) ? decoded : null;
  } catch {
    return null;
  }
};

/**
 * Extracts a stable one-way account fingerprint from Codex `auth.json` using ONLY
 * non-volatile identity fields (`auth_mode`, `tokens.account_id`, JWT `iss`/`sub`/
 * `email`/`https://api.openai.com/auth.{chatgpt_account_id,chatgpt_user_id,user_id}`,
 * or static `OPENAI_API_KEY` when in API-key mode). Deliberately ignores rotating
 * `access_token`, `refresh_token`, `last_refresh`, and JWT `iat`/`exp`/`jti` so
 * normal OAuth token refreshes never look like an account switch.
 */
export const extractCodexAuthFileFingerprint = (rawJson: string): string | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  const parts: Array<string> = [];
  const pushStr = (label: string, val: unknown) => {
    if (typeof val === "string" && val.trim().length > 0) {
      parts.push(`${label}=${val.trim()}`);
    }
  };
  const authMode =
    typeof parsed.auth_mode === "string" && parsed.auth_mode.trim().length > 0
      ? parsed.auth_mode.trim()
      : null;

  if (isRecord(parsed.tokens)) {
    pushStr("account_id", parsed.tokens.account_id);
    const idClaims = decodeJwtPayload(parsed.tokens.id_token);
    if (idClaims !== null) {
      pushStr("iss", idClaims.iss);
      pushStr("sub", idClaims.sub);
      pushStr("email", typeof idClaims.email === "string" ? idClaims.email.toLowerCase() : null);
      const openaiAuth = idClaims["https://api.openai.com/auth"];
      if (isRecord(openaiAuth)) {
        pushStr("chatgpt_account_id", openaiAuth.chatgpt_account_id);
        pushStr("chatgpt_user_id", openaiAuth.chatgpt_user_id);
        pushStr("user_id", openaiAuth.user_id);
      }
    }
  }

  if (
    parts.length === 0 &&
    typeof parsed.OPENAI_API_KEY === "string" &&
    parsed.OPENAI_API_KEY.trim().length > 0
  ) {
    const keyDigest = createHash("sha256")
      .update(parsed.OPENAI_API_KEY.trim())
      .digest("hex")
      .slice(0, 16);
    parts.push(`api_key=${keyDigest}`);
  }

  if (parts.length === 0) {
    return null;
  }
  if (authMode !== null) {
    parts.unshift(`auth_mode=${authMode}`);
  }
  return hashAccountFingerprint("codex", parts.join("\0"));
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

export const parseClaudeAuthStatus = (result: CliExecResult): ProviderCliAuthStatus => {
  if (result.timedOut || result.exitCode !== 0) {
    return { signedIn: false, detail: "Sign in with `claude auth login`." };
  }
  try {
    const parsed: unknown = JSON.parse(result.stdout);
    if (isRecord(parsed) && parsed.loggedIn === true) {
      const identityParts: Array<string> = [];
      for (const field of claudeIdentityFields) {
        const val = parsed[field];
        if (typeof val === "string" && val.trim().length > 0) {
          identityParts.push(`${field}=${val.trim()}`);
        }
      }
      return {
        signedIn: true,
        detail: "Signed in to Claude Code.",
        accountFingerprint:
          identityParts.length > 0
            ? hashAccountFingerprint("claude-code", identityParts.join("\0"))
            : null,
      };
    }
  } catch {
    // Non-JSON output is treated as signed out.
  }
  return { signedIn: false, detail: "Sign in with `claude auth login`." };
};

export const makeClaudeCliSpec = (probeTracker?: ProbeTracker): ProviderCliSpec => ({
  provider: "claude-code",
  binaryName: "claude",
  minimumVersion: "2.0.0",
  installCommand: "curl -fsSL https://claude.ai/install.sh | bash",
  authCommand: "claude auth login",
  // Keep `configDir: null` for default profile: setting `CLAUDE_CONFIG_DIR`
  // to `~/.claude` changes Claude Code's macOS Keychain service-name hash.
  configDirEnvKey: "CLAUDE_CONFIG_DIR",
  authArgs: ["auth", "status", "--json"],
  fallbackModels: ["claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5"],
  extraCandidates: (home) => [path.join(home, ".local", "bin", "claude")],
  parseAuthStatus: parseClaudeAuthStatus,
  discoverModels: (input) => probeClaudeModels(input, probeTracker),
  defaultModelProbeTimeoutMillis,
});

export const parseCodexAuthStatus = (result: CliExecResult): ProviderCliAuthStatus => {
  if (result.timedOut || result.exitCode !== 0) {
    return { signedIn: false, detail: "Sign in with `codex login`." };
  }
  const combined = `${result.stdout}\n${result.stderr}`.toLowerCase();
  if (
    combined.includes("not logged in") ||
    combined.includes("logged out") ||
    combined.includes("unauthenticated") ||
    combined.includes("no active")
  ) {
    return { signedIn: false, detail: "Sign in with `codex login`." };
  }
  if (combined.includes("logged in") || combined.includes("authenticated")) {
    const rawCombined = `${result.stdout}\n${result.stderr}`;
    const identitySignature = extractIdentitySignature(rawCombined);
    return {
      signedIn: true,
      detail: "Signed in to Codex.",
      accountFingerprint:
        identitySignature !== null ? hashAccountFingerprint("codex", identitySignature) : null,
    };
  }
  return { signedIn: false, detail: "Sign in with `codex login`." };
};

export const makeCodexCliSpec = (
  probeTracker?: ProbeTracker,
  discoverModels?: ProviderModelDiscoverer,
): ProviderCliSpec => ({
  provider: "codex",
  binaryName: "codex",
  minimumVersion: "0.100.0",
  installCommand: "npm install -g @openai/codex",
  authCommand: "codex login",
  configDirEnvKey: "CODEX_HOME",
  authArgs: ["login", "status"],
  fallbackModels: ["gpt-5.4", "gpt-5.3-codex"],
  extraCandidates: () => ["/opt/homebrew/bin/codex", "/usr/local/bin/codex"],
  parseAuthStatus: parseCodexAuthStatus,
  discoverModels: discoverModels ?? ((input) => probeCodexModels(input, probeTracker)),
  defaultModelProbeTimeoutMillis,
});

export const makeAntigravityCliSpec = (
  probeTracker?: ProbeTracker,
  discoverModels?: ProviderModelDiscoverer,
): ProviderCliSpec => ({
  provider: "antigravity",
  binaryName: "agy",
  minimumVersion: "1.5.1",
  installCommand: "Download Antigravity (>= 1.5.1) from https://antigravity.google/download",
  authCommand: "agy login",
  configDirEnvKey: "ANTIGRAVITY_HOME",
  authArgs: ["login", "--status"],
  fallbackModels: ["gemini-3.1-pro", "gemini-3-flash"],
  extraCandidates: (home) => [
    "/Applications/Antigravity.app/Contents/Resources/app/bin/agy",
    path.join(home, ".antigravity", "bin", "agy"),
    path.join(home, ".local", "bin", "agy"),
  ],
  parseAuthStatus: parseAntigravityAuthStatus,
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

export const findCliBinary = (
  spec: Pick<ProviderCliSpec, "binaryName" | "extraCandidates">,
  searchPath: string,
  home = homedir(),
): string | null => {
  const pathDirs = searchPath
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  for (const dir of pathDirs) {
    const candidate = path.join(dir, spec.binaryName);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  for (const candidate of spec.extraCandidates(home)) {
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
  const findBinary =
    deps.findBinary ?? ((candidateSpec, sp) => findCliBinary(candidateSpec, sp, explicitHome));
  const execProbe = deps.execProbe ?? defaultExecProbe;
  const timeoutMillis = deps.probeTimeoutMillis ?? defaultProbeTimeoutMillis;
  const modelTimeoutMillis =
    deps.modelProbeTimeoutMillis ??
    spec.defaultModelProbeTimeoutMillis ??
    defaultModelProbeTimeoutMillis;
  const requestedConfigDir = options?.configDir ?? null;
  const includeModels = options?.includeModels !== false;
  // Avoid spawning real OS CLIs inside unit tests that mock `execProbe` without `discoverModels`.
  const modelDiscoverer =
    deps.discoverModels ?? (deps.execProbe === undefined ? spec.discoverModels : undefined);

  const binaryPath = findBinary(spec, resolvedPath);
  if (binaryPath === null) {
    return buildCapability(spec, {
      status: "not_installed",
      binaryPath: null,
      version: null,
      configDir: requestedConfigDir,
      detail: `${spec.binaryName} CLI was not found on PATH.`,
    });
  }

  const probeEnv = buildProviderChildEnv({
    configDirEnvKey: spec.configDirEnvKey,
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

  if (version === null || !semver.gte(version, spec.minimumVersion)) {
    return buildCapability(spec, {
      status: "unsupported_version",
      binaryPath,
      version,
      configDir: requestedConfigDir,
      detail:
        version === null
          ? `Could not determine ${spec.binaryName} CLI version (requires >= ${spec.minimumVersion}).`
          : `${spec.binaryName} ${version} is below the required minimum ${spec.minimumVersion}.`,
    });
  }

  const authResult = await execProbe(binaryPath, spec.authArgs, {
    env: probeEnv,
    timeoutMillis,
  });
  const auth = spec.parseAuthStatus(authResult);
  let modelInfos: ReadonlyArray<RunnerModelInfo> | null = null;
  if (auth.signedIn && includeModels && modelDiscoverer !== undefined) {
    try {
      modelInfos = await modelDiscoverer({
        binaryPath,
        env: probeEnv,
        timeoutMillis: modelTimeoutMillis,
      });
    } catch {
      modelInfos = null;
    }
  }
  const resolvedConfigDir = requestedConfigDir ?? baseEnv[spec.configDirEnvKey] ?? null;
  let accountFingerprint: string | null | undefined = auth.accountFingerprint;
  if (auth.signedIn && spec.provider === "codex" && deps.execProbe === undefined) {
    // Augment Codex status fingerprint with stable account identity extracted from
    // `auth.json` (ignoring rotating OAuth tokens/timestamps) so account switches
    // retire sessions without false-positive retirement on routine token refreshes.
    const codexDir = resolvedConfigDir ?? path.join(explicitHome ?? homedir(), ".codex");
    const rawAuthJson = readSafeSmallFileText(path.join(codexDir, "auth.json"));
    const authFileFingerprint =
      rawAuthJson !== null ? extractCodexAuthFileFingerprint(rawAuthJson) : null;
    if (authFileFingerprint !== null) {
      accountFingerprint =
        accountFingerprint !== null && accountFingerprint !== undefined
          ? hashAccountFingerprint("codex", `${accountFingerprint}\0${authFileFingerprint}`)
          : authFileFingerprint;
    }
  } else if (auth.signedIn && spec.provider === "antigravity" && accountFingerprint === undefined) {
    const identitySignature = extractIdentitySignature(
      `${authResult.stdout}\n${authResult.stderr}`,
    );
    accountFingerprint =
      identitySignature !== null ? hashAccountFingerprint("antigravity", identitySignature) : null;
  }

  return buildCapability(spec, {
    status: auth.signedIn ? "ready" : "signed_out",
    binaryPath,
    version,
    configDir: resolvedConfigDir,
    ...(auth.signedIn && accountFingerprint !== undefined ? { accountFingerprint } : {}),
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

const readCodexAuthFileFingerprint = (
  resolvedConfigDir: string | null,
  baseEnv: NodeJS.ProcessEnv,
): string | null => {
  const explicitHome =
    typeof baseEnv.HOME === "string" && baseEnv.HOME.trim().length > 0 ? baseEnv.HOME.trim() : null;
  const codexDir = resolvedConfigDir ?? path.join(explicitHome ?? homedir(), ".codex");
  const rawAuthJson = readSafeSmallFileText(path.join(codexDir, "auth.json"));
  return rawAuthJson !== null ? extractCodexAuthFileFingerprint(rawAuthJson) : null;
};

/**
 * Short-lived `"ready"` capability cache so follow-up turns do not pay
 * sequential OS subprocess spawns on every prompt, while explicit
 * `probeCapability()` calls and `retireSessions` / errors always invalidate it.
 *
 * Cached `modelInfos` are keyed by `(binaryPath, version, configDir)` so CLI
 * upgrades or profile switches never carry over stale models from an earlier
 * binary/version.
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
        readonly codexAuthFileFp: string | null;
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
    const currentCodexAuthFileFp =
      options.spec.provider === "codex" && options.deps?.execProbe === undefined
        ? readCodexAuthFileFingerprint(capability.configDir, options.deps?.baseEnv ?? process.env)
        : null;
    const identity = cliIdentityKeyOf(capability);
    if (capability.modelInfos !== undefined && capability.modelInfos.length > 0) {
      lastModels = { identity, modelInfos: capability.modelInfos };
      cachedReady = {
        capability,
        expiresAt: Date.now() + readyTtlMillis,
        codexAuthFileFp: currentCodexAuthFileFp,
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
      codexAuthFileFp: currentCodexAuthFileFp,
    };
    return merged;
  };

  return {
    currentEpoch: (): number => invalidationEpoch,
    probeFresh: async (): Promise<RunnerProviderCapability> => {
      const startEpoch = invalidationEpoch;
      const capability = await probeProviderCapability(options.spec, {
        configDir: options.configDir ?? null,
        includeModels: true,
        ...(options.deps !== undefined ? { deps: options.deps } : {}),
      });
      return commitProbeResult(startEpoch, capability);
    },
    probeForRun: async (probeOptions?: {
      readonly bypassCache?: boolean;
    }): Promise<RunnerProviderCapability> => {
      if (
        probeOptions?.bypassCache !== true &&
        cachedReady !== undefined &&
        Date.now() < cachedReady.expiresAt
      ) {
        const cachedCap = cachedReady.capability;
        const liveCodexAuthFp =
          options.spec.provider === "codex" && options.deps?.execProbe === undefined
            ? readCodexAuthFileFingerprint(
                cachedCap.configDir,
                options.deps?.baseEnv ?? process.env,
              )
            : null;
        if (liveCodexAuthFp === cachedReady.codexAuthFileFp) {
          return cachedCap;
        }
      }
      const startEpoch = invalidationEpoch;
      const capability = await probeProviderCapability(options.spec, {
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
