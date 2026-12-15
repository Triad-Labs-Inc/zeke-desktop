import type { StudioProvider } from "@zeke/shared";
import { realpathSync } from "node:fs";
import path from "node:path";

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
  const resolved = path.resolve(configDir);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
};

/** Canonicalizes a filesystem executable path (for Codex server pool keys). */
export const canonicalizeBinaryPath = (binaryPath: string): string => {
  const resolved = path.resolve(binaryPath);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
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
    const floor = minGeneration ?? bucket.generation + 1;
    bucket.generation = Math.max(bucket.generation + 1, floor);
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
