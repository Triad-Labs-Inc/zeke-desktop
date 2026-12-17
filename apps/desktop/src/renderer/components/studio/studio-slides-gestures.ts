import {
  boundsOfBoxes,
  boxCentre,
  moveBox,
  type MoveSnapTargets,
  resizeBox,
  rotateBoxAbout,
  rotationTowards,
  scaleBoxInto,
  type GapMark,
  type SlideBox,
  type SlidePoint,
  type SlideResizeHandle,
  type SnapLines,
  snapMove,
} from "@zeke/shared/studioSlidesGeometry";

/**
 * The slide canvas's gestures, as plain data and pure functions: what a press
 * selects and where a drag puts its objects. The stage turns pointer events
 * into these and draws what they return.
 */

/**
 * A drag that changes objects. A press becomes a move once it travels.
 * `startBoxes` is where its objects were at the press, the one snapshot the
 * preview works from. If someone else moves one meanwhile, the drag is
 * dropped rather than saved over them.
 */
export type DragGesture = {
  readonly start: SlidePoint;
  readonly startBoxes: ReadonlyMap<string, SlideBox>;
} & (
  | {
      readonly kind: "move";
      /** What the move can snap to, worked out when it starts. */
      readonly targets: MoveSnapTargets;
    }
  | {
      readonly kind: "resize";
      readonly handle: SlideResizeHandle;
      /** The frame being dragged: the object itself, or the bounds of several. */
      readonly frame: SlideBox;
      /** The smallest width and height: 0 for a single line. */
      readonly minSize: number;
    }
  | {
      readonly kind: "rotate";
      /** The frame turned: one object's own box, or a group's upright bounds. */
      readonly frame: SlideBox;
    }
);

export type Gesture = { readonly pointerId: number } & (
  | DragGesture
  | {
      readonly kind: "press";
      readonly startScreen: SlidePoint;
      readonly start: SlidePoint;
      /** Pressed on an already selected object without Shift; a click alone selects only it. */
      readonly narrowTo: ReadonlyArray<string> | null;
      /** Where the objects a drag would move were at the press. */
      readonly startBoxes: ReadonlyMap<string, SlideBox>;
      /** Whether dragging moves them: not in a read-only deck, nor after Shift took one out. */
      readonly movable: boolean;
    }
  | {
      readonly kind: "marquee";
      readonly start: SlidePoint;
      /** What the marquee adds to: the selection with Shift, nothing without. */
      readonly base: ReadonlyArray<string>;
      /** The selection before the press, for Escape to give back. */
      readonly before: ReadonlyArray<string>;
    }
);

/**
 * What a press selects. `unit` is the object pressed, or its whole group:
 * a group is selected, moved and Shift-clicked as one.
 */
export const pressSelection = (
  selectedIds: ReadonlyArray<string>,
  unit: ReadonlyArray<string>,
  shiftKey: boolean,
): {
  readonly ids: ReadonlyArray<string>;
  readonly narrowTo: ReadonlyArray<string> | null;
  readonly removed: boolean;
} => {
  const isSelected = unit.every((id) => selectedIds.includes(id));
  if (shiftKey) {
    return isSelected
      ? { ids: selectedIds.filter((id) => !unit.includes(id)), narrowTo: null, removed: true }
      : {
          ids: [...selectedIds, ...unit.filter((id) => !selectedIds.includes(id))],
          narrowTo: null,
          removed: false,
        };
  }
  if (!isSelected) {
    return { ids: unit, narrowTo: null, removed: false };
  }
  // A plain click on one of several selected units selects only it, unless it drags.
  return {
    ids: selectedIds,
    narrowTo: selectedIds.length > unit.length ? unit : null,
    removed: false,
  };
};

/** Where a drag puts its objects, and the guides and gaps a move snapped to. */
export interface DragFrame {
  readonly boxes: ReadonlyMap<string, SlideBox>;
  readonly guides: SnapLines;
  readonly gaps: ReadonlyArray<GapMark>;
}

/** What a running drag shows over the slide. */
export interface ShownDrag extends DragFrame {
  /** Where a move began, drawn dashed. */
  readonly ghost: SlideBox | null;
}

export const noGuides: SnapLines = { x: [], y: [] };

/**
 * Where a drag puts its objects with the pointer at `point`. A move snaps
 * within `snapWithin` slide units, unless that is null (⌘ held).
 */
export const dragPreview = (
  gesture: DragGesture,
  point: SlidePoint,
  shiftKey: boolean,
  snapWithin: number | null,
): DragFrame => {
  const place = (to: (box: SlideBox) => SlideBox) =>
    new Map([...gesture.startBoxes].map(([id, box]) => [id, to(box)] as const));
  const dx = point.x - gesture.start.x;
  const dy = point.y - gesture.start.y;
  switch (gesture.kind) {
    case "move": {
      const moved = place((box) => moveBox(box, dx, dy));
      const bounds = boundsOfBoxes([...moved.values()]);
      if (snapWithin === null || bounds === null) {
        return { boxes: moved, guides: noGuides, gaps: [] };
      }
      const snap = snapMove(bounds, gesture.targets, snapWithin);
      return {
        boxes: place((box) => moveBox(box, dx + snap.dx, dy + snap.dy)),
        guides: snap.guides,
        gaps: snap.gaps,
      };
    }
    case "resize": {
      const frame = resizeBox(gesture.frame, gesture.handle, dx, dy, {
        keepRatio: shiftKey,
        minWidth: gesture.minSize,
        minHeight: gesture.minSize,
      });
      return {
        boxes:
          gesture.startBoxes.size === 1
            ? place(() => frame)
            : place((box) => scaleBoxInto(box, gesture.frame, frame)),
        guides: noGuides,
        gaps: [],
      };
    }
    case "rotate": {
      // Every object turns about the frame's centre by the knob's turn, so one
      // object turns in place and a group turns together.
      const turn = rotationTowards(gesture.frame, point, shiftKey) - gesture.frame.rotation;
      const pivot = boxCentre(gesture.frame);
      return {
        boxes: place((box) => rotateBoxAbout(box, pivot, turn)),
        guides: noGuides,
        gaps: [],
      };
    }
    default: {
      const exhaustive: never = gesture;
      return exhaustive;
    }
  }
};
