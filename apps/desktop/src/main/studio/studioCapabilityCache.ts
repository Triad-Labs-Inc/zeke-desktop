import {
  RunnerModelInfo,
  type RunnerProviderCapability,
  StudioProvider,
  type StudioScope,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync } from "node:fs";
import { writePrivateFile } from "../privateFile.ts";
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
 * - Rejects symlinks (`lstatSync`), non-regular files, and oversized files
 *   (> 512 KiB) before reading, and enforces bounded Effect `Schema` validation
 *   on both load and per-entry write.
 * - Writes atomically through canonical `writePrivateFile` (`open("wx", 0o600)`
 *   + rename) via a serialized chain that always reads the latest monotonic state.
 */

const maxCacheFileBytes = 512 * 1024;
const maxCachedProviders = 16;
const maxCachedModelsPerProvider = 64;
const maxCachedScopes = 64;

const CachedProviderModels = Schema.Struct({
  provider: StudioProvider,
  binaryPath: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  version: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  minimumVersion: Schema.NullOr(Schema.String.check(Schema.isMaxLength(128))),
  configDir: Schema.NullOr(Schema.String.check(Schema.isMaxLength(1024))),
  modelInfos: Schema.Array(RunnerModelInfo).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(maxCachedModelsPerProvider),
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

const toSeedCapability = (entry: CachedProviderModels): RunnerProviderCapability => ({
  provider: entry.provider,
  status: "ready",
  binaryPath: entry.binaryPath,
  version: entry.version,
  minimumVersion: entry.minimumVersion,
  configDir: entry.configDir,
  models: entry.modelInfos.map((m) => m.id),
  modelInfos: entry.modelInfos,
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
    // Validate each candidate individually so one oversize entry cannot invalidate the whole cache.
    const candidate = decodeCacheEntry({
      provider: cap.provider,
      binaryPath: cap.binaryPath,
      version: cap.version,
      minimumVersion: cap.minimumVersion,
      configDir: cap.configDir,
      modelInfos: cap.modelInfos.slice(0, maxCachedModelsPerProvider),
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
  // Open with `O_NOFOLLOW` and `fstatSync(fd)` on the opened descriptor so a
  // symlink/FIFO swap between stat and read cannot bypass containment or size caps.
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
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
