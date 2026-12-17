import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import {
  parseSlideClipboard,
  planSlidePaste,
  serializeSlideClipboard,
  slideClipboardText,
  studioSlidesClipboardType,
} from "@zeke/shared/studioSlidesClipboard";
import { type StudioSlidesCommand, withWholeGroups } from "@zeke/shared/studioSlidesCommands";
import {
  boundsOfBoxes,
  boxContainsPoint,
  type SnapLines,
  snapLinesFor,
  snapRect,
  snapToEqualGap,
  rotateBoxAbout,
  boxCentre,
  type GapMark,
  boxBounds,
  elementBox,
  elementsBottomUp,
  minElementSize,
  moveBox,
  rectBetween,
  rectTouchesBox,
  resizeBox,
  rotationTowards,
  boxesStillAt,
  scaleBoxInto,
  screenToSlidePoint,
  selectionFrame,
  studioSlideRect,
  slideCornerHandles,
  type SlideBox,
  type SlidePoint,
  type SlideRect,
  type SlideResizeHandle,
  slideResizeHandles,
  withElementBox,
} from "@zeke/shared/studioSlidesGeometry";
import {
  type StudioSlide,
  type StudioSlideElement,
  type StudioSlideResolvedAsset,
  type StudioSlideTheme,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import {
  type ClipboardEvent,
  type Dispatch,
  type SetStateAction,
  type KeyboardEvent,
  memo,
  type PointerEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { SlidesApplyOptions } from "../../lib/slidesSession.ts";
import { StudioSlideCanvas } from "./studio-slide-canvas.tsx";
import {
  arrangeCommand,
  arrangements,
  canGroup,
  groupCommand,
  isOneGroup,
  setGeometryCommand,
  ungroupCommand,
} from "./studio-slides-object-actions.ts";
import { BoxOutline, SelectionFrame } from "./studio-slides-selection-frame.tsx";

/** "fit" sizes the slide to the space; a number is a zoom, where 1 is 1280 px wide. */
export type SlidesZoom = "fit" | number;

export interface StudioSlidesStageProps {
  readonly slide: StudioSlide;
  readonly slideNumber: number;
  readonly theme: StudioSlideTheme;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>;
  /** Every chart id a pasted chart may point to: the document's and the deck's inline ones. */
  readonly chartIds: ReadonlySet<string>;
  /** Every image a pasted object may show: the deck's own. */
  readonly assetIds: ReadonlySet<string>;
  readonly canEdit: boolean;
  readonly zoom: SlidesZoom;
  /** The selected objects' ids; the editor keeps them, for its Format panel. */
  readonly selection: ReadonlyArray<string>;
  readonly onSelectionChange: Dispatch<SetStateAction<ReadonlyArray<string>>>;
  /** Applies one gesture's commands as one undo step; false if refused. */
  readonly apply: (
    commands: ReadonlyArray<StudioSlidesCommand>,
    options?: SlidesApplyOptions,
  ) => boolean;
  readonly onNotice: (message: string) => void;
}

/** Screen pixels a press may wander before it counts as a drag. */
const dragThresholdPx = 3;
/** Screen pixels within which a moved object snaps to a guide. */
const snapThresholdPx = 4;
/** Screen pixels around a thin object that still pick it. */
const hitSlopPx = 4;

const newElementId = (): string => `el-${crypto.randomUUID()}`;

const sameIds = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((id, i) => id === b[i]);

const arrows: Readonly<Record<string, readonly [number, number]>> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/** A short name for an object, for people who use a screen reader. */
const describeElement = (el: StudioSlideElement): string => {
  switch (el.kind) {
    case "text": {
      const words = el.paragraphs
        .flatMap((p) => p.runs.map((run) => run.text))
        .join(" ")
        .trim();
      return words.length > 0 ? `Text box, ${words.slice(0, 60)}` : "Empty text box";
    }
    case "shape":
      return el.shape === "line" ? "Line" : "Shape";
    case "image":
      return el.alt !== undefined && el.alt.length > 0 ? `Image, ${el.alt}` : "Image";
    case "table":
      return "Table";
    case "chart":
      return el.chart?.title !== undefined ? `Chart, ${el.chart.title}` : "Chart";
    default: {
      const exhaustive: never = el;
      return exhaustive;
    }
  }
};

/**
 * A drag that changes objects. A press becomes a move once it travels.
 * `startBoxes` is where its objects were at the press, the one snapshot the
 * preview works from. If someone else moves one meanwhile, the drag is
 * dropped rather than saved over them.
 */
type DragGesture = {
  readonly start: SlidePoint;
  readonly startBoxes: ReadonlyMap<string, SlideBox>;
} & (
  | {
      readonly kind: "move";
      /** Edges and centres of the slide and of every object not moving. */
      readonly snapLines: SnapLines;
      /** The upright bounds of every object not moving, for equal gaps. */
      readonly neighbours: ReadonlyArray<SlideRect>;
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
      /** For a group, the frame its members turn about; null for one object. */
      readonly groupFrame: SlideBox | null;
    }
);

type Gesture = { readonly pointerId: number } & (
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
const pressSelection = (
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

/** Where a drag puts its objects, and the guides a move snapped to. */
interface DragFrame {
  readonly boxes: ReadonlyMap<string, SlideBox>;
  readonly guides: SnapLines;
  /** Gaps a move matched to a gap between other objects. */
  readonly gaps: ReadonlyArray<GapMark>;
}

/** What a running drag shows over the slide. */
interface ShownDrag extends DragFrame {
  /** Where a move began, drawn dashed. */
  readonly ghost: SlideBox | null;
}

const noGuides: SnapLines = { x: [], y: [] };

/**
 * Where a drag puts its objects with the pointer at `point`. A move snaps its
 * bounds to the nearest edges and centres within `snapWithin` slide units,
 * unless `snapWithin` is null (⌘ held).
 */
const dragPreview = (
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
      // On each axis, whichever is nearer: an edge or centre line, or an equal gap.
      const edges = snapRect(bounds, gesture.snapLines, snapWithin);
      const gaps = snapToEqualGap(bounds, gesture.neighbours, snapWithin);
      const gapWins = (axis: "x" | "y") => {
        const mark = gaps.marks.some((m) => m.axis === axis);
        const edge = axis === "x" ? edges.dx : edges.dy;
        const gap = axis === "x" ? gaps.dx : gaps.dy;
        const edgeMet = (axis === "x" ? edges.guides.x : edges.guides.y).length > 0;
        return mark && (!edgeMet || Math.abs(gap) < Math.abs(edge));
      };
      const gapX = gapWins("x");
      const gapY = gapWins("y");
      return {
        boxes: place((box) =>
          moveBox(box, dx + (gapX ? gaps.dx : edges.dx), dy + (gapY ? gaps.dy : edges.dy)),
        ),
        guides: { x: gapX ? [] : edges.guides.x, y: gapY ? [] : edges.guides.y },
        gaps: gaps.marks.filter((m) => (m.axis === "x" ? gapX : gapY)),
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
      const { groupFrame } = gesture;
      return {
        boxes:
          groupFrame === null
            ? place((box) => ({ ...box, rotation: rotationTowards(box, point, shiftKey) }))
            : place((box) =>
                rotateBoxAbout(
                  box,
                  boxCentre(groupFrame),
                  rotationTowards(groupFrame, point, shiftKey),
                ),
              ),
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

/**
 * The slide being edited: the slide itself with selection frames, handles and
 * a marquee drawn over it. Every gesture ends as one change, so one undo
 * takes it back; while it runs, only a preview of the moved objects changes.
 * Each slide gets its own stage, so a new slide starts with nothing selected.
 */
export const StudioSlidesStage = memo(function StudioSlidesStage({
  slide,
  slideNumber,
  theme,
  charts,
  resolvedAssets,
  chartIds,
  assetIds,
  canEdit,
  zoom,
  selection,
  onSelectionChange,
  apply,
  onNotice,
}: StudioSlidesStageProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  // Compared with the latest selection, which two quick moves can outrun.
  const select = (ids: ReadonlyArray<string>) =>
    onSelectionChange((current) => (sameIds(current, ids) ? current : ids));
  // What a running drag shows: where its objects are, the guides it snapped
  // to, and the outline of where it began. The ref holds the same, for the
  // drag's end, which may come before it renders.
  const [drag, setDragState] = useState<ShownDrag | null>(null);
  const dragRef = useRef<ShownDrag | null>(null);
  const setDrag = (next: ShownDrag | null) => {
    dragRef.current = next;
    setDragState(next);
  };
  const [marquee, setMarquee] = useState<SlideRect | null>(null);
  const [scale, setScale] = useState(1);

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (el === null) {
      return undefined;
    }
    const measure = () => {
      const width = el.getBoundingClientRect().width;
      if (width > 0) {
        setScale(width / studioSlideWidth);
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      return undefined;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const elementsById = useMemo(
    () => new Map(slide.elements.map((el) => [el.id, el])),
    [slide.elements],
  );
  // Objects another writer removed drop out of the selection.
  // In drawing order, so copies overlap as the originals do.
  const selected = useMemo(() => {
    const ids = new Set(selection);
    return elementsBottomUp(slide.elements).filter((el) => ids.has(el.id));
  }, [selection, slide.elements]);
  const selectedIds = useMemo(() => selected.map((el) => el.id), [selected]);
  // The selection is exactly one group: it turns, and reads, as one.
  const oneGroup = isOneGroup(selected);
  const turnable = selected.length === 1 || oneGroup;

  const shownSlide = useMemo(() => {
    const preview = drag?.boxes;
    if (preview === undefined) {
      return slide;
    }
    return {
      ...slide,
      elements: slide.elements.map((el) => {
        const box = preview.get(el.id);
        return box === undefined ? el : withElementBox(el, box);
      }),
    };
  }, [drag, slide]);

  const shownBox = (el: StudioSlideElement): SlideBox => drag?.boxes.get(el.id) ?? elementBox(el);

  /** Screen pixels per slide unit right now, read from the stage itself. */
  const liveScale = () => {
    const width = stageRef.current?.getBoundingClientRect().width ?? 0;
    return width > 0 ? width / studioSlideWidth : scale;
  };

  /** The slide point under the pointer; null while the stage has no size. */
  const toSlide = (event: {
    readonly clientX: number;
    readonly clientY: number;
  }): SlidePoint | null => {
    const rect = stageRef.current?.getBoundingClientRect();
    return rect === undefined || rect.width === 0
      ? null
      : screenToSlidePoint({ x: event.clientX, y: event.clientY }, rect);
  };

  const boxesOf = (ids: ReadonlyArray<string>): ReadonlyMap<string, SlideBox> =>
    new Map(
      ids.flatMap((id) => {
        const el = elementsById.get(id);
        return el === undefined ? [] : [[id, elementBox(el)] as const];
      }),
    );

  const commitBoxes = (boxes: ReadonlyMap<string, SlideBox>, options?: SlidesApplyOptions) => {
    if (boxes.size > 0) {
      apply([setGeometryCommand(slide.id, boxes)], options);
    }
  };

  // ---- Pointer gestures ------------------------------------------------------

  const begin = (event: PointerEvent<HTMLElement>, gesture: Gesture) => {
    event.preventDefault();
    stageRef.current?.focus({ preventScroll: true });
    stageRef.current?.setPointerCapture?.(event.pointerId);
    gestureRef.current = gesture;
  };

  const onStagePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    const point = toSlide(event);
    // A read-only deck still selects, so objects can be copied out of it.
    if (event.button !== 0 || point === null) {
      return;
    }
    const hit = elementsBottomUp(slide.elements)
      .toReversed()
      .find((el) => boxContainsPoint(elementBox(el), point, hitSlopPx / liveScale()));
    if (hit === undefined) {
      const base = event.shiftKey ? selectedIds : [];
      select(base);
      begin(event, {
        kind: "marquee",
        pointerId: event.pointerId,
        start: point,
        base,
        before: selectedIds,
      });
      return;
    }
    const press = pressSelection(
      selectedIds,
      [...withWholeGroups(slide.elements, [hit.id])],
      event.shiftKey,
    );
    select(press.ids);
    begin(event, {
      kind: "press",
      pointerId: event.pointerId,
      startScreen: { x: event.clientX, y: event.clientY },
      start: point,
      narrowTo: press.narrowTo,
      startBoxes: boxesOf(press.ids),
      movable: canEdit && !press.removed,
    });
  };

  const onHandlePointerDown = (event: PointerEvent<HTMLElement>, handle: SlideResizeHandle) => {
    const point = toSlide(event);
    if (!canEdit || event.button !== 0 || selected.length === 0 || point === null) {
      return;
    }
    event.stopPropagation();
    const startBoxes = boxesOf(selectedIds);
    const frame = selectionFrame([...startBoxes.values()]);
    if (frame === null) {
      return;
    }
    begin(event, {
      kind: "resize",
      pointerId: event.pointerId,
      start: point,
      handle,
      frame,
      minSize: startBoxes.size === 1 ? minElementSize(selected[0]!) : 1,
      startBoxes,
    });
  };

  const onKnobPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (!canEdit || event.button !== 0 || !turnable) {
      return;
    }
    event.stopPropagation();
    const point = toSlide(event);
    if (point === null) {
      return;
    }
    begin(event, {
      kind: "rotate",
      pointerId: event.pointerId,
      start: point,
      startBoxes: boxesOf(selectedIds),
      groupFrame: oneGroup ? selectionFrame(selected.map(elementBox)) : null,
    });
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    let gesture = gestureRef.current;
    const point = toSlide(event);
    if (gesture === null || gesture.pointerId !== event.pointerId || point === null) {
      return;
    }
    if (gesture.kind === "marquee") {
      const rect = rectBetween(gesture.start, point);
      setMarquee(rect);
      const touched = slide.elements
        .filter((el) => rectTouchesBox(rect, elementBox(el)))
        .map((el) => el.id);
      select([...withWholeGroups(slide.elements, [...gesture.base, ...touched])]);
      return;
    }
    if (gesture.kind === "press") {
      const travelled = Math.hypot(
        event.clientX - gesture.startScreen.x,
        event.clientY - gesture.startScreen.y,
      );
      if (travelled < dragThresholdPx || !gesture.movable) {
        return;
      }
      const { startBoxes } = gesture;
      const still = slide.elements.filter((el) => !startBoxes.has(el.id)).map(elementBox);
      gesture = {
        kind: "move",
        pointerId: gesture.pointerId,
        start: gesture.start,
        startBoxes,
        snapLines: snapLinesFor(still, studioSlideRect),
        neighbours: still.map(boxBounds),
      };
      gestureRef.current = gesture;
    }
    // Snapping reaches 4 screen pixels at any zoom; ⌘ turns it off.
    const dragged = dragPreview(
      gesture,
      point,
      event.shiftKey,
      event.metaKey || event.ctrlKey ? null : snapThresholdPx / liveScale(),
    );
    setDrag({
      ...dragged,
      ghost: gesture.kind === "move" ? selectionFrame([...gesture.startBoxes.values()]) : null,
    });
  };

  /** Stops the gesture and puts back what it showed; a marquee gives back the selection from before it. */
  const cancelGesture = () => {
    const gesture = gestureRef.current;
    gestureRef.current = null;
    setDrag(null);
    setMarquee(null);
    if (gesture?.kind === "marquee") {
      select(gesture.before);
    }
  };

  const endGesture = (event: PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const gesture = gestureRef.current;
    if (gesture === null || gesture.pointerId !== event.pointerId) {
      return;
    }
    if (cancelled) {
      cancelGesture();
      return;
    }
    gestureRef.current = null;
    const boxes = dragRef.current?.boxes ?? null;
    setDrag(null);
    setMarquee(null);
    if (gesture.kind === "press") {
      if (gesture.narrowTo !== null) {
        select(gesture.narrowTo);
      }
      return;
    }
    if (gesture.kind === "marquee" || boxes === null) {
      return;
    }
    if (boxesStillAt(gesture.startBoxes, boxesOf([...gesture.startBoxes.keys()]))) {
      commitBoxes(boxes);
    } else {
      onNotice(
        gesture.startBoxes.size === 1
          ? "This object changed while you were dragging, so your change was not kept."
          : "These objects changed while you were dragging, so your change was not kept.",
      );
    }
  };

  // ---- Keyboard and clipboard ------------------------------------------------

  const pasteElements = (copied: ReadonlyArray<StudioSlideElement>) => {
    const plan = planSlidePaste(copied, {
      slide,
      assetIds,
      chartIds,
      newId: newElementId,
    });
    if (
      plan.elements.length > 0 &&
      apply(plan.elements.map((element) => ({ type: "add_element", slideId: slide.id, element })))
    ) {
      select(plan.elements.map((el) => el.id));
    }
    if (plan.skipped > 0) {
      onNotice(
        plan.skipped === 1
          ? "One object was left out: it needs an image or chart this deck does not have."
          : `${plan.skipped} objects were left out: they need images or charts this deck does not have.`,
      );
    }
  };

  const removeSelection = () => {
    if (selectedIds.length > 0) {
      apply([{ type: "remove_elements", slideId: slide.id, elementIds: selectedIds }]);
      select([]);
    }
  };

  /** Moves the selection; a run of presses is one undo step. */
  const nudge = (dx: number, dy: number) =>
    commitBoxes(new Map(selected.map((el) => [el.id, moveBox(elementBox(el), dx, dy)])), {
      mergeKey: `nudge:${slide.id}:${selectedIds.join(",")}`,
    });

  /** Grows or shrinks the selection; a run of presses is one undo step. */
  const growBy = (dw: number, dh: number) =>
    commitBoxes(
      new Map(
        selected.map((el) => {
          const box = elementBox(el);
          const min = minElementSize(el);
          return [
            el.id,
            {
              ...box,
              width: Math.max(min, box.width + dw),
              height: Math.max(min, box.height + dh),
            },
          ];
        }),
      ),
      { mergeKey: `size:${slide.id}:${selectedIds.join(",")}` },
    );

  const stepThroughObjects = (event: KeyboardEvent<HTMLDivElement>) => {
    // Each object on its own, or each group as one, in list order.
    const units: Array<ReadonlyArray<string>> = [];
    for (const el of slide.elements) {
      if (!units.some((unit) => unit.includes(el.id))) {
        units.push([...withWholeGroups(slide.elements, [el.id])]);
      }
    }
    const current = units.findIndex(
      (unit) => unit.length === selectedIds.length && unit.every((id) => selectedIds.includes(id)),
    );
    const next = event.shiftKey ? (current === -1 ? -1 : current - 1) : current + 1;
    if (next < 0 || next >= units.length) {
      // Past either end, Tab leaves the slide as usual.
      select([]);
      return;
    }
    event.preventDefault();
    select(units[next]!);
  };

  /**
   * While a drag runs, no key or clipboard event reaches the stage, the editor
   * or the clipboard (undo, Tab, cut and paste included), so nothing changes
   * what is being dragged. Escape puts everything back and saves nothing.
   */
  const holdDuringDrag = (
    event: KeyboardEvent<HTMLDivElement> | ClipboardEvent<HTMLDivElement>,
  ) => {
    if (gestureRef.current === null) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if ("key" in event && event.key === "Escape") {
      cancelGesture();
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) {
      return;
    }
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    if (event.key === "Tab" && !mod && !event.altKey) {
      stepThroughObjects(event);
      return;
    }
    if (event.key === "Escape" && selectedIds.length > 0) {
      // Handled here, so the editor itself does not close.
      event.preventDefault();
      select([]);
      return;
    }
    if (mod && !event.altKey && key === "a") {
      event.preventDefault();
      select(slide.elements.map((el) => el.id));
      return;
    }
    if (!canEdit || selectedIds.length === 0) {
      return;
    }
    if (mod && !event.altKey && key === "g") {
      event.preventDefault();
      if (event.shiftKey) {
        apply([ungroupCommand(slide, selected)]);
      } else if (canGroup(selected)) {
        apply([groupCommand(slide, selected)]);
      }
      return;
    }
    const arrangement = mod
      ? arrangements.find((a) => a.code === event.code && a.shiftKey === event.shiftKey)
      : undefined;
    if (arrangement !== undefined && !event.altKey) {
      event.preventDefault();
      apply([arrangeCommand(slide, selected, arrangement.to)]);
      return;
    }
    const arrow = arrows[event.key];
    if (mod && !event.altKey && !event.shiftKey && key === "d") {
      event.preventDefault();
      pasteElements(selected);
    } else if (!mod && (event.key === "Delete" || event.key === "Backspace")) {
      event.preventDefault();
      removeSelection();
    } else if (!mod && arrow !== undefined) {
      event.preventDefault();
      const step = event.shiftKey ? 10 : 1;
      // ⌥ with an arrow resizes: right and down grow, left and up shrink.
      (event.altKey ? growBy : nudge)(arrow[0] * step, arrow[1] * step);
    }
  };

  const onCopy = (event: ClipboardEvent<HTMLDivElement>) => {
    if (selected.length === 0) {
      return;
    }
    event.preventDefault();
    event.clipboardData.setData(studioSlidesClipboardType, serializeSlideClipboard(selected));
    event.clipboardData.setData("text/plain", slideClipboardText(selected));
  };

  const onCut = (event: ClipboardEvent<HTMLDivElement>) => {
    if (canEdit) {
      onCopy(event);
      removeSelection();
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (!canEdit) {
      return;
    }
    const copied = parseSlideClipboard(event.clipboardData.getData(studioSlidesClipboardType));
    if (copied !== null) {
      event.preventDefault();
      pasteElements(copied);
    }
  };

  // ---- Drawing ---------------------------------------------------------------

  const single = selected.length === 1 ? selected[0] : undefined;
  const frame = selectionFrame(selected.map(shownBox));
  const announcement =
    selected.length === 0
      ? ""
      : single !== undefined
        ? `${describeElement(single)} selected`
        : oneGroup
          ? `Group of ${selected.length} objects selected`
          : `${selected.length} objects selected`;

  return (
    <div
      ref={stageRef}
      data-testid="slides-stage"
      role="group"
      aria-roledescription="slide canvas"
      aria-label={`Slide ${slideNumber}`}
      aria-keyshortcuts="Tab Shift+Tab Escape Meta+A Meta+D Delete ArrowLeft ArrowRight ArrowUp ArrowDown Meta+] Meta+[ Meta+G Shift+Meta+G"
      tabIndex={0}
      onPointerDown={onStagePointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(event) => endGesture(event, false)}
      onPointerCancel={(event) => endGesture(event, true)}
      // If the pointer is lost without a release, the drag ends unsaved.
      onLostPointerCapture={(event) => endGesture(event, true)}
      onKeyDownCapture={holdDuringDrag}
      onCopyCapture={holdDuringDrag}
      onCutCapture={holdDuringDrag}
      onPasteCapture={holdDuringDrag}
      onKeyDown={onKeyDown}
      onCopy={onCopy}
      onCut={onCut}
      onPaste={onPaste}
      className="relative m-auto aspect-video shrink-0 touch-none shadow-[0_1px_3px_#37352F1F] outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      style={{
        width:
          zoom === "fit" ? "min(100cqw, calc(100cqh * 16 / 9))" : `${studioSlideWidth * zoom}px`,
      }}
    >
      <StudioSlideCanvas
        slide={shownSlide}
        theme={theme}
        charts={charts}
        resolvedAssets={resolvedAssets}
        className="h-full w-full rounded-none border-0 shadow-none"
      />
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-visible">
        {selected.length > 1
          ? selected.map((el) => <BoxOutline key={el.id} box={shownBox(el)} scale={scale} />)
          : null}
        {frame !== null ? (
          <SelectionFrame
            box={frame}
            scale={scale}
            handles={single !== undefined ? slideResizeHandles : slideCornerHandles}
            knob={turnable}
            interactive={canEdit}
            onHandlePointerDown={onHandlePointerDown}
            onKnobPointerDown={onKnobPointerDown}
          />
        ) : null}
        {drag?.ghost != null ? (
          <div
            data-testid="slides-drag-ghost"
            className="absolute border border-dashed border-muted-foreground/70"
            style={{
              left: drag.ghost.x * scale - 4,
              top: drag.ghost.y * scale - 4,
              width: drag.ghost.width * scale + 8,
              height: drag.ghost.height * scale + 8,
              transform:
                drag.ghost.rotation !== 0 ? `rotate(${drag.ghost.rotation}deg)` : undefined,
            }}
          />
        ) : null}
        {(drag?.guides.x ?? []).map((x) => (
          <div
            key={`x${x}`}
            data-testid="slides-guide"
            className="absolute top-0 h-full w-px bg-clay"
            style={{ left: x * scale }}
          />
        ))}
        {(drag?.guides.y ?? []).map((y) => (
          <div
            key={`y${y}`}
            data-testid="slides-guide"
            className="absolute left-0 h-px w-full bg-clay"
            style={{ top: y * scale }}
          />
        ))}
        {(drag?.gaps ?? []).map((gap) => (
          <GapMarker key={`${gap.axis}${gap.from}${gap.at}`} gap={gap} scale={scale} />
        ))}
        {marquee !== null ? (
          <div
            data-testid="slides-marquee"
            className="absolute border border-foreground bg-foreground/5"
            style={{
              left: marquee.x * scale,
              top: marquee.y * scale,
              width: marquee.width * scale,
              height: marquee.height * scale,
            }}
          />
        ) : null}
      </div>
      <span role="status" className="sr-only">
        {announcement}
      </span>
    </div>
  );
});

/** A gap a move matched: a clay line across it and a pill with its size. */
function GapMarker({ gap, scale }: { readonly gap: GapMark; readonly scale: number }) {
  const across = gap.axis === "x";
  const length = (gap.to - gap.from) * scale;
  const middle = ((gap.from + gap.to) / 2) * scale;
  return (
    <>
      <div
        data-testid="slides-gap"
        className={across ? "absolute h-px bg-clay" : "absolute w-px bg-clay"}
        style={
          across
            ? { left: gap.from * scale, top: gap.at * scale, width: length }
            : { top: gap.from * scale, left: gap.at * scale, height: length }
        }
      />
      <span
        className="absolute -translate-x-1/2 -translate-y-1/2 rounded bg-clay px-[5px] py-px text-[10px]/[14px] font-semibold text-white"
        style={
          across ? { left: middle, top: gap.at * scale } : { left: gap.at * scale, top: middle }
        }
      >
        {Math.round(gap.size)}
      </span>
    </>
  );
}
