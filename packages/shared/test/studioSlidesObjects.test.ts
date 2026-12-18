import { describe, expect, it } from "vitest";
import {
  defaultStudioSlideTheme,
  renderStudioSlidesPrintHtml,
  renderStudioSlideSvg,
  type StudioSlideImageElement,
  type StudioSlideShapeElement,
} from "../src/studioSlides.ts";
import { studioMaxSlideImageCrop } from "../src/studioSlidesTypes.ts";
import {
  shownStudioSlideImageCrop,
  studioSlideCroppedPictureRect,
  studioSlideLineDrawing,
} from "../src/studioSlidesObjects.ts";

const line: StudioSlideShapeElement = {
  id: "line",
  kind: "shape",
  shape: "line",
  x: 100,
  y: 200,
  width: 400,
  height: 0,
  strokeWidth: 4,
};

const photo: StudioSlideImageElement = {
  id: "photo",
  kind: "image",
  assetId: "photo",
  x: 100,
  y: 100,
  width: 300,
  height: 200,
};

const pngDataUrl = "data:image/png;base64,iVBORw0KGgo=";

describe("line drawing", () => {
  it("draws no arrowheads on a plain line", () => {
    const drawing = studioSlideLineDrawing(line);
    expect(drawing.heads).toEqual([]);
    expect(drawing.to).toEqual({ x: 500, y: 200 });
  });

  it("puts an arrowhead's tip on each arrow end and shortens the stroke under it", () => {
    const drawing = studioSlideLineDrawing({ ...line, arrowStart: true, arrowEnd: true });
    expect(drawing.heads).toHaveLength(2);
    expect(drawing.heads[0]![0]).toEqual({ x: 100, y: 200 });
    expect(drawing.heads[1]![0]).toEqual({ x: 500, y: 200 });
    // Weight 4 gives a 16-unit head; the stroke stops 0.7 of the way into it.
    expect(drawing.from.x).toBeCloseTo(111.2);
    expect(drawing.to.x).toBeCloseTo(488.8);
    expect(drawing.heads[1]![1]).toEqual({ x: 484, y: 208 });
  });

  it("exports arrowheads in the slide SVG", () => {
    const svg = renderStudioSlideSvg({
      slide: { id: "s1", elements: [{ ...line, arrowEnd: true }] },
      theme: defaultStudioSlideTheme,
      charts: [],
      resolvedAssets: {},
      slideIndex: 0,
    });
    expect(svg.match(/data-arrow-head/g)).toHaveLength(1);
    expect(svg).toContain('points="500,200 484,208 484,192"');
  });
});

describe("picture crop", () => {
  it("shows a covering picture's crop within the limit, however long the picture", () => {
    const crop = shownStudioSlideImageCrop(
      { ...photo, width: 100, height: 100, fit: "cover" },
      { width: 10_000, height: 10 },
    );
    expect(crop.left + crop.right).toBeLessThanOrEqual(studioMaxSlideImageCrop);
    expect(crop.left).toBeGreaterThan(0.47);
  });

  it("draws the whole picture so the part left by the crop fills the box", () => {
    expect(studioSlideCroppedPictureRect(photo)).toBeNull();
    const rect = studioSlideCroppedPictureRect({
      ...photo,
      crop: { left: 0.25, top: 0.5, right: 0.25, bottom: 0 },
    });
    expect(rect).toEqual({ x: -50, y: -100, width: 600, height: 400 });
  });

  it("exports the crop and the border in the slide SVG", () => {
    const svg = renderStudioSlideSvg({
      slide: {
        id: "s1",
        elements: [
          {
            ...photo,
            crop: { left: 0.25, top: 0.5, right: 0.25, bottom: 0 },
            stroke: "#C2603F",
            strokeWidth: 3,
          },
        ],
      },
      theme: defaultStudioSlideTheme,
      charts: [],
      resolvedAssets: { photo: { dataUrl: pngDataUrl, mimeType: "image/png" } },
      slideIndex: 0,
    });
    expect(svg).toContain(
      'x="-50" y="-100" width="600" height="400" preserveAspectRatio="none" clip-path="url(#s0-clip-0)"',
    );
    expect(svg).toContain('fill="none" stroke="#C2603F" stroke-width="3"');
  });
});

describe("PDF print page", () => {
  it("keeps the crop and the arrowheads the PDF is printed from", () => {
    const html = renderStudioSlidesPrintHtml({
      title: "Objects",
      deck: {
        schemaVersion: 2,
        width: 1280,
        height: 720,
        theme: defaultStudioSlideTheme,
        slides: [
          {
            id: "s1",
            elements: [
              { ...line, arrowStart: true },
              { ...photo, crop: { left: 0.25, top: 0.5, right: 0.25, bottom: 0 } },
            ],
          },
        ],
      },
      charts: [],
      resolvedAssets: { photo: { dataUrl: pngDataUrl, mimeType: "image/png" } },
    });
    expect(html.match(/data-arrow-head/g)).toHaveLength(1);
    expect(html).toContain('x="-50" y="-100" width="600" height="400" preserveAspectRatio="none"');
  });
});
