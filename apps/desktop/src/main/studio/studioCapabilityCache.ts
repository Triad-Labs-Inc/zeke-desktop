import { RunnerModelInfo, type RunnerProviderCapability, StudioProvider } from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { lstatSync, readFileSync } from "node:fs";
import { writePrivateFile } from "../privateFile.ts";
import { fallbackAuthCommands, fallbackInstallCommands } from "./studioProjection.ts";

/**
 * Best-effort disk cache of last-known-good discovered CLI model catalogs for
 * Studio (`userData/<serverFolder>/studio-model-cache.json`).
 *
 * Security & privacy invariants:
 * - Persists ONLY non-sensitive model metadata keyed by `(provider, binaryPath,
 *   version, configDir)` — never auth tokens, cookies, emails, `detail` strings,
 *   or shell `authCommand`/`installCommand` strings (those always come from
 *   static trusted constants in `studioProjection.ts`).
 * - Rejects symlinks (`lstatSync`), enforces a 512 KiB read cap and bounded
 *   Effect `Schema` validation on both load and per-entry write.
 * - Writes atomically through canonical `writePrivateFile` (`open("wx", 0o600)`
 *   + rename) via a serialized chain that always reads the latest monotonic state.
 */

const maxCacheFileBytes = 512 * 1024;
const maxCachedProviders = 16;
const maxCachedModelsPerProvider = 64;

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

const StudioModelCacheFile = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  entries: Schema.Array(CachedProviderModels).check(Schema.isMaxLength(maxCachedProviders)),
});
const decodeCacheEntry = Schema.decodeUnknownOption(CachedProviderModels);
const decodeCacheJson = Schema.decodeUnknownOption(Schema.fromJsonString(StudioModelCacheFile));

export interface StudioModelCacheStore {
  readonly load: () => ReadonlyArray<RunnerProviderCapability>;
  readonly save: (
    getLatestCapabilities: () => ReadonlyArray<RunnerProviderCapability>,
  ) => Effect.Effect<void>;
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

export const makeFileStudioModelCache = (filePath: string): StudioModelCacheStore => {
  let writeChain: Promise<void> = Promise.resolve();

  const writeSnapshot = async (
    capabilities: ReadonlyArray<RunnerProviderCapability>,
  ): Promise<void> => {
    const payload: typeof StudioModelCacheFile.Type = {
      schemaVersion: 1,
      entries: toCacheEntries(capabilities, new Date().toISOString()),
    };
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    if (Buffer.byteLength(serialized, "utf8") > maxCacheFileBytes) {
      return;
    }
    await writePrivateFile(filePath, serialized);
  };

  return {
    load: () => {
      try {
        // `lstatSync` rejects symlinks, directories, FIFOs, and oversized files before reading.
        const stats = lstatSync(filePath);
        if (!stats.isFile() || stats.size === 0 || stats.size > maxCacheFileBytes) {
          return [];
        }
        const decoded = decodeCacheJson(readFileSync(filePath, "utf8"));
        if (Option.isNone(decoded)) {
          return [];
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
        return seeded;
      } catch {
        return [];
      }
    },

    save: (getLatestCapabilities) =>
      Effect.promise(() => {
        const next = writeChain
          .then(() => writeSnapshot(getLatestCapabilities()))
          .catch(() => undefined);
        writeChain = next;
        return next;
      }),
  };
};
