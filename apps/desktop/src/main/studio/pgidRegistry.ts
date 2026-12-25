import { escalateKillProcessGroup, isSafeTargetPgid } from "../../runner/ProcessHost.ts";

/**
 * Bounded per-`(epoch, runId)` process-group registry owned by Main.
 *
 * Tracks detached child PGIDs (strictly rejecting `pgid <= 1`, own PID, and
 * parent PID) so Main can reap surviving process trees surgically on
 * sleep-stall or epoch-wide on runner crash/shutdown without ever signaling the
 * user session.
 */

export const defaultMaxTrackedPgids = 256;

export interface EpochPgidRegistry {
  readonly count: () => number;
  /** The groups one epoch's runner has registered, by the id each was registered under. */
  readonly forEpoch: (targetEpoch: number) => ReadonlyMap<string, ReadonlyArray<number>>;
  readonly record: (targetEpoch: number, runId: string, pgid: number) => boolean;
  readonly remove: (targetEpoch: number, runId: string, pgid: number) => void;
  readonly killForRun: (targetEpoch: number, runId: string) => Promise<void>;
  readonly killForEpoch: (targetEpoch: number) => Promise<void>;
  readonly killAll: () => Promise<void>;
}

export const makeEpochPgidRegistry = (
  killGraceMillis: number,
  maxTrackedPgids = defaultMaxTrackedPgids,
): EpochPgidRegistry => {
  const byEpoch = new Map<number, Map<string, Set<number>>>();
  const inFlightByPgid = new Map<
    number,
    {
      readonly epoch: number;
      readonly runId: string;
      readonly promise: Promise<void>;
    }
  >();

  const count = (): number => {
    let total = 0;
    for (const byRun of byEpoch.values()) {
      for (const set of byRun.values()) {
        total += set.size;
      }
    }
    return total;
  };

  const forEpoch = (targetEpoch: number): ReadonlyMap<string, ReadonlyArray<number>> =>
    new Map(Array.from(byEpoch.get(targetEpoch) ?? [], ([runId, set]) => [runId, Array.from(set)]));

  const record = (targetEpoch: number, runId: string, pgid: number): boolean => {
    if (!isSafeTargetPgid(pgid)) {
      return false;
    }
    let byRun = byEpoch.get(targetEpoch);
    const existingSet = byRun?.get(runId);
    if (existingSet?.has(pgid)) {
      return true;
    }
    if (count() >= maxTrackedPgids) {
      return false;
    }
    if (byRun === undefined) {
      byRun = new Map();
      byEpoch.set(targetEpoch, byRun);
    }
    let set = byRun.get(runId);
    if (set === undefined) {
      set = new Set();
      byRun.set(runId, set);
    }
    set.add(pgid);
    return true;
  };

  const remove = (targetEpoch: number, runId: string, pgid: number) => {
    const byRun = byEpoch.get(targetEpoch);
    const set = byRun?.get(runId);
    if (byRun === undefined || set === undefined) {
      return;
    }
    set.delete(pgid);
    if (set.size === 0) {
      byRun.delete(runId);
    }
    if (byRun.size === 0) {
      byEpoch.delete(targetEpoch);
    }
  };

  const reapPgid = (targetEpoch: number, runId: string, pgid: number): Promise<void> => {
    const existing = inFlightByPgid.get(pgid);
    if (existing !== undefined) {
      return existing.promise;
    }
    // Keep PGID tracked until SIGTERM -> SIGKILL teardown completes so concurrent
    // `killForEpoch` / `killAll` calls wait for child death before returning.
    const promise = escalateKillProcessGroup(pgid, killGraceMillis)
      .catch(() => undefined)
      .finally(() => {
        if (inFlightByPgid.get(pgid)?.promise === promise) {
          inFlightByPgid.delete(pgid);
        }
        remove(targetEpoch, runId, pgid);
      });
    inFlightByPgid.set(pgid, { epoch: targetEpoch, runId, promise });
    return promise;
  };

  const killForRun = async (targetEpoch: number, runId: string) => {
    const tasks = new Set<Promise<void>>();
    const set = byEpoch.get(targetEpoch)?.get(runId);
    if (set !== undefined) {
      for (const pgid of Array.from(set)) {
        tasks.add(reapPgid(targetEpoch, runId, pgid));
      }
    }
    for (const entry of inFlightByPgid.values()) {
      if (entry.epoch === targetEpoch && entry.runId === runId) {
        tasks.add(entry.promise);
      }
    }
    await Promise.all(tasks);
  };

  const killForEpoch = async (targetEpoch: number) => {
    const tasks = new Set<Promise<void>>();
    const byRun = byEpoch.get(targetEpoch);
    if (byRun !== undefined) {
      for (const [runId, set] of Array.from(byRun.entries())) {
        for (const pgid of Array.from(set)) {
          tasks.add(reapPgid(targetEpoch, runId, pgid));
        }
      }
    }
    for (const entry of inFlightByPgid.values()) {
      if (entry.epoch === targetEpoch) {
        tasks.add(entry.promise);
      }
    }
    await Promise.all(tasks);
  };

  const killAll = async () => {
    const tasks = new Set<Promise<void>>();
    for (const [trackedEpoch, byRun] of Array.from(byEpoch.entries())) {
      for (const [runId, set] of Array.from(byRun.entries())) {
        for (const pgid of Array.from(set)) {
          tasks.add(reapPgid(trackedEpoch, runId, pgid));
        }
      }
    }
    for (const entry of inFlightByPgid.values()) {
      tasks.add(entry.promise);
    }
    await Promise.all(tasks);
  };

  return { count, forEpoch, record, remove, killForRun, killForEpoch, killAll };
};
