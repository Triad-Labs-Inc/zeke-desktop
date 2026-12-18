import {
  type StudioSlideElement,
  studioSlideHeight,
  studioSlideWidth,
} from "./studioSlidesTypes.ts";

/**
 * Geometry for moving, resizing and rotating slide objects. Everything is in
 * slide units (a 1280×720 slide); screen points are turned into slide units
 * first, so the same gesture gives the same result at any zoom.
 */

export interface SlidePoint {
  readonly x: number;
  readonly y: number;
}

export interface SlideRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** A box turned by `rotation` degrees, clockwise, about its centre. */
export interface SlideBox extends SlideRect {
  readonly rotation: number;
}

/** A handle on a selection frame, by compass direction. */
export type SlideResizeHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

export const slideResizeHandles: ReadonlyArray<SlideResizeHandle> = [
  "nw",
  "n",
  "ne",
  "e",
  "se",
  "s",
  "sw",
  "w",
];

export const slideCornerHandles: ReadonlyArray<SlideResizeHandle> = ["nw", "ne", "se", "sw"];

/** Where a screen point falls on a slide drawn in `stage` (its on-screen rectangle). */
export const screenToSlidePoint = (
  point: SlidePoint,
  stage: { readonly left: number; readonly top: number; readonly width: number },
): SlidePoint => {
  const scale = stage.width / studioSlideWidth;
  return { x: (point.x - stage.left) / scale, y: (point.y - stage.top) / scale };
};

const degrees = (radians: number) => (radians * 180) / Math.PI;
const radians = (deg: number) => (deg * Math.PI) / 180;

const rotate = (point: SlidePoint, deg: number): SlidePoint => {
  const r = radians(deg);
  const cos = Math.cos(r);
  const sin = Math.sin(r);
  return { x: point.x * cos - point.y * sin, y: point.x * sin + point.y * cos };
};

export const boxCentre = (box: SlideRect): SlidePoint => ({
  x: box.x + box.width / 2,
  y: box.y + box.height / 2,
});

export const moveBox = <B extends SlideRect>(box: B, dx: number, dy: number): B => ({
  ...box,
  x: box.x + dx,
  y: box.y + dy,
});

const handleSigns = (handle: SlideResizeHandle): { readonly sx: number; readonly sy: number } => ({
  sx: handle.includes("e") ? 1 : handle.includes("w") ? -1 : 0,
  sy: handle.includes("s") ? 1 : handle.includes("n") ? -1 : 0,
});

export interface ResizeOptions {
  /** Keep the width-to-height ratio, as when Shift is held. */
  readonly keepRatio: boolean;
  /** The smallest width and height allowed; a line may be 0 tall. */
  readonly minWidth: number;
  readonly minHeight: number;
}

/**
 * Resizes `box` by dragging `handle` by (dx, dy) slide units. The opposite
 * corner or edge stays where it is, also for a turned box.
 */
export const resizeBox = (
  box: SlideBox,
  handle: SlideResizeHandle,
  dx: number,
  dy: number,
  options: ResizeOptions,
): SlideBox => {
  const { sx, sy } = handleSigns(handle);
  // The drag in the box's own, unturned directions.
  const local = rotate({ x: dx, y: dy }, -box.rotation);
  let width = sx === 0 ? box.width : box.width + sx * local.x;
  let height = sy === 0 ? box.height : box.height + sy * local.y;
  if (options.keepRatio && box.width > 0 && box.height > 0) {
    const ratio = box.width / box.height;
    if (sx !== 0 && sy !== 0) {
      // A corner follows the drag along the box's diagonal, so the size
      // changes smoothly however the pointer crosses it.
      const scale = (width * box.width + height * box.height) / (box.width ** 2 + box.height ** 2);
      width = box.width * scale;
      height = box.height * scale;
    } else if (sx !== 0) {
      height = width / ratio;
    } else {
      width = height * ratio;
    }
  }
  width = Math.max(options.minWidth, width);
  height = Math.max(options.minHeight, height);
  if (options.keepRatio && box.width > 0 && box.height > 0) {
    // Hitting the minimum on one side keeps the ratio on the other.
    const ratio = box.width / box.height;
    if (width / height > ratio) {
      height = Math.max(options.minHeight, width / ratio);
    } else {
      width = Math.max(options.minWidth, height * ratio);
    }
  }
  // The fixed point, in the box's own directions from its centre. An edge
  // handle keeps the middle of the opposite edge, so it grows in one direction.
  const anchorBefore = rotate(
    { x: (-sx * box.width) / 2, y: (-sy * box.height) / 2 },
    box.rotation,
  );
  const centreBefore = boxCentre(box);
  const anchor = { x: centreBefore.x + anchorBefore.x, y: centreBefore.y + anchorBefore.y };
  const anchorAfter = rotate({ x: (-sx * width) / 2, y: (-sy * height) / 2 }, box.rotation);
  const centre = { x: anchor.x - anchorAfter.x, y: anchor.y - anchorAfter.y };
  return {
    x: centre.x - width / 2,
    y: centre.y - height / 2,
    width,
    height,
    rotation: box.rotation,
  };
};

/** Keeps an angle in (-180, 180]. */
export const normalizeRotation = (deg: number): number => {
  const turned = ((((deg + 180) % 360) + 360) % 360) - 180;
  return turned === -180 ? 180 : turned;
};

/**
 * The rotation that points the knob above the box at `pointer`. With `snap`,
 * as when Shift is held, it moves in 15° steps.
 */
export const rotationTowards = (box: SlideRect, pointer: SlidePoint, snap: boolean): number => {
  const centre = boxCentre(box);
  // The knob sits straight above the centre, which is -90° in screen terms.
  const angle = normalizeRotation(
    degrees(Math.atan2(pointer.y - centre.y, pointer.x - centre.x)) + 90,
  );
  const stepped = snap ? Math.round(angle / 15) * 15 : Math.round(angle * 10) / 10;
  return normalizeRotation(stepped);
};

/** The four corners of a turned box, clockwise from its top left. */
export const boxCorners = (box: SlideBox): ReadonlyArray<SlidePoint> => {
  const centre = boxCentre(box);
  const halfW = box.width / 2;
  const halfH = box.height / 2;
  return [
    { x: -halfW, y: -halfH },
    { x: halfW, y: -halfH },
    { x: halfW, y: halfH },
    { x: -halfW, y: halfH },
  ].map((corner) => {
    const turned = rotate(corner, box.rotation);
    return { x: centre.x + turned.x, y: centre.y + turned.y };
  });
};

/** The smallest upright rectangle around one turned box. */
export const boxBounds = (box: SlideBox): SlideRect => {
  const corners = boxCorners(box);
  const xs = corners.map((c) => c.x);
  const ys = corners.map((c) => c.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
};

/** The whole slide, in slide units. */
export const studioSlideRect: SlideRect = {
  x: 0,
  y: 0,
  width: studioSlideWidth,
  height: studioSlideHeight,
};

/** The smallest upright rectangle around every box. */
export const boundsOfBoxes = (boxes: ReadonlyArray<SlideBox>): SlideRect | null => {
  if (boxes.length === 0) {
    return null;
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const box of boxes) {
    for (const corner of boxCorners(box)) {
      minX = Math.min(minX, corner.x);
      minY = Math.min(minY, corner.y);
      maxX = Math.max(maxX, corner.x);
      maxY = Math.max(maxY, corner.y);
    }
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
};

/** Whether `point` is inside the turned box, with `slop` slide units to spare. */
export const boxContainsPoint = (box: SlideBox, point: SlidePoint, slop = 0): boolean => {
  const local = pointInUnturnedBox(box, point);
  return (
    local.x >= box.x - slop &&
    local.x <= box.x + box.width + slop &&
    local.y >= box.y - slop &&
    local.y <= box.y + box.height + slop
  );
};

/** Where a slide point falls on the box before it was turned, in slide units. */
export const pointInUnturnedBox = (box: SlideBox, point: SlidePoint): SlidePoint => {
  const centre = boxCentre(box);
  const local = rotate({ x: point.x - centre.x, y: point.y - centre.y }, -box.rotation);
  return { x: centre.x + local.x, y: centre.y + local.y };
};

/** Whether a marquee touches the box's upright bounds. */
export const rectTouchesBox = (rect: SlideRect, box: SlideBox): boolean => {
  const bounds = boxBounds(box);
  return (
    bounds.x <= rect.x + rect.width &&
    bounds.x + bounds.width >= rect.x &&
    bounds.y <= rect.y + rect.height &&
    bounds.y + bounds.height >= rect.y
  );
};

/** A polygon's area, from its corners in order. */
const polygonArea = (points: ReadonlyArray<SlidePoint>): number => {
  let twice = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]!;
    const b = points[(i + 1) % points.length]!;
    twice += a.x * b.y - b.x * a.y;
  }
  return Math.abs(twice) / 2;
};

/** The part of a convex polygon on the inner side of one edge of an upright rectangle. */
const clipPolygon = (
  points: ReadonlyArray<SlidePoint>,
  inside: (p: SlidePoint) => boolean,
  crossing: (from: SlidePoint, to: SlidePoint) => SlidePoint,
): ReadonlyArray<SlidePoint> => {
  const kept: Array<SlidePoint> = [];
  for (let i = 0; i < points.length; i += 1) {
    const current = points[i]!;
    const previous = points[(i + points.length - 1) % points.length]!;
    if (inside(current)) {
      if (!inside(previous)) kept.push(crossing(previous, current));
      kept.push(current);
    } else if (inside(previous)) {
      kept.push(crossing(previous, current));
    }
  }
  return kept;
};

/** Where the segment from `from` to `to` crosses the upright line at `x`, or the level line at `y`. */
const atX = (from: SlidePoint, to: SlidePoint, x: number): SlidePoint => ({
  x,
  y: from.y + ((to.y - from.y) * (x - from.x)) / (to.x - from.x),
});
const atY = (from: SlidePoint, to: SlidePoint, y: number): SlidePoint => ({
  x: from.x + ((to.x - from.x) * (y - from.y)) / (to.y - from.y),
  y,
});

/** How much area a turned box shares with an upright rectangle, in square slide units. */
export const rectOverlapWithBox = (rect: SlideRect, box: SlideBox): number => {
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  let points = boxCorners(box);
  points = clipPolygon(
    points,
    (p) => p.x >= rect.x,
    (a, b) => atX(a, b, rect.x),
  );
  points = clipPolygon(
    points,
    (p) => p.x <= right,
    (a, b) => atX(a, b, right),
  );
  points = clipPolygon(
    points,
    (p) => p.y >= rect.y,
    (a, b) => atY(a, b, rect.y),
  );
  points = clipPolygon(
    points,
    (p) => p.y <= bottom,
    (a, b) => atY(a, b, bottom),
  );
  return points.length < 3 ? 0 : polygonArea(points);
};

/** The rectangle spanned by two points, in either order. */
export const rectBetween = (a: SlidePoint, b: SlidePoint): SlideRect => ({
  x: Math.min(a.x, b.x),
  y: Math.min(a.y, b.y),
  width: Math.abs(a.x - b.x),
  height: Math.abs(a.y - b.y),
});

/**
 * Moves and stretches a box that sat inside `from` so it sits the same way
 * inside `to`, as when several objects are resized together.
 */
export const scaleBoxInto = (box: SlideBox, from: SlideRect, to: SlideRect): SlideBox => {
  const scaleX = from.width > 0 ? to.width / from.width : 1;
  const scaleY = from.height > 0 ? to.height / from.height : 1;
  const centre = boxCentre(box);
  // A turned box stretches along its own sides: a quarter-turned box's width
  // runs up the screen, so it takes the group's vertical stretch.
  const r = radians(box.rotation);
  const cos = Math.abs(Math.cos(r));
  const sin = Math.abs(Math.sin(r));
  const width = box.width * Math.hypot(scaleX * cos, scaleY * sin);
  const height = box.height * Math.hypot(scaleX * sin, scaleY * cos);
  const cx = to.x + (centre.x - from.x) * scaleX;
  const cy = to.y + (centre.y - from.y) * scaleY;
  return { x: cx - width / 2, y: cy - height / 2, width, height, rotation: box.rotation };
};

/** Rounds to tenths of a slide unit, the precision a deck stores. */
export const roundTenth = (value: number) => Math.round(value * 10) / 10;

/** Rounds geometry to tenths of a slide unit, so saved decks stay readable. */
export const roundBox = (box: SlideBox): SlideBox => ({
  x: roundTenth(box.x),
  y: roundTenth(box.y),
  width: roundTenth(box.width),
  height: roundTenth(box.height),
  rotation: roundTenth(box.rotation),
});

/** Where an object sits, as a box. */
export const elementBox = (el: StudioSlideElement): SlideBox => ({
  x: el.x,
  y: el.y,
  width: el.width,
  height: el.height,
  rotation: el.rotation ?? 0,
});

/** The object placed in `box`; a rotation of 0 is left out, as validation stores it. */
export const withElementBox = (el: StudioSlideElement, box: SlideBox): StudioSlideElement => {
  const { rotation: _rotation, ...rest } = el;
  return {
    ...rest,
    x: box.x,
    y: box.y,
    width: box.width,
    height: box.height,
    ...(box.rotation !== 0 ? { rotation: box.rotation } : {}),
  };
};

export const sameBox = (a: SlideBox, b: SlideBox): boolean =>
  a.x === b.x &&
  a.y === b.y &&
  a.width === b.width &&
  a.height === b.height &&
  a.rotation === b.rotation;

/**
 * Whether every object is still where a gesture found it. One that is gone
 * counts as unchanged: setting geometry skips removed objects.
 */
export const boxesStillAt = (
  start: ReadonlyMap<string, SlideBox>,
  now: ReadonlyMap<string, SlideBox>,
): boolean =>
  [...start].every(([id, box]) => {
    const current = now.get(id);
    return current === undefined || sameBox(current, box);
  });

const isLineElement = (el: StudioSlideElement): boolean =>
  el.kind === "shape" && el.shape === "line";

/** The smallest width or height an object may have; a line may be 0 tall. */
export const minElementSize = (el: StudioSlideElement): number => (isLineElement(el) ? 0 : 1);

/** Objects in the order they are drawn, bottom first: by layer, then by place in the list. */
export const elementsBottomUp = (
  elements: ReadonlyArray<StudioSlideElement>,
): ReadonlyArray<StudioSlideElement> =>
  elements
    .map((el, idx) => ({ el, idx }))
    .toSorted((a, b) => (a.el.zIndex ?? 0) - (b.el.zIndex ?? 0) || a.idx - b.idx)
    .map((entry) => entry.el);

/** The frame drawn and dragged: one object's own box, or the upright bounds of several. */
export const selectionFrame = (boxes: ReadonlyArray<SlideBox>): SlideBox | null => {
  if (boxes.length <= 1) {
    return boxes[0] ?? null;
  }
  const bounds = boundsOfBoxes(boxes);
  return bounds === null ? null : { ...bounds, rotation: 0 };
};

// ---- Snapping -------------------------------------------------------------

/** Lines an object can snap to: x positions of upright edges and centres, and y positions. */
export interface SnapLines {
  readonly x: ReadonlyArray<number>;
  readonly y: ReadonlyArray<number>;
}

/** The slide's edges and centre lines, then each object's edges and centre. */
export const snapLinesFor = (others: ReadonlyArray<SlideBox>, slide: SlideRect): SnapLines => {
  const rects = [slide, ...others.map(boxBounds)];
  return {
    x: rects.flatMap((r) => [r.x, r.x + r.width / 2, r.x + r.width]),
    y: rects.flatMap((r) => [r.y, r.y + r.height / 2, r.y + r.height]),
  };
};

export interface SnapResult {
  /** How far to move further so the nearest lines meet. */
  readonly dx: number;
  readonly dy: number;
  /** The lines now met, to draw as guides. */
  readonly guides: SnapLines;
}

const nearestSnap = (
  edges: ReadonlyArray<number>,
  lines: ReadonlyArray<number>,
  threshold: number,
): number => {
  let best = 0;
  let bestDistance = threshold;
  for (const edge of edges) {
    for (const line of lines) {
      const distance = Math.abs(line - edge);
      if (distance <= bestDistance) {
        bestDistance = distance;
        best = line - edge;
      }
    }
  }
  return best;
};

const metLines = (edges: ReadonlyArray<number>, lines: ReadonlyArray<number>) => [
  ...new Set(lines.filter((line) => edges.some((edge) => Math.abs(line - edge) < 0.01))),
];

/**
 * Snaps a moving rectangle's edges and centre to the nearest lines within
 * `threshold` slide units, on each axis on its own.
 */
export const snapRect = (moving: SlideRect, lines: SnapLines, threshold: number): SnapResult => {
  const xEdges = [moving.x, moving.x + moving.width / 2, moving.x + moving.width];
  const yEdges = [moving.y, moving.y + moving.height / 2, moving.y + moving.height];
  const dx = nearestSnap(xEdges, lines.x, threshold);
  const dy = nearestSnap(yEdges, lines.y, threshold);
  return {
    dx,
    dy,
    guides: {
      x: metLines(
        xEdges.map((e) => e + dx),
        lines.x,
      ),
      y: metLines(
        yEdges.map((e) => e + dy),
        lines.y,
      ),
    },
  };
};

// ---- Align and distribute ---------------------------------------------------

export type SlideAlignment = "left" | "centre" | "right" | "top" | "middle" | "bottom";

/**
 * Moves each box so its upright bounds line up with `to`: left edges, centres
 * or right edges across; top edges, middles or bottom edges down.
 */
export const alignBoxes = (
  boxes: ReadonlyArray<SlideBox>,
  alignment: SlideAlignment,
  to: SlideRect,
): ReadonlyArray<SlideBox> =>
  boxes.map((box) => {
    const b = boxBounds(box);
    switch (alignment) {
      case "left":
        return moveBox(box, to.x - b.x, 0);
      case "centre":
        return moveBox(box, to.x + to.width / 2 - (b.x + b.width / 2), 0);
      case "right":
        return moveBox(box, to.x + to.width - (b.x + b.width), 0);
      case "top":
        return moveBox(box, 0, to.y - b.y);
      case "middle":
        return moveBox(box, 0, to.y + to.height / 2 - (b.y + b.height / 2));
      case "bottom":
        return moveBox(box, 0, to.y + to.height - (b.y + b.height));
      default: {
        const exhaustive: never = alignment;
        return exhaustive;
      }
    }
  });

/**
 * Spaces three or more boxes evenly between the outermost two, keeping their
 * order: across by their left edges, or down by their top edges. Fewer than
 * three come back unchanged.
 */
export const distributeBoxes = (
  boxes: ReadonlyArray<SlideBox>,
  axis: "across" | "down",
): ReadonlyArray<SlideBox> => {
  if (boxes.length < 3) {
    return boxes;
  }
  const across = axis === "across";
  const placed = boxes.map((box, index) => ({ box, index, bounds: boxBounds(box) }));
  const start = (r: SlideRect) => (across ? r.x : r.y);
  const size = (r: SlideRect) => (across ? r.width : r.height);
  const sorted = placed.toSorted((a, b) => start(a.bounds) - start(b.bounds));
  const first = sorted[0]!;
  const last = sorted.at(-1)!;
  const span = start(last.bounds) + size(last.bounds) - start(first.bounds);
  const filled = sorted.reduce((sum, p) => sum + size(p.bounds), 0);
  const gap = (span - filled) / (sorted.length - 1);
  const result = [...boxes];
  let cursor = start(first.bounds);
  for (const p of sorted) {
    const shift = cursor - start(p.bounds);
    result[p.index] = across ? moveBox(p.box, shift, 0) : moveBox(p.box, 0, shift);
    cursor += size(p.bounds) + gap;
  }
  return result;
};

/** The largest width and height a deck keeps for an object, as validation allows. */
export const studioMaxObjectSize = {
  width: studioSlideWidth * 2,
  height: studioSlideHeight * 2,
} as const;

/**
 * The size a box takes when one side is set to `value` with its ratio kept.
 * Both sides scale by one factor, held between the smallest size (`minSize`
 * on either side) and the largest a deck keeps, so the ratio always holds.
 */
export const sizeKeepingRatio = (
  box: SlideRect,
  side: "width" | "height",
  value: number,
  minSize: number,
): { readonly width: number; readonly height: number } => {
  if (box.width <= 0 || box.height <= 0) {
    return side === "width"
      ? { width: value, height: box.height }
      : { width: box.width, height: value };
  }
  const requested = side === "width" ? value / box.width : value / box.height;
  const lowest = Math.max(minSize / box.width, minSize / box.height);
  const highest = Math.min(
    studioMaxObjectSize.width / box.width,
    studioMaxObjectSize.height / box.height,
  );
  const scale = Math.min(highest, Math.max(lowest, requested));
  return { width: box.width * scale, height: box.height * scale };
};

// ---- Equal gaps and moving -------------------------------------------------

/** A gap drawn while dragging: a line between two objects, and its size. */
export interface GapMark {
  /** "x" for a gap across (left to right), "y" for a gap down. */
  readonly axis: "x" | "y";
  /** Where the gap starts and ends along its axis. */
  readonly from: number;
  readonly to: number;
  /** Where the line sits on the other axis. */
  readonly at: number;
  readonly size: number;
}

type Axis = "x" | "y";

const overlap = (aStart: number, aEnd: number, bStart: number, bEnd: number) =>
  Math.min(aEnd, bEnd) - Math.max(aStart, bStart);

const span = (r: SlideRect, axis: Axis) =>
  axis === "x" ? { start: r.x, end: r.x + r.width } : { start: r.y, end: r.y + r.height };

const cross = (r: SlideRect, axis: Axis) => span(r, axis === "x" ? "y" : "x");

const facing = (a: SlideRect, b: SlideRect, axis: Axis) =>
  overlap(cross(a, axis).start, cross(a, axis).end, cross(b, axis).start, cross(b, axis).end) > 0;

/** No object but `other` that faces `moving` sits between `from` and `to` along `axis`. */
const gapIsClear = (
  objects: ReadonlyArray<SlideRect>,
  moving: SlideRect,
  other: SlideRect,
  axis: Axis,
  from: number,
  to: number,
) =>
  !objects.some((n) => {
    const s = span(n, axis);
    return n !== other && facing(n, moving, axis) && overlap(s.start, s.end, from, to) > 0;
  });

/**
 * The gaps between neighbours along `axis`: from each object to the nearest
 * one after it that faces it. Objects with another between them are no pair.
 */
const neighbourGaps = (rects: ReadonlyArray<SlideRect>, axis: Axis): ReadonlyArray<number> => {
  const gaps = new Set<number>();
  for (const a of rects) {
    let nearest = Infinity;
    for (const b of rects) {
      const gap = span(b, axis).start - span(a, axis).end;
      if (a !== b && gap > 0 && gap < nearest && facing(a, b, axis)) {
        nearest = gap;
      }
    }
    if (nearest !== Infinity) {
      gaps.add(nearest);
    }
  }
  return [...gaps];
};

/** What a move can snap to, worked out once when it starts. */
export interface MoveSnapTargets {
  readonly lines: SnapLines;
  readonly neighbours: ReadonlyArray<SlideRect>;
  readonly gaps: { readonly x: ReadonlyArray<number>; readonly y: ReadonlyArray<number> };
}

/** The slide's lines and every still object's edges, centres and neighbour gaps. */
export const moveSnapTargets = (
  others: ReadonlyArray<SlideBox>,
  slide: SlideRect,
): MoveSnapTargets => {
  const neighbours = others.map(boxBounds);
  return {
    lines: snapLinesFor(others, slide),
    neighbours,
    gaps: { x: neighbourGaps(neighbours, "x"), y: neighbourGaps(neighbours, "y") },
  };
};

/**
 * The smallest shift along `axis` that makes the gap to a facing neighbour one
 * of `gaps`. A gap counts only when no other object facing the moving one sits
 * in it, so the neighbour is the nearest one on that side.
 */
const gapSnapOnAxis = (
  moving: SlideRect,
  targets: MoveSnapTargets,
  axis: Axis,
  threshold: number,
): { readonly shift: number; readonly mark: GapMark } | null => {
  const self = span(moving, axis);
  const side = cross(moving, axis);
  let best: { shift: number; mark: GapMark } | null = null;
  for (const other of targets.neighbours) {
    const o = span(other, axis);
    const c = cross(other, axis);
    const shared = overlap(side.start, side.end, c.start, c.end);
    if (shared <= 0) {
      continue;
    }
    const at = Math.max(side.start, c.start) + shared / 2;
    for (const size of targets.gaps[axis]) {
      const candidates = [
        // The neighbour before the object, then the one after it.
        {
          shift: o.end + size - self.start,
          mark: { axis, from: o.end, to: o.end + size, at, size },
        },
        {
          shift: o.start - size - self.end,
          mark: { axis, from: o.start - size, to: o.start, at, size },
        },
      ];
      for (const candidate of candidates) {
        const { from, to } = candidate.mark;
        if (
          gapIsClear(targets.neighbours, moving, other, axis, from, to) &&
          Math.abs(candidate.shift) <= threshold &&
          (best === null || Math.abs(candidate.shift) < Math.abs(best.shift))
        ) {
          best = candidate;
        }
      }
    }
  }
  return best;
};

/** What a move snapped to: how far further to go, the lines met and the gaps matched. */
export interface MoveSnap {
  readonly dx: number;
  readonly dy: number;
  readonly guides: SnapLines;
  readonly gaps: ReadonlyArray<GapMark>;
}

/**
 * Snaps a moving rectangle, on each axis on its own, to whichever is nearer:
 * an edge or centre line, or a gap that matches one between neighbours.
 */
export const snapMove = (
  moving: SlideRect,
  targets: MoveSnapTargets,
  threshold: number,
): MoveSnap => {
  const edges = snapRect(moving, targets.lines, threshold);
  const pick = (axis: Axis) => {
    const edgeShift = axis === "x" ? edges.dx : edges.dy;
    const edgeLines = edges.guides[axis];
    const gap = gapSnapOnAxis(moving, targets, axis, threshold);
    const gapNearer =
      gap !== null && (edgeLines.length === 0 || Math.abs(gap.shift) < Math.abs(edgeShift));
    return gapNearer
      ? { shift: gap.shift, lines: [] as ReadonlyArray<number>, gap: gap.mark }
      : { shift: edgeShift, lines: edgeLines, gap: null };
  };
  const x = pick("x");
  const y = pick("y");
  return {
    dx: x.shift,
    dy: y.shift,
    guides: { x: x.lines, y: y.lines },
    gaps: [x.gap, y.gap].flatMap((gap) => (gap === null ? [] : [gap])),
  };
};

/** Turns a box `deg` degrees about `pivot`, as a member of a turning group. */
export const rotateBoxAbout = (box: SlideBox, pivot: SlidePoint, deg: number): SlideBox => {
  const centre = boxCentre(box);
  const turned = rotate({ x: centre.x - pivot.x, y: centre.y - pivot.y }, deg);
  return {
    x: pivot.x + turned.x - box.width / 2,
    y: pivot.y + turned.y - box.height / 2,
    width: box.width,
    height: box.height,
    rotation: normalizeRotation(box.rotation + deg),
  };
};
