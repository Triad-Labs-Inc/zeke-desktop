import { describe, expect, it } from "vitest";
import {
  makeMissionControlWatch,
  type MissionControlSigns,
  missionControlSettleMs,
} from "../src/main/macOptions/missionControl.ts";

/**
 * The reports are what macOS 27 sent for real, in their order and with
 * their gaps in milliseconds: `T` the window Mission Control hides, `S` the
 * one it leaves alone, `W` the app's window, `F` whether that is full screen.
 */
type Report = readonly [at: number, sign: "T" | "S" | "W" | "F", shown: boolean];

const signOf = {
  T: "transientShown",
  S: "stationaryShown",
  W: "windowShown",
  F: "windowFullScreen",
} as const satisfies Record<Report[1], keyof MissionControlSigns>;

const onScreen: ReadonlyArray<Report> = [
  [0, "S", true],
  [0, "T", true],
  [0, "W", true],
];

/** What the watch says, and when, for the reports sent once the window shows. */
const replay = (reports: ReadonlyArray<Report>, before = onScreen) => {
  let now = 0;
  let timer: { readonly at: number; readonly run: () => void } | undefined;
  const said: Array<readonly [number, boolean]> = [];
  const watch = makeMissionControlWatch({
    after: (ms, run) => {
      const mine = { at: now + ms, run };
      timer = mine;
      return () => {
        if (timer === mine) timer = undefined;
      };
    },
    changed: (open) => said.push([now, open]),
  });
  const runUntil = (at: number) => {
    if (timer !== undefined && timer.at <= at) {
      const due = timer;
      timer = undefined;
      now = due.at;
      due.run();
    }
    now = at;
  };
  for (const [at, sign, shown] of [...before, ...reports]) {
    runUntil(at);
    watch.see({ [signOf[sign]]: shown });
  }
  runUntil(60_000);
  return said;
};

describe("Mission Control over the window", () => {
  it("opens once the signs have settled, and closes at once", () => {
    expect(
      replay([
        [1000, "T", false],
        [2286, "T", true],
      ]),
    ).toEqual([
      [1000 + missionControlSettleMs, true],
      [2286, false],
    ]);
  });

  it("opens over a window that others covered, which shows just before", () => {
    expect(
      replay([
        [100, "W", false],
        [1851, "W", true],
        [2099, "T", false],
        [3368, "T", true],
        [3548, "W", false],
      ]),
    ).toEqual([
      [2099 + missionControlSettleMs, true],
      [3368, false],
    ]);
  });

  const quiet: Record<string, ReadonlyArray<Report>> = {
    "⌘H, and showing the app again": [
      [1116, "W", false],
      [1116, "T", false],
      [1116, "S", false],
      [2132, "S", true],
      [2133, "T", true],
      [2133, "W", true],
    ],
    "both windows gone, a few milliseconds apart": [
      [1000, "T", false],
      [1012, "S", false],
    ],
    "App Exposé on another app": [
      [1780, "S", false],
      [1780, "T", false],
      [1780, "W", false],
      [3156, "S", true],
      [3156, "T", true],
      [3157, "W", true],
    ],
    "another Space and back": [
      [347, "S", false],
      [347, "T", false],
      [481, "W", false],
      [899, "S", true],
      [899, "T", true],
      [2114, "W", true],
      [2362, "S", false],
      [2362, "T", false],
      [2546, "S", true],
      [2546, "T", true],
    ],
    "entering full screen and leaving it": [
      [719, "S", false],
      [719, "T", false],
      [719, "W", false],
      [1210, "T", true],
      [1231, "F", true],
      [1244, "W", true],
      [9789, "T", false],
      [9790, "W", false],
      [10265, "T", true],
      [10266, "S", true],
      [10305, "F", false],
      [10336, "W", true],
    ],
    "Mission Control from full screen, where the transient window comes back late": [
      [719, "S", false],
      [1231, "F", true],
      [3236, "S", true],
      [3736, "W", false],
      [3753, "T", false],
      [4787, "W", true],
      [5147, "S", false],
      [5323, "T", true],
    ],
    "Mission Control too quick to see": [
      [1000, "T", false],
      [1000 + missionControlSettleMs - 1, "T", true],
    ],
    "the window coming back while Mission Control closes on its Space": [
      [100, "W", false],
      [1000, "T", false],
      [3000, "W", true],
      [3500, "T", true],
    ],
  };
  it.each(Object.entries(quiet))("says nothing for %s", (_what, reports) => {
    expect(replay(reports)).toEqual([]);
  });

  it("says nothing before macOS has shown the two windows", () => {
    expect(
      replay(
        [
          [10, "T", false],
          [20, "S", true],
        ],
        [[0, "W", true]],
      ),
    ).toEqual([]);
  });

  it("closes when the window goes, and waits for the next opening", () => {
    expect(
      replay([
        [1000, "T", false],
        [2000, "W", false],
        [2500, "W", true],
        [3000, "T", true],
        [4000, "T", false],
      ]),
    ).toEqual([
      [1000 + missionControlSettleMs, true],
      [2000, false],
      [4000 + missionControlSettleMs, true],
    ]);
  });
});
