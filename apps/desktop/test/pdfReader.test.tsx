import { describe, expect, it } from "vitest";
import {
  canvasSizeOf,
  clampedPageSize,
  maxCanvasPixels,
  maxCanvasSide,
  maxPageSide,
} from "../src/renderer/lib/pdf.ts";
import {
  anchorAt,
  clampPdfZoom,
  fitWidthZoom,
  nearPages,
  pageAtIn,
  pageSizeIn,
  pageTopIn,
  maxColumnHeight,
  pdfColumn,
  placedTop,
  scrollSpaceOf,
  scrollTopFor,
  virtualTopOf,
  pdfColumnTop,
  pdfFitMargin,
  pdfPageGap,
  pdfZoomWords,
  pinchedPdfZoom,
  scrollTopOf,
  shownPageNumber,
  steppedPdfZoom,
} from "../src/renderer/lib/pdfReader.ts";

/** The PDF reader's pure rules (`pdfReader.ts`) and the canvas's bound (`pdf.ts`). */

describe("the PDF reader's zoom", () => {
  it("steps through its zooms from wherever it is, and stops at the ends", () => {
    expect(steppedPdfZoom(1, 1)).toBe(1.1);
    expect(steppedPdfZoom(1, -1)).toBe(0.9);
    // Fit width, between two steps, goes to the nearer step that way.
    expect(steppedPdfZoom(1.37, 1)).toBe(1.5);
    expect(steppedPdfZoom(1.37, -1)).toBe(1.25);
    expect(steppedPdfZoom(5, 1)).toBe(5);
    expect(steppedPdfZoom(0.25, -1)).toBe(0.25);
  });

  it("fits a page to the stage's width, its margins kept, within the zoom's bounds", () => {
    expect(fitWidthZoom(816 + 2 * pdfFitMargin, 816)).toBe(1);
    expect(fitWidthZoom(1680 + 2 * pdfFitMargin, 816)).toBeCloseTo(1680 / 816);
    expect(fitWidthZoom(60, 816)).toBe(0.25);
    expect(fitWidthZoom(100_000, 100)).toBe(5);
    // Not laid out yet (the stage measures 0): 100%.
    expect(fitWidthZoom(0, 816)).toBe(1);
  });

  it("zooms in on a pinch's spread and out on its squeeze, within bounds", () => {
    expect(pinchedPdfZoom(1, -10)).toBeGreaterThan(1);
    expect(pinchedPdfZoom(1, 10)).toBeLessThan(1);
    expect(pinchedPdfZoom(4.9, -1000)).toBe(5);
    expect(clampPdfZoom(Number.NaN)).toBe(1);
  });

  it("reads as a whole percentage", () => {
    expect(pdfZoomWords(1)).toBe("100%");
    expect(pdfZoomWords(1.376)).toBe("138%");
  });
});

describe("the PDF reader's column of pages", () => {
  const letter = { width: 816, height: 1056 };
  const column = pdfColumn(3, letter, new Map([[2, { width: 900, height: 600 }]]));

  it("lays the pages out from their sizes alone, page 1's for those not read", () => {
    expect([0, 1, 2, 3].map((index) => pageTopIn(column, index, 1))).toEqual([
      pdfColumnTop,
      pdfColumnTop + 1056 + pdfPageGap,
      pdfColumnTop + 2 * (1056 + pdfPageGap),
      pdfColumnTop + 2 * (1056 + pdfPageGap) + 600 + pdfPageGap,
    ]);
    expect(pageTopIn(column, 1, 0.5)).toBe(pdfColumnTop + 528 + pdfPageGap);
    expect(pageSizeIn(column, 1)).toEqual(letter);
    expect(pageSizeIn(column, 2)).toEqual({ width: 900, height: 600 });
    expect(column.widest).toBe(900);
    // A size read the same as page 1's is not kept.
    expect(pdfColumn(3, letter, new Map([[1, letter]])).odd).toEqual([]);
  });

  it("finds the page at a height", () => {
    expect(pageAtIn(column, 1, 0)).toBe(0);
    expect(pageAtIn(column, 1, pageTopIn(column, 1, 1))).toBe(1);
    expect(pageAtIn(column, 1, pageTopIn(column, 1, 1) - 1)).toBe(0);
    expect(pageAtIn(column, 1, 1e9)).toBe(2);
  });

  it("keeps the page at the top, and how far down it, through a zoom", () => {
    const anchor = anchorAt(column, 1, pageTopIn(column, 1, 1) + 264);
    expect(anchor).toEqual({ page: 1, fraction: 0.25 });
    expect(scrollTopOf(anchor, column, 2)).toBe(pageTopIn(column, 1, 2) + 528);
    // The very top stays the very top, the column's margin showing.
    expect(scrollTopOf(anchorAt(column, 1, 0), column, 2)).toBe(0);
  });

  it("keeps the page at the top when a size above it arrives", () => {
    const unread = pdfColumn(3, letter, new Map());
    const anchor = anchorAt(unread, 1, pageTopIn(unread, 2, 1) + 100);
    expect(anchor.page).toBe(2);
    const read = pdfColumn(3, letter, new Map([[1, { width: 816, height: 500 }]]));
    expect(scrollTopOf(anchor, read, 1)).toBe(pageTopIn(read, 2, 1) + 100);
  });

  it("names the page in the middle of the view", () => {
    expect(shownPageNumber(column, 1, 0, 800)).toBe(1);
    expect(shownPageNumber(column, 1, pageTopIn(column, 1, 1) - 300, 800)).toBe(2);
    expect(shownPageNumber(column, 1, pageTopIn(column, 3, 1), 800)).toBe(3);
  });

  it("walks no page it does not need: a hundred thousand pages, a handful near the view", () => {
    const huge = pdfColumn(100_000, letter, new Map([[50_000, { width: 816, height: 2000 }]]));
    const middle = pageTopIn(huge, 60_000, 1);
    expect(pageAtIn(huge, 1, middle)).toBe(60_000);
    const near = nearPages(huge, 1, middle, 900);
    expect(near.to - near.from).toBeLessThan(6);
    expect(near.from).toBeLessThanOrEqual(60_000);
    // Not laid out yet: a view of a few pages all the same.
    expect(nearPages(huge, 1, 0, 0)).toEqual({ from: 0, to: 1 });
  });
});

describe("the stage's scroll over a column taller than a browser lays out", () => {
  it("is the column itself while it fits", () => {
    const space = scrollSpaceOf(50_000, 900);
    expect(space).toEqual({ height: 50_000, factor: 1 });
    expect(virtualTopOf(1234, space)).toBe(1234);
    expect(placedTop(5000, 1234, space)).toBe(5000);
  });

  it("holds the box, maps the top to the top and the end to the end, and keeps pages' gaps", () => {
    const total = 28 + 100_000 * (1056 + 16);
    const space = scrollSpaceOf(total, 900);
    expect(space.height).toBe(maxColumnHeight);
    expect(virtualTopOf(0, space)).toBe(0);
    // Scrolled to the very end, the column's end is at the view's bottom.
    expect(virtualTopOf(maxColumnHeight - 900, space) + 900).toBeCloseTo(total);
    expect(scrollTopFor(virtualTopOf(4321, space), space)).toBeCloseTo(4321);
    // Two pages near the view keep their distance in the box.
    const scrollTop = 7_000_000;
    expect(placedTop(2072, scrollTop, space) - placedTop(1000, scrollTop, space)).toBeCloseTo(1072);
    // The page at the view's top is placed at the view's top.
    expect(placedTop(virtualTopOf(scrollTop, space), scrollTop, space)).toBeCloseTo(scrollTop);
  });
});

describe("the page switcher's place for a page", () => {
  const letter = { width: 816, height: 1056 };

  it("puts the page's top at the view's top, and the first page at the very top", () => {
    const column = pdfColumn(14, letter, new Map([[3, { width: 816, height: 500 }]]));
    expect(scrollTopOf({ page: 0, fraction: 0 }, column, 1.5)).toBe(0);
    for (const page of [1, 4, 13]) {
      const top = scrollTopOf({ page, fraction: 0 }, column, 1.5);
      expect(top).toBe(pageTopIn(column, page, 1.5));
      expect(anchorAt(column, 1.5, top)).toEqual({ page, fraction: 0 });
    }
  });

  it("lands on the page in a column held to the tallest box a browser lays out", () => {
    const huge = pdfColumn(100_000, letter, new Map());
    const space = scrollSpaceOf(pageTopIn(huge, huge.count, 1), 900);
    expect(space.factor).toBeGreaterThan(1);
    for (const page of [1, 54_321, 99_998]) {
      const scrollTop = scrollTopFor(scrollTopOf({ page, fraction: 0 }, huge, 1), space);
      expect(scrollTop).toBeLessThanOrEqual(maxColumnHeight);
      // The page is at the view's top, within the box's rounding.
      expect(anchorAt(huge, 1, virtualTopOf(scrollTop, space) + 0.5).page).toBe(page);
    }
  });
});

describe("a page's canvas", () => {
  it("is as sharp as the display while it fits the bound, and less sharp past it", () => {
    expect(canvasSizeOf(816, 1056, 2)).toEqual({ width: 1632, height: 2112, ratio: 2 });
    const large = canvasSizeOf(4080, 5280, 2);
    expect(large.ratio).toBeLessThan(2);
    expect(large.width * large.height).toBeLessThanOrEqual(maxCanvasPixels);
  });

  it("never passes the bound or the longest side, whatever size a page says", () => {
    for (const [width, height] of [
      [96_000, 1],
      [1, 96_000],
      [96_000, 96_000],
      [0.001, 0.001],
    ] as const) {
      const bitmap = canvasSizeOf(width, height, 3);
      expect(bitmap.width * bitmap.height).toBeLessThanOrEqual(maxCanvasPixels);
      expect(bitmap.width).toBeLessThanOrEqual(maxCanvasSide);
      expect(bitmap.height).toBeLessThanOrEqual(maxCanvasSide);
      expect(bitmap.width).toBeGreaterThanOrEqual(1);
    }
    expect(clampedPageSize(Number.NaN, 1e9)).toEqual({ width: 1, height: maxPageSide });
  });
});
