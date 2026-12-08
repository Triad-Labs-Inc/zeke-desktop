import { describe, expect, it } from "vitest";
import { imageCopyPoint } from "../src/main/imageCopy.ts";

/** Where the main process copies the image the window points at (`imageCopy.ts`). */

describe("the point the window asks to copy the image under", () => {
  it("is the page's own pixels at its zoom", () => {
    expect(imageCopyPoint({ x: 100, y: 50.4 }, 1)).toEqual({ x: 100, y: 50 });
    expect(imageCopyPoint({ x: 100, y: 50 }, 1.25)).toEqual({ x: 125, y: 63 });
    // A zoom that makes no sense reads as 100%.
    expect(imageCopyPoint({ x: 10, y: 10 }, 0)).toEqual({ x: 10, y: 10 });
  });

  it("is none for anything but two finite numbers on the page", () => {
    for (const input of [
      undefined,
      null,
      "10,10",
      { x: 10 },
      { x: "10", y: 10 },
      { x: Number.NaN, y: 10 },
      { x: Number.POSITIVE_INFINITY, y: 10 },
      { x: -1, y: 10 },
    ]) {
      expect(imageCopyPoint(input, 1)).toBeNull();
    }
  });
});
