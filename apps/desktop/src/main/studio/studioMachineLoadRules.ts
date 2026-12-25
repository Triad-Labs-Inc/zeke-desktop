/**
 * When Studio says this Mac is seriously low on memory or disk. Pure, so the
 * thresholds are tested without a Mac that is actually in trouble.
 *
 * Seriously low must not mean busy:
 * - macOS fills memory with caches on purpose, so free memory says nothing.
 *   Its own pressure level does (`kern.memorystatus_vm_pressure_level`, what
 *   Activity Monitor's graph is coloured by): 1 normal, 2 warning, 4 critical.
 *   Only critical is low. Warning is a Mac at work, and only normal clears it.
 * - Disk is low at 5 GB, about where one more worktree with its dependencies
 *   may not fit, and clears at 8 GB. `statfs` leaves out what macOS can clear
 *   by itself (purgeable space), so Finder may say more is free; only native
 *   code can ask for that figure.
 *
 * A level has to last `readingsToChange` readings in a row, a minute at the
 * service's pace, before the line appears, clears or comes back, so a build's
 * short peak never makes it flicker.
 */

export const readingsToChange = 3;

const gigabyte = 1_000_000_000;
const diskLowBytes = 5 * gigabyte;
const diskFineBytes = 8 * gigabyte;

export interface LoadReading {
  /** `between` neither shows a warning nor clears one. */
  readonly level: "low" | "between" | "fine";
  /** How much is left, in any unit that stays the same between readings. */
  readonly left: number;
}

const pressureLevels: ReadonlyMap<string | undefined, LoadReading["level"]> = new Map([
  ["1", "fine"],
  ["2", "between"],
  ["4", "low"],
]);

/** From `sysctl -n kern.memorystatus_vm_pressure_level kern.memorystatus_level`. */
export const memoryReading = (output: string): LoadReading | null => {
  const match = /^(\d+)\s+(\d+)$/.exec(output.trim());
  const level = pressureLevels.get(match?.[1]);
  return level === undefined ? null : { level, left: Number(match?.[2]) };
};

export const diskReading = (freeBytes: number): LoadReading => ({
  level: freeBytes <= diskLowBytes ? "low" : freeBytes >= diskFineBytes ? "fine" : "between",
  left: freeBytes,
});

type Change = "appear" | "clear" | "return";

/** One resource over time. */
export interface LoadTrack {
  readonly low: boolean;
  /** What was left when the person dismissed it; `null` while they have not. */
  readonly dismissedAt: number | null;
  /** The latest reading's `left`. */
  readonly left: number;
  /** The change the latest readings in a row ask for, and how many of them. */
  readonly pending: { readonly change: Change; readonly readings: number } | null;
}

export const quietTrack: LoadTrack = { low: false, dismissedAt: null, left: 0, pending: null };

export const isShowing = (track: LoadTrack): boolean => track.low && track.dismissedAt === null;

const changeAskedFor = (track: LoadTrack, reading: LoadReading): Change | null => {
  if (!track.low) {
    return reading.level === "low" ? "appear" : null;
  }
  if (reading.level === "fine") {
    return "clear";
  }
  // Worse is less than half of what was left when it was dismissed, so a full disk stays dismissed.
  return track.dismissedAt !== null && reading.left < track.dismissedAt / 2 ? "return" : null;
};

/** The track after one more reading; one that failed (`null`) changes nothing. */
export const afterReading = (track: LoadTrack, reading: LoadReading | null): LoadTrack => {
  if (reading === null) {
    return track;
  }
  const change = changeAskedFor(track, reading);
  if (change === null) {
    return { ...track, left: reading.left, pending: null };
  }
  const readings = track.pending?.change === change ? track.pending.readings + 1 : 1;
  if (readings < readingsToChange) {
    return { ...track, left: reading.left, pending: { change, readings } };
  }
  return { low: change !== "clear", dismissedAt: null, left: reading.left, pending: null };
};

/**
 * The track once nothing is read for a while: readings from before that say nothing about how long
 * a level has lasted. One good reading right after it ends a dismissed warning, though: it took
 * minutes at least, and runs too short for `readingsToChange` would never end it.
 */
export const afterPause = (track: LoadTrack): LoadTrack => ({
  ...track,
  pending: track.low ? { change: "clear", readings: readingsToChange - 1 } : null,
});

/** Hides a warning on screen; it comes back only once worse, or after it cleared. */
export const afterDismissal = (track: LoadTrack): LoadTrack =>
  isShowing(track) ? { ...track, dismissedAt: track.left, pending: null } : track;

/** A process, its parent and group, and the memory only it is charged for. */
export interface ProcessMemory {
  readonly pid: number;
  readonly parentPid: number;
  readonly groupId: number;
  readonly bytes: number;
}

/** `top`'s rows of `pid ppid pgrp mem`, such as `501 1 501 123M+`; other lines are skipped. */
export const processMemoryRows = (output: string): ReadonlyArray<ProcessMemory> =>
  Array.from(
    output.matchAll(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)([BKMGT])[+-]?\s*$/gm),
    ([, pid, parentPid, groupId, size, unit = "B"]) => ({
      pid: Number(pid),
      parentPid: Number(parentPid),
      groupId: Number(groupId),
      bytes: Number(size) * 1024 ** "BKMGT".indexOf(unit),
    }),
  );

/**
 * The memory of these process groups and everything they started, each process
 * once. A child that made a group of its own is still found by its parent.
 * `null` when none of them is running any more.
 */
export const memoryOfGroups = (
  processes: ReadonlyArray<ProcessMemory>,
  groupIds: ReadonlyArray<number>,
): number | null => {
  const counted = new Set(processes.filter(({ groupId }) => groupIds.includes(groupId)));
  // A set also visits what is added to it on the way, so this reaches children of children.
  for (const { pid } of counted) {
    for (const child of processes) {
      if (child.parentPid === pid) {
        counted.add(child);
      }
    }
  }
  return counted.size === 0
    ? null
    : Array.from(counted).reduce((total, { bytes }) => total + bytes, 0);
};
