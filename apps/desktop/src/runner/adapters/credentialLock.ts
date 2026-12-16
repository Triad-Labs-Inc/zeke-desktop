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

interface SessionOriginRecord {
  readonly generation: number;
  readonly fingerprint: string | null;
}

interface ConfigDirAccountBoundary {
  lastFingerprint: string | null | undefined;
  minAllowedGeneration: number;
  readonly sessionOrigins: Map<string, SessionOriginRecord>;
  readonly retiredRefs: Set<string>;
}

const maxTrackedSessionsPerConfigDir = 2_000;

const recordBoundedOrigin = (
  boundary: ConfigDirAccountBoundary,
  nativeSessionRef: string,
  origin: SessionOriginRecord,
) => {
  if (
    boundary.sessionOrigins.size >= maxTrackedSessionsPerConfigDir &&
    !boundary.sessionOrigins.has(nativeSessionRef)
  ) {
    const oldestKey = boundary.sessionOrigins.keys().next().value;
    if (oldestKey !== undefined) {
      boundary.sessionOrigins.delete(oldestKey);
    }
  }
  boundary.sessionOrigins.set(nativeSessionRef, origin);
};

const recordBoundedRetiredRef = (boundary: ConfigDirAccountBoundary, nativeSessionRef: string) => {
  if (
    boundary.retiredRefs.size >= maxTrackedSessionsPerConfigDir &&
    !boundary.retiredRefs.has(nativeSessionRef)
  ) {
    const oldest = boundary.retiredRefs.values().next().value;
    if (oldest !== undefined) {
      boundary.retiredRefs.delete(oldest);
    }
  }
  boundary.retiredRefs.add(nativeSessionRef);
};

const isSessionRefDisallowed = (
  boundary: ConfigDirAccountBoundary,
  nativeSessionRef: string | null,
  sessionCredentialGeneration: number | null | undefined,
  expectedAccountFingerprint: string | null | undefined,
  currentGeneration: number,
  observedFingerprint: string | null,
): boolean => {
  if (nativeSessionRef === null) {
    return false;
  }
  if (boundary.retiredRefs.has(nativeSessionRef)) {
    return true;
  }
  if (expectedAccountFingerprint !== null && expectedAccountFingerprint !== undefined) {
    if (observedFingerprint !== expectedAccountFingerprint) {
      return true;
    }
  } else if (
    !boundary.sessionOrigins.has(nativeSessionRef) &&
    (expectedAccountFingerprint === null || observedFingerprint !== null)
  ) {
    // Cold resume without a verified persisted accountFingerprint (e.g., migrated legacy
    // v2->v3 session or cold resume under a verified live account without an expected
    // fingerprint): fail closed rather than risking cross-account resume across restarts.
    return true;
  }
  const effectiveMinGeneration = Math.max(boundary.minAllowedGeneration, currentGeneration);
  if (
    sessionCredentialGeneration !== null &&
    sessionCredentialGeneration !== undefined &&
    sessionCredentialGeneration < effectiveMinGeneration
  ) {
    return true;
  }
  const origin = boundary.sessionOrigins.get(nativeSessionRef);
  if (origin !== undefined) {
    if (origin.generation < effectiveMinGeneration || origin.fingerprint !== observedFingerprint) {
      return true;
    }
  }
  return false;
};

export interface AccountSessionTracker {
  readonly markRetired: (canonicalConfigDir: string, nextGeneration: number) => void;
  readonly recordBoundSession: (params: {
    readonly canonicalConfigDir: string;
    readonly nativeSessionRef: string;
    readonly credentialGeneration: number;
    readonly accountFingerprint: string | null;
  }) => void;
  readonly reconcileRun: (params: {
    readonly credentialLock: CredentialLockService;
    readonly provider: StudioProvider;
    readonly configDir: string | null;
    readonly canonicalConfigDir: string;
    readonly startGeneration: number;
    readonly observedFingerprint: string | null;
    readonly nativeSessionRef: string | null;
    readonly sessionCredentialGeneration?: number | null;
    readonly expectedAccountFingerprint?: string | null;
    readonly onAccountSwitch: (nextGeneration: number) => Promise<void>;
  }) => Promise<AccountFingerprintReconcileResult>;
}

/**
 * Persists per-`configDir` account-fingerprint and session-retirement boundaries
 * inside an adapter so:
 * - Concurrent runs observing the same account switch perform shared teardown
 *   exactly once, yet EVERY resuming run (`nativeSessionRef !== null`) fails closed.
 * - Subsequent retries of a retired or prior-account `nativeSessionRef` remain
 *   rejected across future runs, even after `lastFingerprint` has updated to the
 *   new account.
 * - Any interleaved `retireSessions` barrier advances `minAllowedGeneration`,
 *   invalidates all earlier bound sessions, and is never overwritten by a stale probe.
 */
export const makeAccountSessionTracker = (): AccountSessionTracker => {
  const boundaries = new Map<string, ConfigDirAccountBoundary>();

  const getOrCreateBoundary = (canonicalConfigDir: string): ConfigDirAccountBoundary => {
    let boundary = boundaries.get(canonicalConfigDir);
    if (boundary === undefined) {
      boundary = {
        lastFingerprint: undefined,
        minAllowedGeneration: 0,
        sessionOrigins: new Map(),
        retiredRefs: new Set(),
      };
      boundaries.set(canonicalConfigDir, boundary);
    }
    return boundary;
  };

  return {
    markRetired: (canonicalConfigDir, nextGeneration) => {
      const boundary = getOrCreateBoundary(canonicalConfigDir);
      boundary.lastFingerprint = undefined;
      boundary.minAllowedGeneration = Math.max(boundary.minAllowedGeneration, nextGeneration);
    },

    recordBoundSession: ({
      canonicalConfigDir,
      nativeSessionRef,
      credentialGeneration,
      accountFingerprint,
    }) => {
      const boundary = getOrCreateBoundary(canonicalConfigDir);
      recordBoundedOrigin(boundary, nativeSessionRef, {
        generation: credentialGeneration,
        fingerprint: accountFingerprint,
      });
    },

    reconcileRun: async ({
      credentialLock,
      provider,
      configDir,
      canonicalConfigDir,
      startGeneration,
      observedFingerprint,
      nativeSessionRef,
      sessionCredentialGeneration,
      expectedAccountFingerprint,
      onAccountSwitch,
    }) => {
      const boundary = getOrCreateBoundary(canonicalConfigDir);
      let runCredentialGeneration = startGeneration;
      let switchedAccount = false;
      let retiredDuringSetup = false;

      const prevFingerprint = boundary.lastFingerprint;
      if (prevFingerprint !== undefined && prevFingerprint !== observedFingerprint) {
        await credentialLock.withWriteLock(
          { provider, configDir },
          async (nextGeneration) => {
            boundary.minAllowedGeneration = Math.max(boundary.minAllowedGeneration, nextGeneration);
            if (nativeSessionRef !== null) {
              recordBoundedRetiredRef(boundary, nativeSessionRef);
            }
            const lockedPrev = boundary.lastFingerprint;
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
              boundary.lastFingerprint = observedFingerprint;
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
      } else {
        await credentialLock.withReadLock({ provider, configDir }, async (gen) => {
          if (gen !== startGeneration) {
            retiredDuringSetup = true;
            return;
          }
          if (boundary.lastFingerprint === undefined) {
            boundary.lastFingerprint = observedFingerprint;
          } else if (boundary.lastFingerprint !== observedFingerprint) {
            retiredDuringSetup = true;
            return;
          }
          if (
            isSessionRefDisallowed(
              boundary,
              nativeSessionRef,
              sessionCredentialGeneration,
              expectedAccountFingerprint,
              gen,
              observedFingerprint,
            )
          ) {
            retiredDuringSetup = true;
          }
        });
      }

      return {
        retired: retiredDuringSetup || (switchedAccount && nativeSessionRef !== null),
        runCredentialGeneration,
      };
    },
  };
};
