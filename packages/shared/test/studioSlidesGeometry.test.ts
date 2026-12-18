import { describe, expect, it } from "vitest";
import {
  boundsOfBoxes,
  boxesStillAt,
  sizeKeepingRatio,
  boxContainsPoint,
  boxCorners,
  moveBox,
  normalizeRotation,
  rectOverlapWithBox,
  rectTouchesBox,
  resizeBox,
  rotationTowards,
  scaleBoxInto,
  screenToSlidePoint,
  type SlideBox,
  type SlidePoint,
} from "../src/studioSlidesGeometry.ts";

const box: SlideBox = { x: 100, y: 100, width: 200, height: 100, rotation: 0 };
const free = { keepRatio: false, minWidth: 1, minHeight: 1 };
const ratio = { keepRatio: true, minWidth: 1, minHeight: 1 };

const tidy = (value: number) => Math.round(value * 1e6) / 1e6 + 0;

/** A box with floating-point noise rounded away, to compare exactly. */
const settled = (b: SlideBox): SlideBox => ({
  x: tidy(b.x),
  y: tidy(b.y),
  width: tidy(b.width),
  height: tidy(b.height),
  rotation: tidy(b.rotation),
});

/** A slide drawn at `zoom` with its top left at (40, 30) on screen. */
const stageAt = (zoom: number) => ({ left: 40, top: 30, width: 1280 * zoom });

/** The slide-unit drag between two screen points on a stage. */
const dragDelta = (zoom: number, from: SlidePoint, to: SlidePoint) => {
  const stage = stageAt(zoom);
  const a = screenToSlidePoint(from, stage);
  const b = screenToSlidePoint(to, stage);
  return { dx: b.x - a.x, dy: b.y - a.y };
};

describe("slide geometry at several zoom levels", () => {
  for (const zoom of [0.5, 0.625, 1, 2]) {
    it(`moves, resizes and rotates the same in slide units at ${zoom * 100}%`, () => {
      // 50 slide units to the right and 20 down, whatever the zoom.
      const { dx, dy } = dragDelta(
        zoom,
        { x: 300, y: 200 },
        { x: 300 + 50 * zoom, y: 200 + 20 * zoom },
      );
      expect(dx).toBeCloseTo(50, 9);
      expect(dy).toBeCloseTo(20, 9);
      expect(settled(moveBox(box, dx, dy))).toEqual({ ...box, x: 150, y: 120 });
      expect(settled(resizeBox(box, "se", dx, dy, free))).toEqual({
        ...box,
        width: 250,
        height: 120,
      });

      // The knob pointed at the right of the centre is a quarter turn.
      const stage = stageAt(zoom);
      const centreOnScreen = { x: stage.left + 200 * zoom, y: stage.top + 150 * zoom };
      const pointer = screenToSlidePoint(
        { x: centreOnScreen.x + 80 * zoom, y: centreOnScreen.y },
        stage,
      );
      expect(rotationTowards(box, pointer, false)).toBeCloseTo(90, 6);
    });
  }
});

describe("resizing", () => {
  it("keeps the opposite corner or edge in place for every handle", () => {
    expect(settled(resizeBox(box, "nw", -10, -20, free))).toEqual({
      x: 90,
      y: 80,
      width: 210,
      height: 120,
      rotation: 0,
    });
    expect(settled(resizeBox(box, "n", 30, -20, free))).toEqual({
      x: 100,
      y: 80,
      width: 200,
      height: 120,
      rotation: 0,
    });
    expect(settled(resizeBox(box, "e", 30, 99, free))).toEqual({
      x: 100,
      y: 100,
      width: 230,
      height: 100,
      rotation: 0,
    });
    expect(settled(resizeBox(box, "w", 30, 0, free))).toEqual({
      x: 130,
      y: 100,
      width: 170,
      height: 100,
      rotation: 0,
    });
  });

  it("keeps the ratio with Shift, from a corner or an edge", () => {
    // A corner follows the drag along the diagonal.
    expect(settled(resizeBox(box, "se", 100, 0, ratio))).toEqual({
      x: 100,
      y: 100,
      width: 280,
      height: 140,
      rotation: 0,
    });
    expect(settled(resizeBox(box, "se", 100, 50, ratio))).toEqual({
      x: 100,
      y: 100,
      width: 300,
      height: 150,
      rotation: 0,
    });
    // An edge grows the other side evenly about the middle.
    expect(settled(resizeBox(box, "e", 100, 0, ratio))).toEqual({
      x: 100,
      y: 75,
      width: 300,
      height: 150,
      rotation: 0,
    });
  });

  it("shrinks with Shift when a corner is pulled in along one side", () => {
    expect(settled(resizeBox(box, "se", -100, 0, ratio))).toEqual({
      x: 100,
      y: 100,
      width: 120,
      height: 60,
      rotation: 0,
    });
    expect(settled(resizeBox(box, "nw", 0, 50, ratio))).toEqual({
      x: 120,
      y: 110,
      width: 180,
      height: 90,
      rotation: 0,
    });
  });

  it("changes size smoothly with Shift as the pointer crosses the diagonal", () => {
    const sizes = [
      [-99, 51],
      [-100, 50],
      [-101, 49],
    ].map(([dx, dy]) => resizeBox(box, "se", dx!, dy!, ratio).width);
    // A one-unit pointer step changes the size by about as much, never a jump.
    expect(Math.abs(sizes[0]! - sizes[1]!)).toBeLessThan(2);
    expect(Math.abs(sizes[1]! - sizes[2]!)).toBeLessThan(2);
  });

  it("never goes below the minimum size, and a line may be 0 tall", () => {
    expect(settled(resizeBox(box, "se", -500, -500, free))).toEqual({
      x: 100,
      y: 100,
      width: 1,
      height: 1,
      rotation: 0,
    });
    const line: SlideBox = { x: 0, y: 50, width: 300, height: 0, rotation: 0 };
    expect(
      settled(resizeBox(line, "e", 50, 0, { keepRatio: false, minWidth: 0, minHeight: 0 })),
    ).toEqual({
      ...line,
      width: 350,
    });
  });

  it("keeps the opposite corner in place on a turned box", () => {
    const turned: SlideBox = { ...box, rotation: 90 };
    // On a quarter-turned box, its own "east" points down the screen.
    const before = boxCorners(turned);
    const resized = resizeBox(turned, "e", 0, 40, free);
    expect(resized.width).toBeCloseTo(240, 6);
    expect(resized.height).toBeCloseTo(100, 6);
    const after = boxCorners(resized);
    // The top left and bottom left (its own west edge) stay put.
    for (const index of [0, 3]) {
      expect(after[index]!.x).toBeCloseTo(before[index]!.x, 6);
      expect(after[index]!.y).toBeCloseTo(before[index]!.y, 6);
    }
  });
});

describe("rotation", () => {
  it("points the knob at the pointer, in 15° steps with Shift", () => {
    const centre = { x: 200, y: 150 };
    expect(rotationTowards(box, { x: centre.x, y: centre.y - 50 }, false)).toBeCloseTo(0, 6);
    expect(rotationTowards(box, { x: centre.x, y: centre.y + 50 }, false)).toBeCloseTo(180, 6);
    expect(rotationTowards(box, { x: centre.x - 50, y: centre.y }, false)).toBeCloseTo(-90, 6);
    expect(rotationTowards(box, { x: centre.x + 50, y: centre.y - 40 }, true)).toBe(45);
    expect(normalizeRotation(270)).toBe(-90);
    expect(normalizeRotation(-180)).toBe(180);
  });
});

describe("hit tests, bounds and group scaling", () => {
  it("hits a turned box by its turned shape", () => {
    const turned: SlideBox = { x: 100, y: 100, width: 200, height: 20, rotation: 90 };
    expect(boxContainsPoint(turned, { x: 200, y: 30 })).toBe(true);
    expect(boxContainsPoint(turned, { x: 120, y: 110 })).toBe(false);
    expect(boxContainsPoint(turned, { x: 211, y: 110 }, 2)).toBe(true);
  });

  it("finds the bounds of turned boxes and what a marquee touches", () => {
    const turned: SlideBox = { x: 100, y: 100, width: 200, height: 20, rotation: 90 };
    const bounds = boundsOfBoxes([turned, box]);
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeCloseTo(100, 6);
    expect(bounds!.y).toBeCloseTo(10, 6);
    expect(bounds!.width).toBeCloseTo(200, 6);
    expect(bounds!.height).toBeCloseTo(200, 6);
    expect(rectTouchesBox({ x: 0, y: 0, width: 50, height: 50 }, box)).toBe(false);
    expect(rectTouchesBox({ x: 0, y: 0, width: 101, height: 101 }, box)).toBe(true);
    expect(boundsOfBoxes([])).toBeNull();
  });

  it("stretches a quarter-turned box along its own sides in a group", () => {
    const from = { x: 0, y: 0, width: 400, height: 400 };
    const to = { x: 0, y: 0, width: 800, height: 400 };
    // Its width runs up the screen, so doubling the group's width doubles its height.
    const turned: SlideBox = { x: 150, y: 50, width: 100, height: 300, rotation: 90 };
    expect(settled(scaleBoxInto(turned, from, to))).toEqual({
      x: 350,
      y: -100,
      width: 100,
      height: 600,
      rotation: 90,
    });
  });

  it("scales boxes inside a group frame", () => {
    const from = { x: 100, y: 100, width: 400, height: 200 };
    const to = { x: 100, y: 100, width: 800, height: 400 };
    expect(settled(scaleBoxInto({ ...box, x: 300, y: 200 }, from, to))).toEqual({
      x: 500,
      y: 300,
      width: 400,
      height: 200,
      rotation: 0,
    });
  });

  it("tells whether objects are still where a gesture found them", () => {
    const start = new Map([["a", box]]);
    expect(boxesStillAt(start, new Map([["a", box]]))).toBe(true);
    expect(boxesStillAt(start, new Map([["a", { ...box, x: 101 }]]))).toBe(false);
    // A removed object counts as unchanged; setting geometry skips it.
    expect(boxesStillAt(start, new Map())).toBe(true);
  });

  it("keeps the ratio at the smallest and largest sizes too", () => {
    const shape = { x: 0, y: 0, width: 200, height: 100 };
    expect(sizeKeepingRatio(shape, "width", 400, 1)).toEqual({ width: 400, height: 200 });
    // Width 1 would make the height 0.5; the smallest side stops at 1.
    expect(sizeKeepingRatio(shape, "width", 1, 1)).toEqual({ width: 2, height: 1 });
    // The largest a deck keeps is 2560 × 1440; the height reaches it first.
    expect(sizeKeepingRatio(shape, "height", 5000, 1)).toEqual({ width: 2560, height: 1280 });
    // A flat line has no ratio: only the side typed changes.
    expect(sizeKeepingRatio({ ...shape, height: 0 }, "width", 300, 0)).toEqual({
      width: 300,
      height: 0,
    });
  });
});

describe("rectOverlapWithBox", () => {
  const rect = { x: 0, y: 0, width: 100, height: 100 };
  it("is the shared rectangle for an upright box", () => {
    expect(
      rectOverlapWithBox(rect, { x: 50, y: 50, width: 100, height: 100, rotation: 0 }),
    ).toBeCloseTo(2500);
    expect(rectOverlapWithBox(rect, { x: 200, y: 0, width: 10, height: 10, rotation: 0 })).toBe(0);
  });
  it("follows a turned box's corners, not its upright bounds", () => {
    // A square turned 45° about the rectangle's centre is a diamond inside it.
    const diamond = { x: 25, y: 25, width: 50, height: 50, rotation: 45 };
    expect(rectOverlapWithBox(rect, diamond)).toBeCloseTo(2500);
    // Its upright bounds would count about 70.7² ≈ 5000.
    const corner = { x: -25, y: -25, width: 50, height: 50, rotation: 45 };
    expect(rectOverlapWithBox(rect, corner)).toBeCloseTo(625);
  });
});
