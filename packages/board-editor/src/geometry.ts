import {
  type WhiteboardBox,
  whiteboardMaxCoordinate,
  type WhiteboardPoint,
} from "@zeke/shared/whiteboard";

/** The edges of an area of the board (or of the screen). */
export interface Bounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

/** `value`, or `fallback` for NaN and the infinities; {@link clamp} lets NaN through. */
export const finiteOr = (value: number, fallback: number): number =>
  Number.isFinite(value) ? value : fallback;

export const clampCoordinate = (value: number): number =>
  clamp(finiteOr(value, 0), -whiteboardMaxCoordinate, whiteboardMaxCoordinate);

export const boundsOfBox = ([x, y, width, height]: WhiteboardBox): Bounds => ({
  left: x,
  top: y,
  right: x + width,
  bottom: y + height,
});

export const boxBetween = (a: WhiteboardPoint, b: WhiteboardPoint): WhiteboardBox => [
  Math.min(a[0], b[0]),
  Math.min(a[1], b[1]),
  Math.abs(a[0] - b[0]),
  Math.abs(a[1] - b[1]),
];

export const grown = (bounds: Bounds, by: number): Bounds => ({
  left: bounds.left - by,
  top: bounds.top - by,
  right: bounds.right + by,
  bottom: bounds.bottom + by,
});

export const intersects = (a: Bounds, b: Bounds): boolean =>
  a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;

export const holdsPoint = (bounds: Bounds, [x, y]: WhiteboardPoint): boolean =>
  x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom;

export const holdsBounds = (outer: Bounds, inner: Bounds): boolean =>
  inner.left >= outer.left &&
  inner.right <= outer.right &&
  inner.top >= outer.top &&
  inner.bottom <= outer.bottom;

export const middleOf = (bounds: Bounds): WhiteboardPoint => [
  (bounds.left + bounds.right) / 2,
  (bounds.top + bounds.bottom) / 2,
];

/** The smallest bounds around all of `all`; `null` for none. */
export const boundsAround = (all: Iterable<Bounds>): Bounds | null => {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const bounds of all) {
    left = Math.min(left, bounds.left);
    top = Math.min(top, bounds.top);
    right = Math.max(right, bounds.right);
    bottom = Math.max(bottom, bounds.bottom);
  }
  return left === Infinity ? null : { left, top, right, bottom };
};

export const boundsOfPoints = (points: ReadonlyArray<WhiteboardPoint>): Bounds | null =>
  boundsAround(points.map(([x, y]) => ({ left: x, top: y, right: x, bottom: y })));

/** How far `point` is from the line between `start` and `end`. */
export const distanceToSegment = (
  [x, y]: WhiteboardPoint,
  start: WhiteboardPoint,
  end: WhiteboardPoint,
): number => {
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const length = dx * dx + dy * dy;
  const along =
    length === 0 ? 0 : clamp(((x - start[0]) * dx + (y - start[1]) * dy) / length, 0, 1);
  return Math.hypot(x - start[0] - along * dx, y - start[1] - along * dy);
};

/** Whether the line between `start` and `end` passes through `bounds`. */
export const segmentCrosses = (
  bounds: Bounds,
  start: WhiteboardPoint,
  end: WhiteboardPoint,
): boolean => {
  // Cuts the segment by each edge in turn (Liang-Barsky); what is left lies inside.
  let from = 0;
  let to = 1;
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const cuts: ReadonlyArray<readonly [number, number]> = [
    [-dx, start[0] - bounds.left],
    [dx, bounds.right - start[0]],
    [-dy, start[1] - bounds.top],
    [dy, bounds.bottom - start[1]],
  ];
  for (const [step, room] of cuts) {
    if (step === 0) {
      if (room < 0) return false;
      continue;
    }
    const at = room / step;
    if (step < 0) from = Math.max(from, at);
    else to = Math.min(to, at);
    if (from > to) return false;
  }
  return true;
};
