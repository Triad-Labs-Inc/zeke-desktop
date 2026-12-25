import { describe, expect, it } from "vitest";
import { folderBytesFrom } from "../src/main/studio/MachineReadings.ts";
import {
  afterDismissal,
  afterPause,
  afterReading,
  diskReading,
  isShowing,
  type LoadReading,
  type LoadTrack,
  memoryOfGroups,
  memoryReading,
  processMemoryRows,
  quietTrack,
  readingsToChange,
} from "../src/main/studio/studioMachineLoadRules.ts";

const gigabyte = 1_000_000_000;
const megabytes = (count: number) => count * 1024 ** 2;

const after = (track: LoadTrack, ...readings: ReadonlyArray<LoadReading | null>): LoadTrack =>
  readings.reduce(afterReading, track);
const lasting = (reading: LoadReading, count = readingsToChange) =>
  Array.from({ length: count }, () => reading);

const low: LoadReading = { level: "low", left: 100 };
const between: LoadReading = { level: "between", left: 150 };
const fine: LoadReading = { level: "fine", left: 200 };
const showing = after(quietTrack, ...lasting(low));

describe("what counts as seriously low", () => {
  it("goes by macOS's own pressure level, however little memory is free", () => {
    expect(memoryReading("1\n9\n")).toEqual({ level: "fine", left: 9 });
    expect(memoryReading("2\n35")?.level).toBe("between");
    expect(memoryReading("4\n12")).toEqual({ level: "low", left: 12 });
  });

  it("reads nothing into an answer it does not know", () => {
    expect(["", "4", "7\n50", "4\nx"].map(memoryReading)).toEqual([null, null, null, null]);
  });

  it("takes 5 GB of disk or less, and clears at 8 GB", () => {
    expect(diskReading(5 * gigabyte).level).toBe("low");
    expect(diskReading(6 * gigabyte).level).toBe("between");
    expect(diskReading(8 * gigabyte).level).toBe("fine");
  });
});

describe("no flicker", () => {
  it("shows only once a low level has lasted, counting again after a better reading", () => {
    expect(isShowing(after(quietTrack, low, low, between, low, low, fine, low, low))).toBe(false);
    expect(isShowing(showing)).toBe(true);
  });

  it("clears only once the level is fine and stays so", () => {
    expect(isShowing(after(showing, ...lasting(between, 20)))).toBe(true);
    expect(isShowing(after(showing, fine, fine, between, fine, fine))).toBe(true);
    expect(isShowing(after(showing, ...lasting(fine)))).toBe(false);
  });

  it("changes nothing on a failed reading", () => {
    expect(after(showing, null, null, null)).toBe(showing);
    expect(isShowing(after(quietTrack, low, null, low, null, low))).toBe(true);
  });
});

describe("dismissing", () => {
  const dismissed = afterDismissal(showing);
  const worse: LoadReading = { level: "low", left: 49 };

  it("lasts until less than half as much is left, and that lasts", () => {
    expect(isShowing(after(dismissed, ...lasting({ level: "low", left: 50 }, 20)))).toBe(false);
    expect(isShowing(after(dismissed, worse, worse, low, worse, worse))).toBe(false);
    expect(isShowing(after(dismissed, ...lasting(worse)))).toBe(true);
  });

  it("ends once the level cleared and is low again", () => {
    const cleared = after(dismissed, ...lasting(fine));
    expect(isShowing(cleared)).toBe(false);
    expect(isShowing(after(cleared, ...lasting(low)))).toBe(true);
  });

  it("ends with one good reading after a pause, and no other", () => {
    const paused = afterPause(dismissed);
    expect(isShowing(after(paused, fine, ...lasting(low)))).toBe(true);
    expect(isShowing(after(paused, null, fine, ...lasting(low)))).toBe(true);
    for (const reading of [low, between]) {
      expect(isShowing(after(paused, reading, fine, ...lasting(low)))).toBe(false);
    }
    expect(isShowing(after(afterPause(after(quietTrack, low, low)), low, low))).toBe(false);
  });

  it("works on a completely full disk", () => {
    const full = diskReading(0);
    const onFullDisk = afterDismissal(after(quietTrack, ...lasting(full)));
    expect(isShowing(after(onFullDisk, ...lasting(full, 20)))).toBe(false);
  });
});

describe("what macOS's programs print", () => {
  const rows = processMemoryRows(
    [
      "PhysMem: 11G used (2020M wired, 651M compressor), 4620M unused.",
      "PID    PPID  PGRP  MEM",
      "500    400   500   200M",
      "501    500   500   100M+",
      "502    501   502   1.5G",
      "600    400   600   5664K-",
      "400    1     400   80M  ",
    ].join("\n"),
  );

  it("reads top's rows, and skips the rest", () => {
    expect(rows).toHaveLength(5);
    expect(rows[3]).toEqual({ pid: 600, parentPid: 400, groupId: 600, bytes: 5664 * 1024 });
  });

  it("adds up an agent and what it started, each once, and nobody else's", () => {
    expect(memoryOfGroups(rows, [500])).toBe(megabytes(200 + 100 + 1536));
    expect(memoryOfGroups(rows, [500, 502])).toBe(megabytes(200 + 100 + 1536));
    expect(memoryOfGroups(rows, [999])).toBeNull();
    expect(memoryOfGroups(rows, [])).toBeNull();
  });

  it("takes du's total although a file went away meanwhile, but not one cut short", () => {
    const failed = { ok: false, stderr: "du: a.tmp: No such file or directory" } as const;
    expect(folderBytesFrom({ ok: true, stdout: "3321360\t/w" })).toBe(3_321_360 * 1024);
    expect(folderBytesFrom({ ...failed, stdout: "812\t/w", timedOut: false })).toBe(812 * 1024);
    expect(folderBytesFrom({ ...failed, stdout: "812\t/w", timedOut: true })).toBeNull();
    expect(folderBytesFrom({ ...failed, stdout: "", timedOut: false })).toBeNull();
  });
});
