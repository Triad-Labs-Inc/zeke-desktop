import type {
  WhiteboardArrow,
  WhiteboardArrowEnd,
  WhiteboardBox,
  WhiteboardPoint,
  WhiteboardShape,
} from "@zeke/shared/whiteboard";
import { type Bounds, distanceToSegment, segmentCrosses } from "./geometry.ts";

/** Where an arrow is drawn: a curve from `start` to `end`, pulled toward `control`. */
export interface ArrowCurve {
  readonly start: WhiteboardPoint;
  readonly control: WhiteboardPoint;
  readonly end: WhiteboardPoint;
}

/** An item an arrow can touch: its box, and the outline the arrow stops at. */
export interface ArrowTarget {
  readonly box: WhiteboardBox;
  readonly shape: WhiteboardShape;
}

/** How far to the side an arrow bows, as a share of its length. */
const bow = 0.13;
const startGap = 8;
const endGap = 10;
const curveSteps = 14;

export const arrowHeadLength = 14;
/** Half the angle between the two sides of an arrow's head. */
export const arrowHeadAngle = 0.5;

const middleOfBox = ([x, y, width, height]: WhiteboardBox): WhiteboardPoint => [
  x + width / 2,
  y + height / 2,
];

/** Where the line from the middle of `target` toward `toward` leaves its outline, `gap` further out. */
const edgeToward = (target: ArrowTarget, toward: WhiteboardPoint, gap: number): WhiteboardPoint => {
  const middle = middleOfBox(target.box);
  const dx = toward[0] - middle[0];
  const dy = toward[1] - middle[1];
  if (dx === 0 && dy === 0) return middle;
  const across = target.box[2] / 2 + gap;
  const down = target.box[3] / 2 + gap;
  const reach =
    target.shape === "ellipse"
      ? 1 / Math.hypot(dx / across, dy / down)
      : target.shape === "diamond"
        ? 1 / (Math.abs(dx) / across + Math.abs(dy) / down)
        : Math.min(across / Math.abs(dx), down / Math.abs(dy));
  const share = Math.min(reach, 1);
  return [middle[0] + dx * share, middle[1] + dy * share];
};

/**
 * The curve of `arrow`. An end at an item `targetOf` knows is drawn at that
 * item's edge, and any other where it was left.
 */
export const arrowCurveOf = (
  arrow: Pick<WhiteboardArrow, "from" | "to">,
  targetOf: (itemId: string) => ArrowTarget | null,
): ArrowCurve => {
  const targetAt = ({ itemId }: WhiteboardArrowEnd) => (itemId === null ? null : targetOf(itemId));
  const fromTarget = targetAt(arrow.from);
  const toTarget = targetAt(arrow.to);
  const from = fromTarget === null ? arrow.from.at : middleOfBox(fromTarget.box);
  const to = toTarget === null ? arrow.to.at : middleOfBox(toTarget.box);
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const side = dx < 0 ? -bow : bow;
  const control: WhiteboardPoint = [
    (from[0] + to[0]) / 2 + dy * side,
    (from[1] + to[1]) / 2 - dx * side,
  ];
  return {
    start: fromTarget === null ? from : edgeToward(fromTarget, control, startGap),
    control,
    end: toTarget === null ? to : edgeToward(toTarget, control, endGap),
  };
};

export const arrowBounds = ({ start, control, end }: ArrowCurve): Bounds => ({
  left: Math.min(start[0], control[0], end[0]),
  top: Math.min(start[1], control[1], end[1]),
  right: Math.max(start[0], control[0], end[0]),
  bottom: Math.max(start[1], control[1], end[1]),
});

const pointAlong = ({ start, control, end }: ArrowCurve, share: number): WhiteboardPoint => {
  const rest = 1 - share;
  return [
    rest * rest * start[0] + 2 * share * rest * control[0] + share * share * end[0],
    rest * rest * start[1] + 2 * share * rest * control[1] + share * share * end[1],
  ];
};

const someSegment = (
  curve: ArrowCurve,
  test: (start: WhiteboardPoint, end: WhiteboardPoint) => boolean,
): boolean => {
  let previous = curve.start;
  for (let step = 1; step <= curveSteps; step += 1) {
    const next = pointAlong(curve, step / curveSteps);
    if (test(previous, next)) return true;
    previous = next;
  }
  return false;
};

export const isNearArrow = (curve: ArrowCurve, point: WhiteboardPoint, within: number): boolean =>
  someSegment(curve, (start, end) => distanceToSegment(point, start, end) <= within);

export const arrowCrosses = (curve: ArrowCurve, bounds: Bounds): boolean =>
  someSegment(curve, (start, end) => segmentCrosses(bounds, start, end));

/** Which way an arrow's head points, in radians. */
export const arrowHeading = ({ control, end }: ArrowCurve): number =>
  Math.atan2(end[1] - control[1], end[0] - control[0]);
