import { Context, Effect, Layer } from "effect";
import { statfs } from "node:fs/promises";
import { type RunFileResult, runFileDetailed } from "./studioCodebases.ts";
import {
  type LoadReading,
  memoryReading,
  type ProcessMemory,
  processMemoryRows,
} from "./studioMachineLoadRules.ts";

const readingTimeoutMillis = 5_000;
/** `top` answers in under a second, but was seen to take several on a Mac with no time to spare. */
const measuringTimeoutMillis = 15_000;

/**
 * What `du -sk` counted. It exits with an error when a file goes away while it
 * counts, as in any worktree at work, and still prints the total of the rest.
 */
export const folderBytesFrom = (result: RunFileResult): number | null => {
  const kilobytes = Number.parseInt(result.stdout, 10);
  return (!result.ok && result.timedOut) || Number.isNaN(kilobytes) ? null : kilobytes * 1024;
};

/**
 * What macOS says about this Mac. Every reading runs outside the main process's
 * own thread and answers `null` when it fails, so measuring never blocks or
 * breaks anything. Interrupting one stops its program.
 */
export class MachineReadings extends Context.Service<
  MachineReadings,
  {
    readonly memory: Effect.Effect<LoadReading | null>;
    /** Free bytes on the disk that holds `folder`. */
    readonly diskFree: (folder: string) => Effect.Effect<number | null>;
    readonly processes: Effect.Effect<ReadonlyArray<ProcessMemory> | null>;
    /** What a folder takes on disk. */
    readonly folderBytes: (folder: string) => Effect.Effect<number | null>;
  }
>()("@zeke/desktop/MachineReadings") {
  static readonly mac = Layer.succeed(
    MachineReadings,
    MachineReadings.of({
      // Node and Electron give only free memory, never the pressure level.
      memory: runFileDetailed(
        "/usr/sbin/sysctl",
        ["-n", "kern.memorystatus_vm_pressure_level", "kern.memorystatus_level"],
        undefined,
        readingTimeoutMillis,
      ).pipe(Effect.map((result) => (result.ok ? memoryReading(result.stdout) : null))),
      diskFree: (folder) =>
        Effect.tryPromise(() => statfs(folder)).pipe(
          Effect.map((stats) => stats.bavail * stats.bsize),
          Effect.timeout(readingTimeoutMillis),
          Effect.orElseSucceed(() => null),
        ),
      // Not `ps`: it leaves out what a Mac short of memory compressed or swapped, which `top`
      // counts, as Activity Monitor's Memory column does.
      processes: runFileDetailed(
        "/usr/bin/top",
        ["-l", "1", "-stats", "pid,ppid,pgrp,mem"],
        undefined,
        measuringTimeoutMillis,
      ).pipe(Effect.map((result) => (result.ok ? processMemoryRows(result.stdout) : null))),
      folderBytes: (folder) =>
        runFileDetailed("/usr/bin/du", ["-sk", folder], undefined, measuringTimeoutMillis).pipe(
          Effect.map(folderBytesFrom),
        ),
    }),
  );

  /** The app ships for macOS only: anywhere else nothing is read, so nothing is said. */
  static readonly layer =
    process.platform === "darwin"
      ? MachineReadings.mac
      : Layer.succeed(
          MachineReadings,
          MachineReadings.of({
            memory: Effect.succeed(null),
            diskFree: () => Effect.succeed(null),
            processes: Effect.succeed(null),
            folderBytes: () => Effect.succeed(null),
          }),
        );
}
