import type {
  WhiteboardArrow,
  WhiteboardArrowEnd,
  WhiteboardBox,
  WhiteboardPoint,
} from "@zeke/shared/whiteboard";
import { arrowBounds, type ArrowCurve, arrowCurveOf, type ArrowTarget } from "./arrowCurve.ts";
import type { BoardEntry, BoardModel } from "./boardModel.ts";
import { type Bounds, boundsOfBox, holdsPoint, middleOf } from "./geometry.ts";

/**
 * Where items are shown while someone moves or resizes them: the document
 * learns a place only when the gesture ends, so what differs until then is
 * kept here.
 */
export interface Placement {
  readonly boxes: ReadonlyMap<string, WhiteboardBox>;
  /** Every arrow drawn elsewhere than its entry says, with its ends as they are now. */
  readonly arrows: ReadonlyMap<string, WhiteboardArrow>;
  /** Drawn in front of everything: what is being carried. */
  readonly raised: ReadonlySet<string>;
}

const nothing: ReadonlyMap<string, never> = new Map<string, never>();
export const noPlacement: Placement = { boxes: nothing, arrows: nothing, raised: new Set() };

/** A move of `ids` by a distance, as a drag in progress makes one. */
export interface Shift {
  readonly ids: Iterable<string>;
  readonly dx: number;
  readonly dy: number;
  readonly raise: boolean;
}

/**
 * What moves with `ids`: they, and whatever lies in a frame among them.
 * An item lies in a frame when its middle does and it is not the larger.
 */
export const withFrameContents = (
  model: BoardModel,
  ids: Iterable<string>,
): ReadonlySet<string> => {
  const all = new Set(ids);
  // A set also visits what is added to it on the way, so frames within frames are covered.
  for (const id of all) {
    const frame = model.get(id);
    if (frame?.item.type !== "frame") continue;
    const width = frame.bounds.right - frame.bounds.left;
    const height = frame.bounds.bottom - frame.bounds.top;
    for (const { id: inner, bounds } of model.within(frame.bounds)) {
      const isSmaller = bounds.right - bounds.left <= width && bounds.bottom - bounds.top <= height;
      if (inner !== id && isSmaller && holdsPoint(frame.bounds, middleOf(bounds))) all.add(inner);
    }
  }
  return all;
};

export const shiftedPoint = ([x, y]: WhiteboardPoint, dx: number, dy: number): WhiteboardPoint => [
  x + dx,
  y + dy,
];

/** `end` moved, unless it holds on to an item: it then goes where that item goes. */
export const shiftedEnd = (
  model: BoardModel,
  end: WhiteboardArrowEnd,
  dx: number,
  dy: number,
): WhiteboardArrowEnd =>
  end.itemId !== null && model.targetOf(end.itemId) !== null
    ? end
    : { itemId: null, at: shiftedPoint(end.at, dx, dy) };

export const placementOf = (
  model: BoardModel,
  shifts: ReadonlyArray<Shift>,
  changed: {
    readonly boxes?: ReadonlyMap<string, WhiteboardBox>;
    readonly arrow?: WhiteboardArrow;
  } = {},
): Placement => {
  const boxes = new Map<string, WhiteboardBox>(changed.boxes);
  const arrows = new Map<string, WhiteboardArrow>();
  const raised = new Set<string>();
  for (const { ids, dx, dy, raise } of shifts) {
    for (const id of ids) {
      const item = model.item(id);
      if (item === null) continue;
      if (item.type === "arrow") {
        const known = arrows.get(id) ?? item;
        arrows.set(id, {
          ...known,
          from: shiftedEnd(model, known.from, dx, dy),
          to: shiftedEnd(model, known.to, dx, dy),
        });
      } else {
        const [x, y, width, height] = boxes.get(id) ?? item.box;
        boxes.set(id, [x + dx, y + dy, width, height]);
      }
      if (raise) raised.add(id);
    }
  }
  if (changed.arrow !== undefined) arrows.set(changed.arrow.id, changed.arrow);
  for (const id of boxes.keys()) {
    for (const arrowId of model.arrowsAt(id)) {
      const arrow = model.item(arrowId);
      if (arrow?.type === "arrow" && !arrows.has(arrowId)) arrows.set(arrowId, arrow);
    }
  }
  return { boxes, arrows, raised };
};

export const placedTarget = (
  model: BoardModel,
  placement: Placement,
  id: string,
): ArrowTarget | null => {
  const target = model.targetOf(id);
  const box = placement.boxes.get(id);
  return target === null || box === undefined ? target : { box, shape: target.shape };
};

export const placedCurve = (
  model: BoardModel,
  placement: Placement,
  arrow: WhiteboardArrow,
): ArrowCurve =>
  arrowCurveOf(placement.arrows.get(arrow.id) ?? arrow, (id) => placedTarget(model, placement, id));

export const isPlacedElsewhere = (placement: Placement, id: string): boolean =>
  placement.boxes.has(id) || placement.arrows.has(id);

export const placedBounds = (
  model: BoardModel,
  placement: Placement,
  entry: BoardEntry,
): Bounds => {
  if (!isPlacedElsewhere(placement, entry.id)) return entry.bounds;
  const { item } = entry;
  return item.type === "arrow"
    ? arrowBounds(placedCurve(model, placement, item))
    : boundsOfBox(placement.boxes.get(item.id) ?? item.box);
};
