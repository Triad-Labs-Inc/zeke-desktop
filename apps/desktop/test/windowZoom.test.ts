import { describe, expect, it } from "vitest";
import { type ZoomStep, zoomLevelAfter, zoomStepOf, zoomViewOf } from "../src/windowZoom.ts";

/** The percentages shown on the way from `level`, one step at a time, until the end. */
const percentagesFrom = (level: number, step: ZoomStep): ReadonlyArray<number> => {
  const next = zoomLevelAfter(level, step);
  return next === level ? [] : [zoomViewOf(next).percent, ...percentagesFrom(next, step)];
};

describe("the window's zoom", () => {
  it("goes by the menu's steps, as far as the layout holds", () => {
    expect(zoomViewOf(0)).toEqual({ percent: 100, canZoomIn: true, canZoomOut: true });
    expect(percentagesFrom(0, "in")).toEqual([110, 120, 131, 144, 158, 173]);
    expect(percentagesFrom(0, "out")).toEqual([91, 83]);
    expect(zoomViewOf(3).canZoomIn).toBe(false);
    expect(zoomViewOf(-1).canZoomOut).toBe(false);
  });

  it("only comes back from where the menu went further", () => {
    expect(zoomLevelAfter(6, "in")).toBe(6);
    expect(zoomLevelAfter(6, "out")).toBe(5.5);
    expect(zoomLevelAfter(-3, "out")).toBe(-3);
    expect(zoomLevelAfter(-3, "in")).toBe(-2.5);
    expect(zoomLevelAfter(6, "reset")).toBe(0);
  });

  it("stops at its ends from a level between two steps", () => {
    expect(zoomLevelAfter(2.7, "in")).toBe(3);
    expect(zoomLevelAfter(-0.7, "out")).toBe(-1);
  });

  it("takes no step but its own from the window", () => {
    expect(zoomStepOf("in")).toBe("in");
    for (const input of [undefined, 3, "IN", { step: "in" }]) {
      expect(zoomStepOf(input)).toBeNull();
    }
  });
});
