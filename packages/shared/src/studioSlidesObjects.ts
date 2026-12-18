import {
  boxCentre,
  rotateBoxAbout,
  roundTenth,
  type SlideBox,
  type SlidePoint,
  type SlideRect,
} from "./studioSlidesGeometry.ts";
import {
  type StudioSlideImageCrop,
  type StudioSlideImageElement,
  type StudioSlideShapeElement,
  type StudioSlideShapeKind,
  studioMaxSlideImageCrop,
  studioSlideHeight,
  type StudioSlideTextElement,
  type StudioSlideTheme,
  studioSlideWidth,
} from "./studioSlidesTypes.ts";

/**
 * Pure rules for text boxes, shapes, lines and pictures: how lines and
 * pictures are drawn, shared by the editor's canvas, the SVG and PDF export
 * and the PowerPoint export, and how new objects, crops and sizes are made.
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

// ---- New objects -------------------------------------------------------------

/** A box of `width` × `height` in the middle of the slide. */
const centredBox = (width: number, height: number) => ({
  x: Math.round((studioSlideWidth - width) / 2),
  y: Math.round((studioSlideHeight - height) / 2),
  width,
  height,
});

/** An empty text box in the middle of the slide. */
export const newStudioSlideTextBox = (id: string): StudioSlideTextElement => ({
  id,
  kind: "text",
  ...centredBox(480, 80),
  paragraphs: [],
  fontSize: 24,
});

/** A shape of `shape`'s kind in the middle of the slide, in the theme's colours. */
export const newStudioSlideShape = (
  id: string,
  shape: Exclude<StudioSlideShapeKind, "line">,
  theme: StudioSlideTheme,
): StudioSlideShapeElement => ({
  id,
  kind: "shape",
  shape,
  ...centredBox(240, shape === "pill" ? 80 : 160),
  fill: theme.surface,
  stroke: theme.border,
  strokeWidth: 2,
});

/** A level line across the middle of the slide, in the theme's text colour. */
export const newStudioSlideLine = (
  id: string,
  theme: StudioSlideTheme,
): StudioSlideShapeElement => ({
  id,
  kind: "shape",
  shape: "line",
  ...centredBox(320, 0),
  stroke: theme.foreground,
  strokeWidth: studioSlideDefaultLineWeight,
});

/** A picture's size in its own pixels. */
export interface StudioSlidePictureSize {
  readonly width: number;
  readonly height: number;
}

/** `size` scaled down, never up, to fit within `max`, rounded to whole units. */
const fitWithin = (
  size: StudioSlidePictureSize,
  max: StudioSlidePictureSize,
): StudioSlidePictureSize => {
  const scale = Math.min(1, max.width / size.width, max.height / size.height);
  return {
    width: Math.max(1, Math.round(size.width * scale)),
    height: Math.max(1, Math.round(size.height * scale)),
  };
};

/** A new picture in the middle of the slide, at its own size or half the slide's, if smaller. */
export const newStudioSlideImage = (
  id: string,
  assetId: string,
  size: StudioSlidePictureSize,
): StudioSlideImageElement => {
  const fitted = fitWithin(size, { width: studioSlideWidth / 2, height: studioSlideHeight / 2 });
  return { id, kind: "image", assetId, ...centredBox(fitted.width, fitted.height) };
};

// ---- Crop and size -------------------------------------------------------------

/**
 * Where the whole picture is drawn now, crop or fit taken into account: a
 * contained picture sits inside its box, a covering one spills past it.
 */
const wholePictureRect = (
  image: StudioSlideImageElement,
  size: StudioSlidePictureSize,
): SlideRect => {
  const cropped = studioSlideCroppedPictureRect(image);
  if (cropped !== null) {
    return cropped;
  }
  const scale =
    image.fit === "cover"
      ? Math.max(image.width / size.width, image.height / size.height)
      : Math.min(image.width / size.width, image.height / size.height);
  const width = size.width * scale;
  const height = size.height * scale;
  return {
    x: image.x + (image.width - width) / 2,
    y: image.y + (image.height - height) / 2,
    width,
    height,
  };
};

/** A crop share rounded to four places, as the deck keeps them. */
export const roundShare = (share: number) => Math.round(share * 10_000) / 10_000;

// The largest share each of a pair may take when both are equal, within the limit.
const halfMaxCrop = Math.floor((studioMaxSlideImageCrop / 2) * 10_000) / 10_000;

/** The crop the image shows now; a covering picture shows its middle, a contained one all of it. */
export const shownStudioSlideImageCrop = (
  image: StudioSlideImageElement,
  size: StudioSlidePictureSize,
): StudioSlideImageCrop => {
  if (image.crop !== undefined) {
    return image.crop;
  }
  const whole = wholePictureRect(image, size);
  const left = Math.min(halfMaxCrop, Math.max(0, roundShare((image.x - whole.x) / whole.width)));
  const top = Math.min(halfMaxCrop, Math.max(0, roundShare((image.y - whole.y) / whole.height)));
  return { left, top, right: left, bottom: top };
};

/** Changes to an image's box and crop; `crop: undefined` removes the crop. */
export interface StudioSlideImageCropChange {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly crop: StudioSlideImageCrop | undefined;
}

/**
 * The image cropped to `crop` with the picture kept where it is and at the
 * same scale: the box grows or shrinks around the part left showing.
 */
export const cropStudioSlideImage = (
  image: StudioSlideImageElement,
  size: StudioSlidePictureSize,
  crop: StudioSlideImageCrop,
): StudioSlideImageCropChange => {
  const whole = wholePictureRect(image, size);
  const { across, down } = shownShare(crop);
  const unturned: SlideBox = {
    x: whole.x + crop.left * whole.width,
    y: whole.y + crop.top * whole.height,
    width: Math.max(1, whole.width * across),
    height: Math.max(1, whole.height * down),
    rotation: 0,
  };
  // A turned box turns about its own centre, which the crop moves; turning
  // the new box about the old centre keeps the part still showing in place.
  const placed = rotateBoxAbout(unturned, boxCentre(image), image.rotation ?? 0);
  return {
    x: roundTenth(placed.x),
    y: roundTenth(placed.y),
    width: roundTenth(placed.width),
    height: roundTenth(placed.height),
    crop: isEmptyStudioSlideImageCrop(crop) ? undefined : crop,
  };
};

/**
 * The box that shows the image's part of the picture at the picture's own
 * size, one pixel to a slide unit, or smaller to fit the slide. It keeps the
 * box's centre and rotation.
 */
export const naturalStudioSlideImageBox = (
  image: StudioSlideImageElement,
  size: StudioSlidePictureSize,
): SlideBox => {
  const crop = image.crop ?? { left: 0, top: 0, right: 0, bottom: 0 };
  const { across, down } = shownShare(crop);
  const fitted = fitWithin(
    { width: size.width * across, height: size.height * down },
    { width: studioSlideWidth, height: studioSlideHeight },
  );
  return {
    x: Math.round(image.x + image.width / 2 - fitted.width / 2),
    y: Math.round(image.y + image.height / 2 - fitted.height / 2),
    width: fitted.width,
    height: fitted.height,
    rotation: image.rotation ?? 0,
  };
};
