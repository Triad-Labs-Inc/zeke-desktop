import { describe, expect, it } from "vitest";
import {
  maxZoom,
  minZoom,
  pannedBy,
  toBoard,
  toScreen,
  viewDuring,
  viewRevealing,
  viewShowing,
  wheelZoomFactor,
  zoomedTo,
} from "../src/view.ts";

const size = { width: 1000, height: 800 };

describe("the view", () => {
  it("turns a place on the screen into one on the board and back", () => {
    const view = { x: -40, y: 25, zoom: 0.4 };
    const [x, y] = toScreen(view, toBoard(view, [321, 123]));
    expect(x).toBeCloseTo(321);
    expect(y).toBeCloseTo(123);
  });

  it("keeps the board under the pointer when it zooms", () => {
    const view = { x: 10, y: 20, zoom: 1 };
    const under = toBoard(view, [300, 200]);
    const [x, y] = toBoard(zoomedTo(view, [300, 200], 2.5), [300, 200]);
    expect(x).toBeCloseTo(under[0]);
    expect(y).toBeCloseTo(under[1]);
  });

  it("stays between the smallest and the largest zoom, and on the board", () => {
    const view = { x: 0, y: 0, zoom: 1 };
    expect(zoomedTo(view, [0, 0], 1_000).zoom).toBe(maxZoom);
    expect(zoomedTo(view, [0, 0], 0).zoom).toBe(minZoom);
    expect(pannedBy(view, 1e12, -1e12)).toMatchObject({ x: 1_000_000, y: -1_000_000 });
  });

  it("stays as it was when told to go nowhere that is a number", () => {
    const view = { x: 10, y: 20, zoom: 2 };
    expect(pannedBy(view, Number.NaN, 4)).toEqual({ x: 10, y: 22, zoom: 2 });
    expect(pannedBy(view, 4, Number.NaN)).toEqual({ x: 12, y: 20, zoom: 2 });
    expect(zoomedTo(view, [0, 0], Number.NaN)).toEqual(view);
    expect(zoomedTo(view, [Number.NaN, 0], 1)).toEqual(view);
    expect(wheelZoomFactor(Number.NaN)).toBe(1);
  });

  it("shows everything, clear of the tools, and never larger than life", () => {
    const wide = viewShowing({ left: 0, top: 0, right: 5_000, bottom: 1_000 }, size);
    const [left] = toScreen(wide, [0, 0]);
    const [right, bottom] = toScreen(wide, [5_000, 1_000]);
    expect(left).toBeGreaterThanOrEqual(49);
    expect(right).toBeLessThanOrEqual(951);
    expect(bottom).toBeLessThan(700);
    expect(viewShowing({ left: 0, top: 0, right: 10, bottom: 10 }, size).zoom).toBe(1.1);
    expect(viewShowing(null, size)).toEqual({ x: -500, y: -400, zoom: 1 });
  });

  it("glides from one view to another and ends exactly there", () => {
    const animation = {
      from: { x: 0, y: 0, zoom: 1 },
      to: { x: 100, y: 50, zoom: 0.5 },
      startedAt: 1_000,
    };
    expect(viewDuring(animation, 1_000)).toEqual({ view: animation.from, done: false });
    const middle = viewDuring(animation, 1_100).view;
    expect(middle.zoom).toBeLessThan(1);
    expect(middle.zoom).toBeGreaterThan(0.5);
    expect(viewDuring(animation, 5_000)).toEqual({ view: animation.to, done: true });
  });

  it("moves only as far as it must to bring something into view", () => {
    const view = { x: 0, y: 0, zoom: 1 };
    const shown = { left: 100, top: 100, right: 200, bottom: 200 };
    expect(viewRevealing(view, shown, size, 60)).toEqual(view);
    const beyond = { left: 1_000, top: 100, right: 1_100, bottom: 200 };
    expect(viewRevealing(view, beyond, size, 60)).toEqual({ x: 160, y: 0, zoom: 1 });
  });
});
