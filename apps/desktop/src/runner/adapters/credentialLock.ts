import type { StudioProvider } from "@zeke/shared";
import { canonicalizeFsPath } from "./adapterUtils.ts";

/**
 * Per-(provider, canonicalConfigDir) reader/writer lock coordinating active
 * session setup/binding against auth changes and session retirement.
 *
 * Concurrency invariants:
 * - Multiple concurrent turns may hold the read lock while probing/spawning/binding
 *   their provider session.
 * - Auth changes / `RetireSessions` take the write lock with writer-preferring
 *   fairness (new readers queue behind a waiting writer to prevent starvation),
 *   advance `credentialGeneration` monotonically, and never leak entries on
 *   read-only `generationOf` lookups.
 */

export interface CredentialLocation {
  readonly provider: StudioProvider;
  readonly configDir: string | null;
}

export interface CredentialLockService {
  readonly withReadLock: <T>(
    location: CredentialLocation,
    fn: (credentialGeneration: number) => Promise<T>,
  ) => Promise<T>;
  readonly withWriteLock: <T>(
    location: CredentialLocation,
    fn: (nextGeneration: number) => Promise<T>,
    minGeneration?: number,
  ) => Promise<T>;
  readonly generationOf: (location: CredentialLocation) => number;
}

interface LockBucket {
  generation: number;
  activeReaders: number;
  writerActive: boolean;
  readonly pendingWriters: Array<() => void>;
  readonly pendingReaders: Array<() => void>;
}

/**
 * Canonicalizes a provider config directory path so symlinked or trailing-slash
 * aliases share one lock bucket. `null` / empty strings map to `"<default>"`.
 */
export const canonicalizeConfigDir = (configDir: string | null | undefined): string => {
  if (configDir === null || configDir === undefined || configDir.trim().length === 0) {
    return "<default>";
  }
  return canonicalizeFsPath(configDir);
};

const canonicalCredentialKey = (location: CredentialLocation): string =>
  `${location.provider}::${canonicalizeConfigDir(location.configDir)}`;

export const makeCredentialLock = (): CredentialLockService => {
  const buckets = new Map<string, LockBucket>();

  const getOrCreateBucket = (location: CredentialLocation): LockBucket => {
    const key = canonicalCredentialKey(location);
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      bucket = {
        generation: 0,
        activeReaders: 0,
        writerActive: false,
        pendingWriters: [],
        pendingReaders: [],
      };
      buckets.set(key, bucket);
    }
    return bucket;
  };

  const drainWaiters = (bucket: LockBucket) => {
    if (bucket.writerActive) {
      return;
    }
    if (bucket.pendingWriters.length > 0) {
      if (bucket.activeReaders === 0) {
        const nextWriter = bucket.pendingWriters.shift();
        if (nextWriter !== undefined) {
          bucket.writerActive = true;
          nextWriter();
        }
      }
      return;
    }
    while (bucket.pendingReaders.length > 0) {
      const nextReader = bucket.pendingReaders.shift();
      if (nextReader !== undefined) {
        bucket.activeReaders += 1;
        nextReader();
      }
    }
  };

  const acquireRead = (bucket: LockBucket): Promise<void> =>
    new Promise<void>((resolve) => {
      if (!bucket.writerActive && bucket.pendingWriters.length === 0) {
        bucket.activeReaders += 1;
        resolve();
        return;
      }
      bucket.pendingReaders.push(resolve);
    });

  const releaseRead = (bucket: LockBucket) => {
    bucket.activeReaders = Math.max(0, bucket.activeReaders - 1);
    drainWaiters(bucket);
  };

  const acquireWrite = (bucket: LockBucket): Promise<void> =>
    new Promise<void>((resolve) => {
      if (!bucket.writerActive && bucket.activeReaders === 0) {
        bucket.writerActive = true;
        resolve();
        return;
      }
      bucket.pendingWriters.push(resolve);
    });

  const releaseWrite = (bucket: LockBucket) => {
    bucket.writerActive = false;
    drainWaiters(bucket);
  };

  const advanceBucketGeneration = (bucket: LockBucket, minGeneration?: number): number => {
    // When Main supplies an explicit `minGeneration` (sync or retirement), align
    // monotonically to `Math.max(current, minGeneration)` without jumping past
    // Main's tracked generation. Only bump `+ 1` for unnumbered local invalidations.
    bucket.generation =
      minGeneration === undefined
        ? bucket.generation + 1
        : Math.max(bucket.generation, minGeneration);
    return bucket.generation;
  };

  return {
    withReadLock: async (location, fn) => {
      const bucket = getOrCreateBucket(location);
      await acquireRead(bucket);
      try {
        return await fn(bucket.generation);
      } finally {
        releaseRead(bucket);
      }
    },

    withWriteLock: async (location, fn, minGeneration) => {
      const bucket = getOrCreateBucket(location);
      await acquireWrite(bucket);
      try {
        const nextGeneration = advanceBucketGeneration(bucket, minGeneration);
        return await fn(nextGeneration);
      } finally {
        releaseWrite(bucket);
      }
    },

    generationOf: (location) => buckets.get(canonicalCredentialKey(location))?.generation ?? 0,
  };
};

export interface AccountFingerprintReconcileResult {
  readonly retired: boolean;
  readonly runCredentialGeneration: number;
}

/**
 * Synchronizes an adapter's observed CLI `accountFingerprint` against its
 * per-`configDir` cache under `credentialLock` so:
 * - Concurrent runs observing the same account switch perform shared teardown
 *   exactly once, yet EVERY resuming run (`nativeSessionRef !== null`) fails closed.
 * - Any interleaved `retireSessions` barrier (whether advancing generation or
 *   clearing the fingerprint cache) is never overwritten by a stale pre-retirement
 *   probe and always marks the stale run `retired: true`.
 */
export const reconcileAdapterAccountFingerprint = async (params: {
  readonly credentialLock: CredentialLockService;
  readonly lastFingerprintByConfigDir: Map<string, string | null>;
  readonly provider: StudioProvider;
  readonly configDir: string | null;
  readonly canonicalConfigDir: string;
  readonly startGeneration: number;
  readonly observedFingerprint: string | null;
  readonly hasNativeSessionRef: boolean;
  readonly onAccountSwitch: (nextGeneration: number) => Promise<void>;
}): Promise<AccountFingerprintReconcileResult> => {
  const {
    credentialLock,
    lastFingerprintByConfigDir,
    provider,
    configDir,
    canonicalConfigDir,
    startGeneration,
    observedFingerprint,
    hasNativeSessionRef,
    onAccountSwitch,
  } = params;

  let runCredentialGeneration = startGeneration;
  let switchedAccount = false;
  let retiredDuringSetup = false;

  const prevFingerprint = lastFingerprintByConfigDir.get(canonicalConfigDir);
  if (prevFingerprint !== undefined && prevFingerprint !== observedFingerprint) {
    await credentialLock.withWriteLock(
      { provider, configDir },
      async (nextGeneration) => {
        const lockedPrev = lastFingerprintByConfigDir.get(canonicalConfigDir);
        if (nextGeneration > startGeneration + 1 || lockedPrev === undefined) {
          // Concurrent `retireSessions` or another retirement advanced past this switch;
          // never write a stale pre-retirement fingerprint back into the cache.
          retiredDuringSetup = true;
          return;
        }
        if (lockedPrev === prevFingerprint) {
          switchedAccount = true;
          runCredentialGeneration = nextGeneration;
          await onAccountSwitch(nextGeneration);
          lastFingerprintByConfigDir.set(canonicalConfigDir, observedFingerprint);
          return;
        }
        if (lockedPrev === observedFingerprint) {
          // A sibling run already executed this exact account switch; skip duplicate
          // teardown while still rejecting any resuming run from the prior account.
          switchedAccount = true;
          runCredentialGeneration = nextGeneration;
          return;
        }
        // A third account intervened while waiting for the write lock.
        retiredDuringSetup = true;
      },
      startGeneration + 1,
    );
  } else if (prevFingerprint === undefined) {
    await credentialLock.withReadLock({ provider, configDir }, async (gen) => {
      if (gen !== startGeneration) {
        retiredDuringSetup = true;
        return;
      }
      const current = lastFingerprintByConfigDir.get(canonicalConfigDir);
      if (current === undefined) {
        lastFingerprintByConfigDir.set(canonicalConfigDir, observedFingerprint);
      } else if (current !== observedFingerprint) {
        retiredDuringSetup = true;
      }
    });
  }

  return {
    retired: retiredDuringSetup || (switchedAccount && hasNativeSessionRef),
    runCredentialGeneration,
  };
};
