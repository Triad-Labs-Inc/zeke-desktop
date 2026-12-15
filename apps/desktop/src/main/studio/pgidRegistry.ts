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

  const count = (): number => {
    let total = 0;
    for (const byRun of byEpoch.values()) {
      for (const set of byRun.values()) {
        total += set.size;
      }
    }
    return total;
  };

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

  const killForRun = async (targetEpoch: number, runId: string) => {
    const byRun = byEpoch.get(targetEpoch);
    const set = byRun?.get(runId);
    if (byRun === undefined || set === undefined) {
      return;
    }
    byRun.delete(runId);
    if (byRun.size === 0) {
      byEpoch.delete(targetEpoch);
    }
    await Promise.all(Array.from(set, (pgid) => escalateKillProcessGroup(pgid, killGraceMillis)));
  };

  const killForEpoch = async (targetEpoch: number) => {
    const byRun = byEpoch.get(targetEpoch);
    if (byRun === undefined) {
      return;
    }
    byEpoch.delete(targetEpoch);
    const pgids: Array<number> = [];
    for (const set of byRun.values()) {
      for (const pgid of set) {
        pgids.push(pgid);
      }
    }
    await Promise.all(pgids.map((pgid) => escalateKillProcessGroup(pgid, killGraceMillis)));
  };

  const killAll = async () => {
    await Promise.all(Array.from(byEpoch.keys(), (trackedEpoch) => killForEpoch(trackedEpoch)));
  };

  return { count, record, remove, killForRun, killForEpoch, killAll };
};
