import {
  isStudioPermissionMode,
  RunnerModelInfo,
  runnerModelOptionLimits,
  type RunnerProviderCapability,
  StudioPermissionMode,
  StudioProvider,
  studioProviderPermissionModes,
  type StudioScope,
} from "@zeke/shared";
import { codexPersistentEffort } from "@zeke/shared/studioState";
import { Effect, Option, Schema } from "effect";
import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync } from "node:fs";
import { writePrivateFile } from "../privateFile.ts";
import {
  sanitizeDriverKind,
  sanitizeModelInfoOptions,
  sanitizeProviderInstanceId,
} from "./studioCapabilitySanitize.ts";
import { scopeKeyOf } from "./studioProjection.ts";
import { fallbackAuthCommands, fallbackInstallCommands } from "./studioProviderActions.ts";

export const disconnectedAccountPrefix = (accountId: string): string =>
  `${createHash("sha256").update(accountId).digest("hex").slice(0, 16)}:`;

export const disconnectedScopeKeyOf = (scope: StudioScope): string =>
  `${disconnectedAccountPrefix(scope.accountId)}${scopeKeyOf(scope)}`;

/**
 * Best-effort disk cache of last-known-good discovered CLI model catalogs and
 * Studio-level disconnected provider preferences
 * (`userData/<serverFolder>/studio-model-cache.json`).
 *
 * Security & privacy invariants:
 * - Persists ONLY non-sensitive model metadata keyed by `(provider, binaryPath,
 *   version, configDir)` plus `disconnectedProviders` — never auth tokens, API
 *   keys, cookies, emails, `detail` strings, or shell `authCommand` /
 *   `installCommand` strings (those always hydrate from static trusted constants).
 * - Rejects symlinks (`openSync` with `O_NOFOLLOW | O_NONBLOCK`), non-regular
 *   files (`fstatSync(fd)`), and oversized files (> 512 KiB) before reading,
 *   and enforces bounded Effect `Schema` validation on both load and per-entry write.
 * - Writes atomically through canonical `writePrivateFile` (`open("wx", 0o600)`
 *   + rename) via a serialized chain that always reads the latest monotonic state.
 */

const maxCacheFileBytes = 512 * 1024;
const maxCachedProviders = 16;
const maxCachedModelsPerProvider = 64;
const maxCachedScopes = 64;

const CachedProviderModels = Schema.Struct({
  provider: StudioProvider,
  // Optional so `schemaVersion: 1` files written before multi-harness fields still load.
  driverKind: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  ),
  providerInstanceId: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  ),
  binaryPath: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  version: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  minimumVersion: Schema.NullOr(Schema.String.check(Schema.isMaxLength(128))),
  configDir: Schema.NullOr(Schema.String.check(Schema.isMaxLength(1024))),
  accountFingerprint: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
  ),
  modelInfos: Schema.Array(RunnerModelInfo).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(maxCachedModelsPerProvider),
  ),
  // Optional so `schemaVersion: 1` files written before it still load.
  supportedPermissionModes: Schema.optionalKey(
    Schema.Array(StudioPermissionMode).check(Schema.isMaxLength(8)),
  ),
  updatedAt: Schema.String.check(Schema.isMaxLength(64)),
});
type CachedProviderModels = typeof CachedProviderModels.Type;

const ScopedDisconnectedEntry = Schema.Struct({
  scopeKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  providers: Schema.Array(StudioProvider).check(Schema.isMaxLength(maxCachedProviders)),
});

const StudioModelCacheFile = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  entries: Schema.Array(CachedProviderModels).check(Schema.isMaxLength(maxCachedProviders)),
  disconnectedByScope: Schema.optionalKey(
    Schema.Array(ScopedDisconnectedEntry).check(Schema.isMaxLength(maxCachedScopes)),
  ),
});

const decodeCacheEntry = Schema.decodeUnknownOption(CachedProviderModels);
const decodeCacheJson = Schema.decodeUnknownOption(Schema.fromJsonString(StudioModelCacheFile));

export interface StudioCapabilityCacheSnapshot {
  readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
  readonly disconnectedByScope: Readonly<Record<string, ReadonlyArray<StudioProvider>>>;
}

export interface StudioModelCacheStore {
  readonly load: () => StudioCapabilityCacheSnapshot;
  readonly save: (getLatest: () => StudioCapabilityCacheSnapshot) => Effect.Effect<void>;
}

const sensitiveTokenPattern =
  /(?:\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}\b|\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b|\bxox[a-z]-[A-Za-z0-9-]{10,}\b|\bAIza[0-9A-Za-z_-]{20,}\b|\bBearer\s+[A-Za-z0-9._~+/-]{12,}\b|\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b)/gi;

const sanitizeCachedText = (value: string): string =>
  value.replace(sensitiveTokenPattern, "[redacted]");

const containsSensitiveToken = (value: string): boolean => {
  sensitiveTokenPattern.lastIndex = 0;
  return sensitiveTokenPattern.test(value);
};

const redactModelOptions = (info: RunnerModelInfo): RunnerModelInfo => {
  const bounded = sanitizeModelInfoOptions(info);
  if (bounded.options === undefined) {
    return bounded;
  }
  const options = bounded.options.flatMap((option) => {
    if (containsSensitiveToken(option.id)) {
      return [];
    }
    const values = option.values
      .filter((value) => !containsSensitiveToken(value.id))
      .map((value) => {
        const label = sanitizeCachedText(value.label)
          .trim()
          .slice(0, runnerModelOptionLimits.maxLabelLength)
          .trim();
        return { id: value.id, label: label.length > 0 ? label : value.id };
      });
    if (values.length === 0) {
      return [];
    }
    const label = sanitizeCachedText(option.label)
      .trim()
      .slice(0, runnerModelOptionLimits.maxLabelLength)
      .trim();
    return [
      {
        id: option.id,
        label: label.length > 0 ? label : option.id,
        values,
        default:
          option.default !== null && values.some((value) => value.id === option.default)
            ? option.default
            : null,
      },
    ];
  });
  const { options: _replaced, ...rest } = bounded;
  return options.length > 0 ? { ...rest, options } : rest;
};

const sanitizeCachedModelInfo = (info: RunnerModelInfo): RunnerModelInfo | null => {
  const safeId = info.id.trim();
  if (safeId.length === 0 || containsSensitiveToken(safeId)) {
    return null;
  }
  const safeLabel = sanitizeCachedText(info.label).trim();
  const safeDescription =
    info.description !== null ? sanitizeCachedText(info.description).trim() : null;
  return redactModelOptions({
    ...info,
    id: safeId,
    label: safeLabel.length > 0 ? safeLabel : safeId,
    description: safeDescription !== null && safeDescription.length > 0 ? safeDescription : null,
  });
};

const sanitizePermissionModes = (
  modes: ReadonlyArray<unknown> | undefined,
  provider: StudioProvider,
): ReadonlyArray<StudioPermissionMode> | undefined => {
  if (modes === undefined) {
    return undefined;
  }
  const allowed = studioProviderPermissionModes[provider];
  const valid: Array<StudioPermissionMode> = [];
  for (const mode of modes) {
    if (isStudioPermissionMode(mode) && allowed.includes(mode) && !valid.includes(mode)) {
      valid.push(mode);
    }
  }
  return valid.length > 0 ? valid : undefined;
};

/** Catalogs saved before discovery left Persistent out can still list it. */
const withoutPersistentEffort = (info: RunnerModelInfo): RunnerModelInfo =>
  info.options === undefined
    ? info
    : {
        ...info,
        options: info.options.map((option) =>
          option.id === "reasoning_effort"
            ? {
                ...option,
                values: option.values.filter((value) => value.id !== codexPersistentEffort),
                default: option.default === codexPersistentEffort ? null : option.default,
              }
            : option,
        ),
      };

const toSeedCapability = (entry: CachedProviderModels): RunnerProviderCapability => ({
  provider: entry.provider,
  driverKind: sanitizeDriverKind(entry.driverKind, entry.provider),
  providerInstanceId: sanitizeProviderInstanceId(entry.providerInstanceId, entry.provider),
  status: "ready",
  binaryPath: entry.binaryPath,
  version: entry.version,
  minimumVersion: entry.minimumVersion,
  configDir: entry.configDir,
  ...(entry.accountFingerprint !== undefined
    ? { accountFingerprint: entry.accountFingerprint }
    : {}),
  models: entry.modelInfos.map((m) => m.id),
  modelInfos: entry.modelInfos.map((info) => {
    const safe = sanitizeModelInfoOptions(info);
    return entry.provider === "codex" ? withoutPersistentEffort(safe) : safe;
  }),
  supportedPermissionModes:
    sanitizePermissionModes(entry.supportedPermissionModes, entry.provider) ??
    studioProviderPermissionModes[entry.provider],
  // Always hydrate commands from static trusted constants, never from disk.
  authCommand: fallbackAuthCommands[entry.provider],
  installCommand: fallbackInstallCommands[entry.provider],
  // `detail: null` marks disk-seeded entries as unverified until a live probe completes.
  detail: null,
});

const toCacheEntries = (
  capabilities: ReadonlyArray<RunnerProviderCapability>,
  updatedAt: string,
): ReadonlyArray<CachedProviderModels> => {
  const entries: Array<CachedProviderModels> = [];
  const seen = new Set<StudioProvider>();
  for (const cap of capabilities) {
    if (
      entries.length >= maxCachedProviders ||
      seen.has(cap.provider) ||
      cap.status !== "ready" ||
      cap.binaryPath === null ||
      cap.binaryPath.length === 0 ||
      cap.version === null ||
      cap.version.length === 0 ||
      cap.modelInfos === undefined ||
      cap.modelInfos.length === 0
    ) {
      continue;
    }
    const safeModels = cap.modelInfos
      .slice(0, maxCachedModelsPerProvider)
      .map(sanitizeCachedModelInfo)
      .filter((entry): entry is RunnerModelInfo => entry !== null);
    if (safeModels.length === 0) {
      continue;
    }
    const safePermissionModes = sanitizePermissionModes(cap.supportedPermissionModes, cap.provider);
    // Validate each candidate individually so one oversize entry cannot invalidate the whole cache.
    const candidate = decodeCacheEntry({
      provider: cap.provider,
      driverKind: sanitizeDriverKind(cap.driverKind, cap.provider),
      providerInstanceId: sanitizeProviderInstanceId(cap.providerInstanceId, cap.provider),
      binaryPath: cap.binaryPath,
      version: cap.version,
      minimumVersion: cap.minimumVersion,
      configDir: cap.configDir,
      ...(cap.accountFingerprint !== undefined
        ? { accountFingerprint: cap.accountFingerprint }
        : {}),
      modelInfos: safeModels,
      ...(safePermissionModes !== undefined
        ? { supportedPermissionModes: safePermissionModes }
        : {}),
      updatedAt,
    });
    if (Option.isNone(candidate)) {
      continue;
    }
    seen.add(cap.provider);
    entries.push(candidate.value);
  }
  return entries;
};

const readPrivateCacheFileSync = (filePath: string): string | null => {
  // Open with `O_NOFOLLOW | O_NONBLOCK` and `fstatSync(fd)` on the opened descriptor so a
  // symlink or FIFO swap cannot block Main or bypass containment/size caps.
  const flags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(filePath, flags);
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size === 0 || stats.size > maxCacheFileBytes) {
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
        // Ignore close error on read-only handle.
      }
    }
  }
};

export const makeFileStudioModelCache = (filePath: string): StudioModelCacheStore => {
  let writeChain: Promise<void> = Promise.resolve();

  const writeSnapshot = async (snapshot: StudioCapabilityCacheSnapshot): Promise<void> => {
    const scopedEntries: Array<typeof ScopedDisconnectedEntry.Type> = [];
    for (const [scopeKey, providers] of Object.entries(snapshot.disconnectedByScope)) {
      if (
        scopedEntries.length >= maxCachedScopes ||
        scopeKey.length === 0 ||
        scopeKey.length > 256
      ) {
        continue;
      }
      const uniqueProviders = Array.from(new Set(providers)).slice(0, maxCachedProviders);
      if (uniqueProviders.length > 0) {
        scopedEntries.push({ scopeKey, providers: uniqueProviders });
      }
    }
    const payload: typeof StudioModelCacheFile.Type = {
      schemaVersion: 1,
      entries: toCacheEntries(snapshot.capabilities, new Date().toISOString()),
      ...(scopedEntries.length > 0 ? { disconnectedByScope: scopedEntries } : {}),
    };
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    if (Buffer.byteLength(serialized, "utf8") > maxCacheFileBytes) {
      return;
    }
    await writePrivateFile(filePath, serialized);
  };

  return {
    load: (): StudioCapabilityCacheSnapshot => {
      const rawText = readPrivateCacheFileSync(filePath);
      if (rawText === null) {
        return { capabilities: [], disconnectedByScope: {} };
      }
      const decoded = decodeCacheJson(rawText);
      if (Option.isNone(decoded)) {
        return { capabilities: [], disconnectedByScope: {} };
      }
      const disconnectedByScope: Record<string, ReadonlyArray<StudioProvider>> = {};
      for (const entry of decoded.value.disconnectedByScope ?? []) {
        const unique = Array.from(new Set(entry.providers));
        if (unique.length > 0) {
          disconnectedByScope[entry.scopeKey] = unique;
        }
      }
      const seen = new Set<StudioProvider>();
      const seeded: Array<RunnerProviderCapability> = [];
      for (const entry of decoded.value.entries) {
        if (seen.has(entry.provider)) {
          continue;
        }
        seen.add(entry.provider);
        seeded.push(toSeedCapability(entry));
      }
      return {
        capabilities: seeded,
        disconnectedByScope,
      };
    },

    save: (getLatest) =>
      Effect.promise(() => {
        const next = writeChain.then(() => writeSnapshot(getLatest())).catch(() => undefined);
        writeChain = next;
        return next;
      }),
  };
};
