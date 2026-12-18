import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import {
  parseSlideClipboard,
  planSlidePaste,
  serializeSlideClipboard,
  slideClipboardText,
  studioSlidesClipboardType,
} from "@zeke/shared/studioSlidesClipboard";
import type { StudioSlidesCommand } from "@zeke/shared/studioSlidesCommands";
import {
  boundsOfBoxes,
  boxContainsPoint,
  elementBox,
  elementsBottomUp,
  minElementSize,
  moveBox,
  rectBetween,
  rectTouchesBox,
  resizeBox,
  rotationTowards,
  roundBox,
  boxesStillAt,
  scaleBoxInto,
  screenToSlidePoint,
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
  /** Applies one gesture's commands as one undo step; false if refused. */
  readonly apply: (
    commands: ReadonlyArray<StudioSlidesCommand>,
    options?: SlidesApplyOptions,
  ) => boolean;
  readonly onNotice: (message: string) => void;
}

/** Screen pixels a press may wander before it counts as a drag. */
const dragThresholdPx = 3;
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
  | { readonly kind: "move" }
  | {
      readonly kind: "resize";
      readonly handle: SlideResizeHandle;
      /** The frame being dragged: the object itself, or the bounds of several. */
      readonly frame: SlideBox;
      /** The smallest width and height: 0 for a single line. */
      readonly minSize: number;
    }
  | { readonly kind: "rotate" }
);

type Gesture = { readonly pointerId: number } & (
  | DragGesture
  | {
      readonly kind: "press";
      readonly startScreen: SlidePoint;
      readonly start: SlidePoint;
      /** Pressed on an already selected object without Shift; a click alone selects only it. */
      readonly narrowTo: string | null;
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

/** The frame drawn and dragged: one object's own box, or the upright bounds of several. */
const selectionFrame = (boxes: ReadonlyArray<SlideBox>): SlideBox | null => {
  if (boxes.length <= 1) {
    return boxes[0] ?? null;
  }
  const bounds = boundsOfBoxes(boxes);
  return bounds === null ? null : { ...bounds, rotation: 0 };
};

/** What a press on `hitId` selects. */
const pressSelection = (
  selectedIds: ReadonlyArray<string>,
  hitId: string,
  shiftKey: boolean,
): {
  readonly ids: ReadonlyArray<string>;
  readonly narrowTo: string | null;
  readonly removed: boolean;
} => {
  const isSelected = selectedIds.includes(hitId);
  if (shiftKey) {
    return isSelected
      ? { ids: selectedIds.filter((id) => id !== hitId), narrowTo: null, removed: true }
      : { ids: [...selectedIds, hitId], narrowTo: null, removed: false };
  }
  if (!isSelected) {
    return { ids: [hitId], narrowTo: null, removed: false };
  }
  // A plain click on one of several selected objects selects only it, unless it drags.
  return { ids: selectedIds, narrowTo: selectedIds.length > 1 ? hitId : null, removed: false };
};

/** Where a drag puts its objects with the pointer at `point`. */
const dragPreview = (
  gesture: DragGesture,
  point: SlidePoint,
  shiftKey: boolean,
): ReadonlyMap<string, SlideBox> => {
  const place = (to: (box: SlideBox) => SlideBox) =>
    new Map([...gesture.startBoxes].map(([id, box]) => [id, to(box)] as const));
  const dx = point.x - gesture.start.x;
  const dy = point.y - gesture.start.y;
  switch (gesture.kind) {
    case "move":
      return place((box) => moveBox(box, dx, dy));
    case "resize": {
      const frame = resizeBox(gesture.frame, gesture.handle, dx, dy, {
        keepRatio: shiftKey,
        minWidth: gesture.minSize,
        minHeight: gesture.minSize,
      });
      return gesture.startBoxes.size === 1
        ? place(() => frame)
        : place((box) => scaleBoxInto(box, gesture.frame, frame));
    }
    case "rotate":
      return place((box) => ({ ...box, rotation: rotationTowards(box, point, shiftKey) }));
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
  apply,
  onNotice,
}: StudioSlidesStageProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const [selection, setSelection] = useState<ReadonlyArray<string>>([]);
  const select = (ids: ReadonlyArray<string>) =>
    setSelection((current) => (sameIds(current, ids) ? current : ids));
  const [preview, setPreviewState] = useState<ReadonlyMap<string, SlideBox> | null>(null);
  // The latest preview, for the gesture's end, which may come before it renders.
  const previewRef = useRef<ReadonlyMap<string, SlideBox> | null>(null);
  const setPreview = (next: ReadonlyMap<string, SlideBox> | null) => {
    previewRef.current = next;
    setPreviewState(next);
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

  const shownSlide = useMemo(() => {
    if (preview === null) {
      return slide;
    }
    return {
      ...slide,
      elements: slide.elements.map((el) => {
        const box = preview.get(el.id);
        return box === undefined ? el : withElementBox(el, box);
      }),
    };
  }, [preview, slide]);

  const shownBox = (el: StudioSlideElement): SlideBox => preview?.get(el.id) ?? elementBox(el);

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
    const changed = [...boxes].map(([elementId, box]) => ({ elementId, ...roundBox(box) }));
    if (changed.length > 0) {
      apply([{ type: "set_geometry", slideId: slide.id, boxes: changed }], options);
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
      .find((el) => boxContainsPoint(elementBox(el), point, hitSlopPx / scale));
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
    const press = pressSelection(selectedIds, hit.id, event.shiftKey);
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
    const only = selected[0];
    if (!canEdit || event.button !== 0 || selected.length !== 1 || only === undefined) {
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
      startBoxes: boxesOf([only.id]),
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
      select([...new Set([...gesture.base, ...touched])]);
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
      gesture = {
        kind: "move",
        pointerId: gesture.pointerId,
        start: gesture.start,
        startBoxes: gesture.startBoxes,
      };
      gestureRef.current = gesture;
    }
    setPreview(dragPreview(gesture, point, event.shiftKey));
  };

  /** Stops the gesture and puts back what it showed; a marquee gives back the selection from before it. */
  const cancelGesture = () => {
    const gesture = gestureRef.current;
    gestureRef.current = null;
    setPreview(null);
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
    const boxes = previewRef.current;
    setPreview(null);
    setMarquee(null);
    if (gesture.kind === "press") {
      if (gesture.narrowTo !== null) {
        select([gesture.narrowTo]);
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
    const order = slide.elements.map((el) => el.id);
    const current = selectedIds.length === 1 ? order.indexOf(selectedIds[0]!) : -1;
    const next = event.shiftKey ? (current === -1 ? -1 : current - 1) : current + 1;
    if (next < 0 || next >= order.length) {
      // Past either end, Tab leaves the slide as usual.
      select([]);
      return;
    }
    event.preventDefault();
    select([order[next]!]);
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
        : `${selected.length} objects selected`;

  return (
    <div
      ref={stageRef}
      data-testid="slides-stage"
      role="group"
      aria-roledescription="slide canvas"
      aria-label={`Slide ${slideNumber}`}
      aria-keyshortcuts="Tab Shift+Tab Escape Meta+A Meta+D Delete ArrowLeft ArrowRight ArrowUp ArrowDown"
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
            knob={single !== undefined}
            interactive={canEdit}
            onHandlePointerDown={onHandlePointerDown}
            onKnobPointerDown={onKnobPointerDown}
          />
        ) : null}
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
