import type { WhiteboardItem, WhiteboardPoint } from "@zeke/shared/whiteboard";
import { arrowCrosses, isNearArrow } from "./arrowCurve.ts";
import type { BoardEntry, BoardModel } from "./boardModel.ts";
import {
  type Bounds,
  distanceToSegment,
  grown,
  holdsBounds,
  holdsPoint,
  intersects,
} from "./geometry.ts";
import { pointsInBox } from "./penStroke.ts";
import { frameTitleGap, frameTitleHeight } from "./textLayout.ts";

/** How near a line the pointer has to be, in screen pixels. */
const reach = 7;
/** The same for a finger. */
export const fingerReach = 14;

/** Where a frame's title stands. */
export const frameTitleBounds = ({ left, top, right }: Bounds, zoom: number): Bounds => ({
  left,
  top: top - frameTitleHeight(zoom) - frameTitleGap,
  right,
  bottom: top,
});

const isOnEdge = (bounds: Bounds, point: WhiteboardPoint, within: number) =>
  holdsPoint(grown(bounds, within), point) && !holdsPoint(grown(bounds, -within), point);

const isInShape = (
  item: Extract<WhiteboardItem, { type: "shape" }>,
  [x, y]: WhiteboardPoint,
): boolean => {
  if (item.shape === "rect") return true;
  const [left, top, width, height] = item.box;
  const across = Math.abs(x - left - width / 2) / (width / 2 || 1);
  const down = Math.abs(y - top - height / 2) / (height / 2 || 1);
  return (item.shape === "ellipse" ? across ** 2 + down ** 2 : across + down) <= 1.02;
};

const isOnStroke = (
  item: Extract<WhiteboardItem, { type: "pen" }>,
  [x, y]: WhiteboardPoint,
  within: number,
): boolean => {
  const [left, top, width, height] = item.box;
  const at: WhiteboardPoint = [x - left, y - top];
  const reached = within + item.width / 2;
  const points = pointsInBox(item.points, width, height);
  let [px, py] = points[0]!;
  if (points.length === 1) return Math.hypot(at[0] - px, at[1] - py) <= reached;
  return points.some(([nextX, nextY], index) => {
    if (index === 0) return false;
    const hit = distanceToSegment(at, [px, py], [nextX, nextY]) <= reached;
    [px, py] = [nextX, nextY];
    return hit;
  });
};

const isHit = (
  model: BoardModel,
  { item, bounds }: BoardEntry,
  point: WhiteboardPoint,
  zoom: number,
  lineReach: number,
): boolean => {
  const within = lineReach / zoom;
  switch (item.type) {
    case "arrow":
      return isNearArrow(model.curveOf(item), point, within + 2);
    case "pen":
      return isOnStroke(item, point, within);
    case "frame":
      // Its inside belongs to the board: a selection can be drawn there.
      return isOnEdge(bounds, point, within) || holdsPoint(frameTitleBounds(bounds, zoom), point);
    case "shape":
      return holdsPoint(bounds, point) && isInShape(item, point);
    default:
      return holdsPoint(bounds, point);
  }
};

/** The frontmost item at `point` that `accepts` takes; `null` over empty board. */
export const itemAt = (
  model: BoardModel,
  point: WhiteboardPoint,
  zoom: number,
  accepts: (item: WhiteboardItem) => boolean = () => true,
  lineReach = reach,
): BoardEntry | null => {
  const widest = 60;
  const area = grown({ left: point[0], top: point[1], right: point[0], bottom: point[1] }, 0);
  const near = model.within(grown(area, lineReach / zoom + widest));
  let best: BoardEntry | null = null;
  for (let index = near.length - 1; index >= 0; index -= 1) {
    const entry = near[index]!;
    if (accepts(entry.item) && isHit(model, entry, point, zoom, lineReach)) {
      best = entry;
      break;
    }
  }
  // A frame's title reaches out of its bounds, further the smaller the board is shown.
  for (const frame of model.frames) {
    if (
      (best === null || frame.rank > best.rank) &&
      accepts(frame.item) &&
      isHit(model, frame, point, zoom, lineReach)
    ) {
      best = frame;
    }
  }
  return best;
};

/** What an arrow can hold on to. */
export const takesArrows = (item: WhiteboardItem): boolean =>
  item.type !== "arrow" && item.type !== "pen" && item.type !== "frame";

/**
 * What a selection drawn over `area` takes: whatever it touches, but a
 * frame only when it is all inside, so its contents can be picked alone.
 */
export const itemsTouching = (model: BoardModel, area: Bounds): ReadonlyArray<string> =>
  model
    .within(area)
    .filter(({ item, bounds }) =>
      item.type === "frame"
        ? holdsBounds(area, bounds)
        : item.type === "arrow"
          ? arrowCrosses(model.curveOf(item), area)
          : intersects(bounds, area),
    )
    .map(({ id }) => id);
