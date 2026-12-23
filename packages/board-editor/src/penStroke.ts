import { unpackWhiteboardPoints } from "@zeke/doc-format/whiteboardEditing";
import type { WhiteboardPenPoint } from "@zeke/shared/whiteboard";
import { getStroke } from "perfect-freehand";
import { clamp } from "./geometry.ts";

/**
 * Pen strokes. What the hand does to a stroke (smoothing, and a pressure
 * worked out from the speed of a mouse) happens once, as it is drawn, and
 * is kept in its points; the outline is made from the points alone. So a
 * stroke looks the same while drawn, once saved and on every screen.
 */

/** How closely the pen follows the hand; lower is smoother. */
const following = 0.62;
const speedPressure = 0.275;

/** Adds points to a stroke being drawn. */
export class StrokeRecorder {
  readonly #points: Array<WhiteboardPenPoint> = [];
  readonly #width: number;
  #pressure = 0.25;
  #last: WhiteboardPenPoint;

  constructor(first: WhiteboardPenPoint, width: number) {
    this.#last = first;
    this.#width = width;
    this.#points.push(first);
  }

  get points(): ReadonlyArray<WhiteboardPenPoint> {
    return this.#points;
  }

  /** `hasPressure`: the device measured it; otherwise it follows the speed. */
  add(point: WhiteboardPenPoint, hasPressure: boolean): void {
    this.#last = point;
    const [x, y] = this.#points.at(-1)!;
    const next: readonly [number, number] = [
      x + (point[0] - x) * following,
      y + (point[1] - y) * following,
    ];
    const speed = Math.min(1, Math.hypot(next[0] - x, next[1] - y) / this.#width);
    this.#pressure = hasPressure
      ? point[2]
      : clamp(this.#pressure + (1 - speed - this.#pressure) * speed * speedPressure, 0, 1);
    this.#points.push([next[0], next[1], this.#pressure]);
  }

  /** The whole stroke, to where the hand stopped. */
  finish(): ReadonlyArray<WhiteboardPenPoint> {
    const [x, y] = this.#points.at(-1)!;
    if (x !== this.#last[0] || y !== this.#last[1]) {
      this.#points.push([this.#last[0], this.#last[1], this.#pressure]);
    }
    return this.#points;
  }
}

/** `points` with more between those far apart, so an outline does not depend on how many were kept. */
const evenlySpaced = (points: ReadonlyArray<WhiteboardPenPoint>, step: number) => {
  const spaced: Array<[number, number, number]> = [];
  points.forEach((point, index) => {
    const previous = points[index - 1];
    if (previous !== undefined) {
      const length = Math.hypot(point[0] - previous[0], point[1] - previous[1]);
      const between = Math.min(64, Math.floor(length / step));
      for (let at = 1; at < between; at += 1) {
        const share = at / between;
        spaced.push([
          previous[0] + (point[0] - previous[0]) * share,
          previous[1] + (point[1] - previous[1]) * share,
          previous[2] + (point[2] - previous[2]) * share,
        ]);
      }
    }
    spaced.push([point[0], point[1], point[2]]);
  });
  return spaced;
};

const text = (value: number) => value.toFixed(2);

/** The outline of a stroke `width` wide, as SVG path data. */
export const strokeOutline = (points: ReadonlyArray<WhiteboardPenPoint>, width: number): string => {
  const outline = getStroke(evenlySpaced(points, Math.max(2, width)), {
    size: width,
    thinning: 0.55,
    smoothing: 0.6,
    streamline: 0,
    simulatePressure: false,
    last: true,
  });
  const first = outline[0];
  if (first === undefined) return "";
  let path = `M${text(first[0])} ${text(first[1])}Q`;
  outline.forEach((point, index) => {
    const next = outline[(index + 1) % outline.length]!;
    path +=
      `${text(point[0])} ${text(point[1])} ` +
      `${text((point[0] + next[0]) / 2)} ${text((point[1] + next[1]) / 2)} `;
  });
  return `${path}Z`;
};

/** `x, y, x, y, …`, as a cursor carries a stroke, as points of even pressure. */
export const pointsOfCursorStroke = (flat: ReadonlyArray<number>): Array<WhiteboardPenPoint> => {
  const points: Array<WhiteboardPenPoint> = [];
  for (let at = 0; at + 1 < flat.length; at += 2) points.push([flat[at]!, flat[at + 1]!, 0.3]);
  return points;
};

/** The start of a stroke, `share` of its length long. */
export const strokeStart = (
  points: ReadonlyArray<WhiteboardPenPoint>,
  share: number,
): ReadonlyArray<WhiteboardPenPoint> => {
  if (share >= 1 || points.length < 2) return points;
  const lengths = points.map((point, index) => {
    const previous = points[index - 1] ?? point;
    return Math.hypot(point[0] - previous[0], point[1] - previous[1]);
  });
  let left = lengths.reduce((sum, length) => sum + length, 0) * Math.max(0, share);
  const kept: Array<WhiteboardPenPoint> = [points[0]!];
  for (let index = 1; index < points.length; index += 1) {
    const [from, to, length] = [points[index - 1]!, points[index]!, lengths[index]!];
    if (length >= left) {
      const part = length === 0 ? 1 : left / length;
      kept.push([
        from[0] + (to[0] - from[0]) * part,
        from[1] + (to[1] - from[1]) * part,
        from[2] + (to[2] - from[2]) * part,
      ]);
      return kept;
    }
    left -= length;
    kept.push(to);
  }
  return kept;
};

interface Unpacked {
  readonly width: number;
  readonly height: number;
  readonly points: ReadonlyArray<WhiteboardPenPoint>;
}

const unpacked = new WeakMap<Uint8Array, Unpacked>();

/** A saved stroke's points from the corner of its box, the same array while its size stays. */
export const pointsInBox = (
  packed: Uint8Array,
  width: number,
  height: number,
): ReadonlyArray<WhiteboardPenPoint> => {
  const known = unpacked.get(packed);
  if (known !== undefined && known.width === width && known.height === height) return known.points;
  const points = unpackWhiteboardPoints(packed, [0, 0, width, height]);
  unpacked.set(packed, { width, height, points });
  return points;
};
