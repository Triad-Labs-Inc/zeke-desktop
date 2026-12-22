import {
  type WhiteboardBox,
  whiteboardMaxPenPoints,
  type WhiteboardPenPoint,
} from "@zeke/shared/whiteboard";

/**
 * A pen stroke's points as bytes: for each point three little-endian
 * unsigned 16-bit numbers, `x` and `y` as shares of the stroke's box and
 * the pressure as a share of 1.
 */

const bytesPerPoint = 6;
const full = 0xffff;

/** Whether `value` is one stroke's points: whole points, at least one, at most the limit. */
export const isPackedWhiteboardPoints = (value: unknown): value is Uint8Array =>
  value instanceof Uint8Array &&
  value.length > 0 &&
  value.length % bytesPerPoint === 0 &&
  value.length <= whiteboardMaxPenPoints * bytesPerPoint;

const clampShare = (share: number) => (share >= 0 ? Math.min(1, share) : 0);

/**
 * `points` packed, with the box they are placed in: the smallest one, out
 * to quarters of a board unit. At least one point; past
 * {@link whiteboardMaxPenPoints} the rest are cut, so simplify first.
 */
export const packWhiteboardPoints = (
  points: ReadonlyArray<WhiteboardPenPoint>,
): { readonly box: WhiteboardBox; readonly points: Uint8Array } => {
  const kept = points.slice(0, whiteboardMaxPenPoints);
  let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of kept) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  left = Math.floor(left * 4) / 4;
  top = Math.floor(top * 4) / 4;
  const width = Math.ceil((right - left) * 4) / 4;
  const height = Math.ceil((bottom - top) * 4) / 4;
  const bytes = new Uint8Array(kept.length * bytesPerPoint);
  const view = new DataView(bytes.buffer);
  kept.forEach(([x, y, pressure], index) => {
    const at = index * bytesPerPoint;
    const shares = [
      width === 0 ? 0 : (x - left) / width,
      height === 0 ? 0 : (y - top) / height,
      pressure,
    ];
    shares.forEach((share, part) => {
      view.setUint16(at + part * 2, Math.round(clampShare(share) * full), true);
    });
  });
  return { box: [left, top, width, height], points: bytes };
};

/** The points `packed` holds, placed in `box`. */
export const unpackWhiteboardPoints = (
  packed: Uint8Array,
  [left, top, width, height]: WhiteboardBox,
): Array<WhiteboardPenPoint> => {
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
  const points: Array<WhiteboardPenPoint> = [];
  for (let at = 0; at + bytesPerPoint <= packed.length; at += bytesPerPoint) {
    points.push([
      left + (view.getUint16(at, true) / full) * width,
      top + (view.getUint16(at + 2, true) / full) * height,
      view.getUint16(at + 4, true) / full,
    ]);
  }
  return points;
};

/** How far `point` is from the line between `start` and `end`. */
const distanceToSegment = (
  point: WhiteboardPenPoint,
  start: WhiteboardPenPoint,
  end: WhiteboardPenPoint,
) => {
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const length = dx * dx + dy * dy;
  const along =
    length === 0
      ? 0
      : Math.max(
          0,
          Math.min(1, ((point[0] - start[0]) * dx + (point[1] - start[1]) * dy) / length),
        );
  return Math.hypot(point[0] - start[0] - along * dx, point[1] - start[1] - along * dy);
};

/** The points that keep the stroke within `tolerance` of its shape (Ramer-Douglas-Peucker). */
const simplifyWithin = (points: ReadonlyArray<WhiteboardPenPoint>, tolerance: number) => {
  const last = points.length - 1;
  const kept = new Set([0, last]);
  const spans: Array<readonly [number, number]> = [[0, last]];
  for (let span = spans.pop(); span !== undefined; span = spans.pop()) {
    const [from, to] = span;
    let farthest = -1;
    let distance = tolerance;
    for (let index = from + 1; index < to; index += 1) {
      const away = distanceToSegment(points[index]!, points[from]!, points[to]!);
      if (away > distance) {
        farthest = index;
        distance = away;
      }
    }
    if (farthest !== -1) {
      kept.add(farthest);
      spans.push([from, farthest], [farthest, to]);
    }
  }
  return points.filter((_, index) => kept.has(index));
};

/**
 * `points` with those that do not change the stroke's shape by more than
 * `tolerance` left out, and by more than that when it takes it to keep at
 * most `maxPoints` (2 or more). The first and last always stay.
 */
export const simplifyWhiteboardStroke = (
  points: ReadonlyArray<WhiteboardPenPoint>,
  options: { readonly tolerance: number; readonly maxPoints: number },
): ReadonlyArray<WhiteboardPenPoint> => {
  const finite = points.filter((point) => point.every(Number.isFinite));
  if (finite.length <= 2) return finite;
  const maxPoints = Math.max(2, options.maxPoints);
  let tolerance = options.tolerance;
  let simplified = simplifyWithin(finite, tolerance);
  while (simplified.length > maxPoints) {
    tolerance = Math.max(tolerance * 1.5, 0.1);
    simplified = simplifyWithin(simplified, tolerance);
  }
  return simplified;
};
