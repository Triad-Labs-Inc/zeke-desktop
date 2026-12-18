import type { SlidePoint, SlideRect } from "./studioSlidesGeometry.ts";
import type {
  StudioSlideImageCrop,
  StudioSlideImageElement,
  StudioSlideShapeElement,
} from "./studioSlidesTypes.ts";

/**
 * Pure drawing rules for lines and pictures, shared by the editor's canvas,
 * the SVG and PDF export and the PowerPoint export, so each draws them alike.
 */

/** A line's stroke width when it has none of its own. */
export const studioSlideDefaultLineWeight = 2;

/** The stroke width a line is drawn with. */
export const studioSlideLineWeight = (line: StudioSlideShapeElement): number =>
  Math.max(1, line.strokeWidth ?? studioSlideDefaultLineWeight);

export interface StudioSlideLineDrawing {
  /** Where the stroke runs; shortened under an arrowhead so its round cap stays hidden. */
  readonly from: SlidePoint;
  readonly to: SlidePoint;
  /** Each arrowhead as a filled triangle, tip first. */
  readonly heads: ReadonlyArray<readonly [SlidePoint, SlidePoint, SlidePoint]>;
}

/**
 * A line runs from its box's top-left corner to its bottom-right one. Each
 * arrow end adds a triangle whose tip is that end, sized from the weight.
 */
export const studioSlideLineDrawing = (line: StudioSlideShapeElement): StudioSlideLineDrawing => {
  const start = { x: line.x, y: line.y };
  const end = { x: line.x + line.width, y: line.y + line.height };
  const length = Math.hypot(line.width, line.height);
  if (length === 0 || (line.arrowStart !== true && line.arrowEnd !== true)) {
    return { from: start, to: end, heads: [] };
  }
  const weight = studioSlideLineWeight(line);
  // Never longer than half the line, so two heads never cross.
  const headLength = Math.min(Math.max(10, weight * 4), length / 2);
  const ux = line.width / length;
  const uy = line.height / length;
  const head = (tip: SlidePoint, back: 1 | -1) => {
    const baseX = tip.x - back * ux * headLength;
    const baseY = tip.y - back * uy * headLength;
    const half = headLength * 0.5;
    return [
      tip,
      { x: baseX - uy * half, y: baseY + ux * half },
      { x: baseX + uy * half, y: baseY - ux * half },
    ] as const;
  };
  const inset = headLength * 0.7;
  const heads: Array<readonly [SlidePoint, SlidePoint, SlidePoint]> = [];
  let from = start;
  let to = end;
  if (line.arrowStart === true) {
    heads.push(head(start, -1));
    from = { x: start.x + ux * inset, y: start.y + uy * inset };
  }
  if (line.arrowEnd === true) {
    heads.push(head(end, 1));
    to = { x: end.x - ux * inset, y: end.y - uy * inset };
  }
  return { from, to, heads };
};

/** The share of the picture left showing across and down. */
const shownShare = (crop: StudioSlideImageCrop) => ({
  across: 1 - crop.left - crop.right,
  down: 1 - crop.top - crop.bottom,
});

/**
 * Where the whole picture is drawn so its cropped part fills the image's box;
 * clipped to the box, only that part shows. Null for an image with no crop.
 */
export const studioSlideCroppedPictureRect = (image: StudioSlideImageElement): SlideRect | null => {
  if (image.crop === undefined) {
    return null;
  }
  const { across, down } = shownShare(image.crop);
  const width = image.width / across;
  const height = image.height / down;
  return {
    x: image.x - image.crop.left * width,
    y: image.y - image.crop.top * height,
    width,
    height,
  };
};

/** Whether a crop cuts nothing away. */
export const isEmptyStudioSlideImageCrop = (crop: StudioSlideImageCrop | undefined): boolean =>
  crop === undefined ||
  (crop.left === 0 && crop.top === 0 && crop.right === 0 && crop.bottom === 0);
