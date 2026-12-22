import { type WhiteboardPenPoint, whiteboardMaxPenPoints } from "@zeke/shared/whiteboard";
import { describe, expect, it } from "vitest";
import { isWhiteboardOrderKey, whiteboardOrderKeysBetween } from "../src/whiteboardOrder.ts";
import {
  isPackedWhiteboardPoints,
  packWhiteboardPoints,
  simplifyWhiteboardStroke,
  unpackWhiteboardPoints,
} from "../src/whiteboardPen.ts";

/** Order keys (`whiteboardOrder.ts`) and packed strokes (`whiteboardPen.ts`). */

const isAscending = (keys: ReadonlyArray<string>) =>
  keys.every((key, index) => index === 0 || keys[index - 1]! < key);

/** Two keys in order, with nothing else placed. */
const pair = (): [string, string] => {
  const [low, high] = whiteboardOrderKeysBetween(null, null, 2);
  if (low === undefined || high === undefined) throw new Error("Two keys were asked for.");
  return [low, high];
};

const one = (after: string | null, before: string | null) =>
  whiteboardOrderKeysBetween(after, before, 1)[0]!;

describe("whiteboard order keys", () => {
  it("go before, after and between others", () => {
    const [a, b] = pair();
    const all = [
      ...whiteboardOrderKeysBetween(null, a, 3),
      a,
      ...whiteboardOrderKeysBetween(a, b, 50),
      b,
      ...whiteboardOrderKeysBetween(b, null, 3),
    ];
    expect(isAscending(all)).toBe(true);
    expect(all.every(isWhiteboardOrderKey)).toBe(true);
  });

  it("stay 8 characters however many go on top or at the bottom", () => {
    const up = whiteboardOrderKeysBetween(null, null, 5_000);
    const down = whiteboardOrderKeysBetween(null, up[0]!, 5_000);
    expect(isAscending([...down, ...up])).toBe(true);
    expect(Math.max(...[...down, ...up].map((key) => key.length))).toBe(8);
  });

  it("differ for two people placing at the same spot", () => {
    const [a, b] = pair();
    const made = new Set(Array.from({ length: 50 }, () => one(a, b)));
    expect(made.size).toBeGreaterThan(45);
  });

  it("keep finding room in one gap, from either side", () => {
    let [low, high] = pair();
    for (let step = 0; step < 150; step += 1) {
      const key = one(low, high);
      expect(low < key && key < high).toBe(true);
      if (step % 2 === 0) low = key;
      else high = key;
    }
  });

  it("answer a usable key whatever keys a document holds", () => {
    const hostile = ["0", "0000000000", "z", "z".repeat(1_000), "0".repeat(1_000), "a", "a0", "a1"];
    for (const after of [null, ...hostile]) {
      for (const before of [null, ...hostile]) {
        expect(isWhiteboardOrderKey(one(after, before))).toBe(true);
      }
    }
    for (const [low, high] of [
      ["a", "a1"],
      ["a0", "a1"],
      ["0", "a"],
      ["a1", "z".repeat(1_000)],
      ["zzzzz", "zzzzz01"],
    ] as const) {
      const key = one(low, high);
      expect(low < key && key < high).toBe(true);
    }
    expect(one("zzzzz", null) > "zzzzz").toBe(true);
    expect(one(null, "00001") < "00001").toBe(true);
  });
});

describe("a packed pen stroke", () => {
  const wave = Array.from({ length: 400 }, (_, index): WhiteboardPenPoint => [
    -300 + index * 1.7,
    Math.sin(index / 15) * 120,
    0.4,
  ]);

  it("keeps its points to a small part of a unit, in six bytes each", () => {
    const { box, points } = packWhiteboardPoints(wave);
    expect(points).toHaveLength(400 * 6);
    unpackWhiteboardPoints(points, box).forEach(([x, y, pressure], index) => {
      expect(Math.abs(x - wave[index]![0])).toBeLessThan(0.02);
      expect(Math.abs(y - wave[index]![1])).toBeLessThan(0.02);
      expect(Math.abs(pressure - 0.4)).toBeLessThan(0.001);
    });
  });

  it("holds a dot and a straight line", () => {
    const dot = packWhiteboardPoints([[5, 5, 1]]);
    expect(dot.box).toEqual([5, 5, 0, 0]);
    expect(unpackWhiteboardPoints(dot.points, dot.box)).toEqual([[5, 5, 1]]);
    const line = packWhiteboardPoints([
      [0, 5, 1],
      [10, 5, 1],
    ]);
    expect(unpackWhiteboardPoints(line.points, line.box)).toEqual([
      [0, 5, 1],
      [10, 5, 1],
    ]);
  });

  it("is only whole points, at least one, at most the limit", () => {
    expect(isPackedWhiteboardPoints(new Uint8Array(6))).toBe(true);
    expect(isPackedWhiteboardPoints(new Uint8Array(0))).toBe(false);
    expect(isPackedWhiteboardPoints(new Uint8Array(7))).toBe(false);
    expect(isPackedWhiteboardPoints(new Uint8Array((whiteboardMaxPenPoints + 1) * 6))).toBe(false);
    expect(isPackedWhiteboardPoints([0, 0, 0, 0, 0, 0])).toBe(false);
  });

  it("is simplified within the tolerance, and further only to fit the most points", () => {
    const simplified = simplifyWhiteboardStroke(wave, { tolerance: 0.5, maxPoints: 2_000 });
    expect(simplified.length).toBeLessThan(120);
    expect(simplified[0]).toEqual(wave[0]);
    expect(simplified.at(-1)).toEqual(wave.at(-1));
    const fitted = simplifyWhiteboardStroke(wave, { tolerance: 0, maxPoints: 20 });
    expect(fitted.length).toBeLessThanOrEqual(20);
    expect(fitted.length).toBeGreaterThan(2);
    expect(
      simplifyWhiteboardStroke(
        [
          [0, 0, 1],
          [Number.NaN, 1, 1],
          [2, 2, 1],
        ],
        {
          tolerance: 1,
          maxPoints: 10,
        },
      ),
    ).toHaveLength(2);
  });
});
