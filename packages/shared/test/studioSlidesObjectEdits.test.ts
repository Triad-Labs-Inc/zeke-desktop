import { describe, expect, it } from "vitest";
import { defaultStudioSlideTheme, type StudioSlideImageElement } from "../src/studioSlides.ts";
import { boxCorners, elementBox } from "../src/studioSlidesGeometry.ts";
import {
  cropStudioSlideImage,
  naturalStudioSlideImageBox,
  newStudioSlideImage,
  newStudioSlideLine,
  newStudioSlideShape,
  newStudioSlideTextBox,
  shownStudioSlideImageCrop,
} from "../src/studioSlidesObjects.ts";

const photo: StudioSlideImageElement = {
  id: "photo",
  kind: "image",
  assetId: "photo",
  x: 100,
  y: 100,
  width: 400,
  height: 200,
};

describe("new objects", () => {
  it("land in the middle of the slide", () => {
    expect(newStudioSlideTextBox("t")).toMatchObject({ x: 400, y: 320, width: 480, height: 80 });
    expect(newStudioSlideShape("s", "pill", defaultStudioSlideTheme)).toMatchObject({
      shape: "pill",
      x: 520,
      y: 320,
      fill: defaultStudioSlideTheme.surface,
    });
    expect(newStudioSlideLine("l", defaultStudioSlideTheme)).toMatchObject({
      shape: "line",
      y: 360,
      height: 0,
    });
  });

  it("place a picture at its own size, or half the slide's when larger", () => {
    expect(newStudioSlideImage("i", "a", { width: 200, height: 100 })).toMatchObject({
      x: 540,
      y: 310,
      width: 200,
      height: 100,
    });
    expect(newStudioSlideImage("i", "a", { width: 4000, height: 1000 })).toMatchObject({
      width: 640,
      height: 160,
    });
  });
});

describe("crop", () => {
  it("keeps the picture in place and at its scale", () => {
    // The 800 × 400 picture fills the box exactly.
    const size = { width: 800, height: 400 };
    const change = cropStudioSlideImage(photo, size, { left: 0.25, top: 0, right: 0, bottom: 0.5 });
    expect(change).toEqual({
      x: 200,
      y: 100,
      width: 300,
      height: 100,
      crop: { left: 0.25, top: 0, right: 0, bottom: 0.5 },
    });
    // Cropping back to nothing gives the whole picture and no crop.
    const cropped: StudioSlideImageElement = {
      ...photo,
      x: change.x,
      y: change.y,
      width: change.width,
      height: change.height,
      crop: { left: 0.25, top: 0, right: 0, bottom: 0.5 },
    };
    expect(cropStudioSlideImage(cropped, size, { left: 0, top: 0, right: 0, bottom: 0 })).toEqual({
      x: 100,
      y: 100,
      width: 400,
      height: 200,
      crop: undefined,
    });
  });

  it("starts a contained picture's crop from the picture, not its box", () => {
    // A square picture contained in a 400 × 200 box is drawn 200 × 200 in the middle.
    const size = { width: 100, height: 100 };
    expect(shownStudioSlideImageCrop(photo, size)).toEqual({
      left: 0,
      top: 0,
      right: 0,
      bottom: 0,
    });
    expect(cropStudioSlideImage(photo, size, { left: 0, top: 0, right: 0.5, bottom: 0 })).toEqual({
      x: 200,
      y: 100,
      width: 100,
      height: 200,
      crop: { left: 0, top: 0, right: 0.5, bottom: 0 },
    });
  });

  it("keeps a turned picture's uncropped edges where they were", () => {
    const turned: StudioSlideImageElement = { ...photo, rotation: 90 };
    const size = { width: 800, height: 400 };
    const change = cropStudioSlideImage(turned, size, { left: 0.25, top: 0, right: 0, bottom: 0 });
    const before = boxCorners({ ...elementBox(turned) });
    const after = boxCorners({ ...change, rotation: 90 });
    // The right edge, top right then bottom right, stays put on the slide.
    for (const corner of [1, 2]) {
      expect(after[corner]?.x).toBeCloseTo(before[corner]?.x ?? Number.NaN, 5);
      expect(after[corner]?.y).toBeCloseTo(before[corner]?.y ?? Number.NaN, 5);
    }
    expect(change).toMatchObject({ width: 300, height: 200 });
  });

  it("reads a covering picture's hidden edges as its crop", () => {
    const covering = { ...photo, fit: "cover" as const };
    expect(shownStudioSlideImageCrop(covering, { width: 100, height: 100 })).toEqual({
      left: 0,
      top: 0.25,
      right: 0,
      bottom: 0.25,
    });
  });
});

describe("reset size", () => {
  it("shows the cropped part at the picture's own size, about the same centre", () => {
    const box = naturalStudioSlideImageBox(
      { ...photo, crop: { left: 0.5, top: 0, right: 0, bottom: 0 } },
      { width: 600, height: 300 },
    );
    expect(box).toEqual({ x: 150, y: 50, width: 300, height: 300, rotation: 0 });
  });

  it("fits a picture larger than the slide inside it", () => {
    const box = naturalStudioSlideImageBox(photo, { width: 2560, height: 1440 });
    expect(box).toMatchObject({ width: 1280, height: 720 });
  });
});
