import type { PdfPageSize } from "./pdf.ts";

/**
 * The pure rules of the PDF reader (`pdf-reader.tsx`): its zoom and the
 * column of pages it lays out.
 *
 * A PDF can have a hundred thousand pages, so nothing here walks them
 * all. The column ({@link PdfColumn}) takes every page to have page 1's
 * size until its own is read (as it comes near the view), and holds only
 * the sizes that differ, sorted, with their running sum: where a page
 * starts ({@link pageTopIn}) and which page is at a height
 * ({@link pageAtIn}) are a binary search or two. Where each page sits is
 * known before any is drawn, and the reading position (the page at the
 * top of the view, and how far down it) is kept through a zoom or a
 * page's size arriving ({@link anchorAt}, {@link scrollTopOf}).
 */

/** The space above the first page. */
export const pdfColumnTop = 28;

/** The space between two pages, and below the last. */
export const pdfPageGap = 16;

/** The space kept at each side of a page fitted to the width. */
export const pdfFitMargin = 24;

/** The smallest and largest zoom: 25% and 500%. */
export const minPdfZoom = 0.25;
export const maxPdfZoom = 5;

/** The zooms − and + step through (1 is 100%). */
export const pdfZoomSteps = [0.25, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];

/** `scale` held between {@link minPdfZoom} and {@link maxPdfZoom}. */
export const clampPdfZoom = (scale: number): number =>
  Number.isFinite(scale) ? Math.min(maxPdfZoom, Math.max(minPdfZoom, scale)) : 1;

/**
 * The zoom one step from `scale` (`+1` larger, `-1` smaller): the next of
 * {@link pdfZoomSteps} past it, so a zoom between two steps (fit width, a
 * pinch) goes to the nearer step that way; the end stays.
 */
export const steppedPdfZoom = (scale: number, direction: 1 | -1): number => {
  const nudge = 0.001;
  if (direction === 1) {
    return pdfZoomSteps.find((step) => step > scale + nudge) ?? maxPdfZoom;
  }
  return pdfZoomSteps.findLast((step) => step < scale - nudge) ?? minPdfZoom;
};

/** The zoom at which a page `pageWidth` wide (at 100%) fills a stage `stageWidth` wide, its margins kept. */
export const fitWidthZoom = (stageWidth: number, pageWidth: number): number =>
  stageWidth <= 0 || pageWidth <= 0 ? 1 : clampPdfZoom((stageWidth - 2 * pdfFitMargin) / pageWidth);

/**
 * The zoom after a pinch (a wheel event with the Control key, which is
 * how a trackpad's pinch reaches a page): `deltaY` below 0 zooms in.
 */
export const pinchedPdfZoom = (scale: number, deltaY: number): number =>
  clampPdfZoom(scale * Math.exp(-deltaY * 0.01));

/** The zoom as the top bar shows it: "125%". */
export const pdfZoomWords = (scale: number): string => `${Math.round(scale * 100)}%`;

/** A page whose size differs from page 1's, by index from 0. */
interface OddPage {
  readonly index: number;
  readonly size: PdfPageSize;
}

/** The column's layout at 100%: page 1's size for every page, but those read different. */
export interface PdfColumn {
  readonly count: number;
  readonly first: PdfPageSize;
  /** The pages read whose size differs from page 1's, by index. */
  readonly odd: ReadonlyArray<OddPage>;
  /** `before[j]`: the sum of the height differences of `odd[0..j-1]`. */
  readonly before: ReadonlyArray<number>;
  /** The widest page read (page 1 included). */
  readonly widest: number;
}

/**
 * The column of `count` pages, page 1 `first`, the others read so far in
 * `read` (by index from 0); only those that differ from page 1 are kept.
 */
export function pdfColumn(
  count: number,
  first: PdfPageSize,
  read: ReadonlyMap<number, PdfPageSize>,
): PdfColumn {
  const odd: Array<OddPage> = [];
  for (const [index, size] of read) {
    if (
      index > 0 &&
      index < count &&
      (size.width !== first.width || size.height !== first.height)
    ) {
      odd.push({ index, size });
    }
  }
  odd.sort((a, b) => a.index - b.index);
  const before = [0];
  let widest = first.width;
  for (const page of odd) {
    before.push(before.at(-1)! + page.size.height - first.height);
    widest = Math.max(widest, page.size.width);
  }
  return { count: Math.max(0, count), first, odd, before, widest };
}

/** How many of `column.odd` are before page `index`. */
const oddBefore = (column: PdfColumn, index: number): number => {
  let low = 0;
  let high = column.odd.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (column.odd[middle]!.index < index) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
};

/** Page `index`'s (from 0) size at 100%, as the column knows it. */
export const pageSizeIn = (column: PdfColumn, index: number): PdfPageSize => {
  const at = oddBefore(column, index);
  const page = column.odd[at];
  return page !== undefined && page.index === index ? page.size : column.first;
};

/**
 * Where page `index`'s (from 0) box starts in the column at `scale`:
 * {@link pdfColumnTop} above the first, {@link pdfPageGap} between two.
 * `index` = `count` is where the column's content ends (after the last
 * page and its gap).
 */
export const pageTopIn = (column: PdfColumn, index: number, scale: number): number =>
  pdfColumnTop +
  index * (column.first.height * scale + pdfPageGap) +
  column.before[oddBefore(column, index)]! * scale;

/**
 * The page (from 0) under the height `y` in the column at `scale`: the
 * last whose box starts at or above it (the first while `y` is above it).
 */
export const pageAtIn = (column: PdfColumn, scale: number, y: number): number => {
  let low = 0;
  let high = Math.max(0, column.count - 1);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (pageTopIn(column, middle, scale) <= y) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return low;
};

/** The reading position: a page (from 0) and how far down it the view's top is, from 0 to 1. */
export interface PdfAnchor {
  readonly page: number;
  readonly fraction: number;
}

/** The page under the top of a view scrolled to `scrollTop`, and how far down it. */
export const anchorAt = (column: PdfColumn, scale: number, scrollTop: number): PdfAnchor => {
  if (column.count === 0) {
    return { page: 0, fraction: 0 };
  }
  const page = pageAtIn(column, scale, scrollTop);
  const height = pageSizeIn(column, page).height * scale;
  const into = scrollTop - pageTopIn(column, page, scale);
  return { page, fraction: height > 0 ? Math.min(1, Math.max(0, into / height)) : 0 };
};

/** Where to scroll so `anchor` is at the view's top again, in `column` at `scale`. */
export const scrollTopOf = (anchor: PdfAnchor, column: PdfColumn, scale: number): number => {
  if (anchor.page >= column.count || (anchor.page === 0 && anchor.fraction === 0)) {
    // At the very top, the column's own top margin shows too.
    return 0;
  }
  return (
    pageTopIn(column, anchor.page, scale) +
    anchor.fraction * pageSizeIn(column, anchor.page).height * scale
  );
};

/** The page number (from 1) the top bar names: the page under the middle of the view. */
export const shownPageNumber = (
  column: PdfColumn,
  scale: number,
  scrollTop: number,
  viewHeight: number,
): number => pageAtIn(column, scale, scrollTop + viewHeight / 2) + 1;

/**
 * The pages (from 0, `from` to `to` included) near a view scrolled to
 * `scrollTop` and `viewHeight` high: those within one view's height above
 * or below it, which the reader mounts and draws. A view not laid out (0
 * high) counts as {@link unlaidViewHeight}.
 */
export const nearPages = (
  column: PdfColumn,
  scale: number,
  scrollTop: number,
  viewHeight: number,
): { readonly from: number; readonly to: number } => {
  if (column.count === 0) {
    return { from: 0, to: -1 };
  }
  const height = viewHeight > 0 ? viewHeight : unlaidViewHeight;
  return {
    from: pageAtIn(column, scale, scrollTop - height),
    to: pageAtIn(column, scale, scrollTop + 2 * height),
  };
};

/** The height a view not laid out yet is taken to have, for {@link nearPages}. */
export const unlaidViewHeight = 800;

/**
 * The tallest the column's box may be, in CSS pixels: a browser lays out
 * nothing taller (Chromium stops near 33 million, Firefox near 17), and a
 * PDF of a hundred thousand pages is a hundred million at 100%.
 */
export const maxColumnHeight = 15_000_000;

/**
 * How the column's own heights (the "virtual" ones {@link pageTopIn}
 * gives) map to the stage's scroll position. While the column fits
 * {@link maxColumnHeight} they are the same (`factor` 1). Past it the box
 * is that tall and a scroll moves `factor` times as far through the
 * column, mapped so the top is the top and the end the end; the pages
 * near the view are placed relative to it ({@link placedTop}), so they
 * keep their own sizes and gaps. A wheel's step then moves that much
 * further too: an accepted limit, only for absurdly long PDFs.
 */
export interface ScrollSpace {
  /** The box's height. */
  readonly height: number;
  readonly factor: number;
}

/** The {@link ScrollSpace} of a column `total` high in a view `viewHeight` high. */
export const scrollSpaceOf = (total: number, viewHeight: number): ScrollSpace => {
  if (total <= maxColumnHeight) {
    return { height: total, factor: 1 };
  }
  const view = Math.max(0, Math.min(viewHeight, maxColumnHeight / 2));
  return { height: maxColumnHeight, factor: (total - view) / (maxColumnHeight - view) };
};

/** The column's height at the view's top for the stage scrolled to `scrollTop`. */
export const virtualTopOf = (scrollTop: number, space: ScrollSpace): number =>
  scrollTop * space.factor;

/** Where to scroll the stage so the column's height `virtualTop` is at the view's top. */
export const scrollTopFor = (virtualTop: number, space: ScrollSpace): number =>
  virtualTop / space.factor;

/** Where a page whose box starts at `virtualTop` in the column is placed in the box, the stage scrolled to `scrollTop`. */
export const placedTop = (virtualTop: number, scrollTop: number, space: ScrollSpace): number =>
  virtualTop - (virtualTopOf(scrollTop, space) - scrollTop);
