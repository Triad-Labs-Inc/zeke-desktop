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
  moveBox,
  rectBetween,
  rectTouchesBox,
  resizeBox,
  rotationTowards,
  roundBox,
  scaleBoxInto,
  screenToSlidePoint,
  slideCornerHandles,
  type SlideBox,
  type SlidePoint,
  type SlideRect,
  type SlideResizeHandle,
  slideResizeHandles,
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
import { cn } from "../../lib/utils.ts";
import { StudioSlideCanvas } from "./studio-slide-canvas.tsx";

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
  readonly canEdit: boolean;
  readonly zoom: SlidesZoom;
  readonly selection: ReadonlyArray<string>;
  readonly onSelectionChange: (ids: ReadonlyArray<string>) => void;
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
/** Screen pixels between an object and its selection frame. */
const framePadPx = 4;

const newElementId = (): string => `el-${crypto.randomUUID()}`;

const boxOf = (el: StudioSlideElement): SlideBox => ({
  x: el.x,
  y: el.y,
  width: el.width,
  height: el.height,
  rotation: el.rotation ?? 0,
});

const isLine = (el: StudioSlideElement) => el.kind === "shape" && el.shape === "line";

/** Objects from the top of the stack down, as the canvas draws them reversed. */
const topFirst = (elements: ReadonlyArray<StudioSlideElement>) =>
  elements
    .map((el, idx) => ({ el, idx }))
    .toSorted((a, b) => (b.el.zIndex ?? 0) - (a.el.zIndex ?? 0) || b.idx - a.idx)
    .map((entry) => entry.el);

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

type Gesture =
  | {
      readonly kind: "press";
      readonly pointerId: number;
      readonly startScreen: SlidePoint;
      readonly start: SlidePoint;
      /** Pressed on an already selected object without Shift; a click alone selects only it. */
      readonly narrowTo: string | null;
      readonly ids: ReadonlyArray<string>;
    }
  | {
      readonly kind: "move";
      readonly pointerId: number;
      readonly start: SlidePoint;
      readonly ids: ReadonlyArray<string>;
    }
  | {
      readonly kind: "resize";
      readonly pointerId: number;
      readonly start: SlidePoint;
      readonly handle: SlideResizeHandle;
      readonly ids: ReadonlyArray<string>;
      /** The frame being dragged: the object itself, or the bounds of several. */
      readonly frame: SlideBox;
    }
  | {
      readonly kind: "rotate";
      readonly pointerId: number;
      readonly id: string;
    }
  | {
      readonly kind: "marquee";
      readonly pointerId: number;
      readonly startScreen: SlidePoint;
      readonly start: SlidePoint;
      readonly base: ReadonlyArray<string>;
    };

/**
 * The slide being edited: the slide itself with selection frames, handles and
 * a marquee drawn over it. Every gesture ends as one change, so one undo
 * takes it back; while it runs, only a preview of the moved objects changes.
 */
export const StudioSlidesStage = memo(function StudioSlidesStage({
  slide,
  slideNumber,
  theme,
  charts,
  resolvedAssets,
  chartIds,
  canEdit,
  zoom,
  selection,
  onSelectionChange,
  apply,
  onNotice,
}: StudioSlidesStageProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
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
  const selected = useMemo(
    () => selection.flatMap((id) => elementsById.get(id) ?? []),
    [elementsById, selection],
  );

  const shownSlide = useMemo(() => {
    if (preview === null) {
      return slide;
    }
    return {
      ...slide,
      elements: slide.elements.map((el) => {
        const box = preview.get(el.id);
        if (box === undefined) {
          return el;
        }
        const { rotation: _rotation, ...rest } = el;
        return { ...rest, ...box, ...(box.rotation !== 0 ? { rotation: box.rotation } : {}) };
      }),
    };
  }, [preview, slide]);

  const shownBox = (el: StudioSlideElement): SlideBox => preview?.get(el.id) ?? boxOf(el);

  const toSlide = (event: { readonly clientX: number; readonly clientY: number }): SlidePoint => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (rect === undefined || rect.width === 0) {
      return { x: event.clientX, y: event.clientY };
    }
    return screenToSlidePoint({ x: event.clientX, y: event.clientY }, rect);
  };

  const commitBoxes = (boxes: ReadonlyMap<string, SlideBox>) => {
    const changed = [...boxes].map(([elementId, box]) => ({ elementId, ...roundBox(box) }));
    if (changed.length > 0) {
      apply([{ type: "set_geometry", slideId: slide.id, boxes: changed }]);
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
    if (!canEdit || event.button !== 0) {
      return;
    }
    const point = toSlide(event);
    const slop = hitSlopPx / scale;
    const hit = topFirst(slide.elements).find((el) => boxContainsPoint(boxOf(el), point, slop));
    const screen = { x: event.clientX, y: event.clientY };
    if (hit === undefined) {
      const base = event.shiftKey ? selection : [];
      if (!event.shiftKey) {
        onSelectionChange([]);
      }
      begin(event, {
        kind: "marquee",
        pointerId: event.pointerId,
        startScreen: screen,
        start: point,
        base,
      });
      return;
    }
    const isSelected = selection.includes(hit.id);
    if (event.shiftKey) {
      const next = isSelected ? selection.filter((id) => id !== hit.id) : [...selection, hit.id];
      onSelectionChange(next);
      if (isSelected) {
        stageRef.current?.focus({ preventScroll: true });
        return;
      }
      begin(event, {
        kind: "press",
        pointerId: event.pointerId,
        startScreen: screen,
        start: point,
        narrowTo: null,
        ids: next,
      });
      return;
    }
    const ids = isSelected ? selection : [hit.id];
    if (!isSelected) {
      onSelectionChange(ids);
    }
    begin(event, {
      kind: "press",
      pointerId: event.pointerId,
      startScreen: screen,
      start: point,
      narrowTo: isSelected && selection.length > 1 ? hit.id : null,
      ids,
    });
  };

  const onHandlePointerDown = (event: PointerEvent<HTMLElement>, handle: SlideResizeHandle) => {
    if (!canEdit || event.button !== 0 || selected.length === 0) {
      return;
    }
    event.stopPropagation();
    const boxes = selected.map(boxOf);
    const frame: SlideBox =
      selected.length === 1 ? boxes[0]! : { ...(boundsOfBoxes(boxes) ?? boxes[0]!), rotation: 0 };
    begin(event, {
      kind: "resize",
      pointerId: event.pointerId,
      start: toSlide(event),
      handle,
      ids: selected.map((el) => el.id),
      frame,
    });
  };

  const onKnobPointerDown = (event: PointerEvent<HTMLElement>) => {
    const only = selected[0];
    if (!canEdit || event.button !== 0 || selected.length !== 1 || only === undefined) {
      return;
    }
    event.stopPropagation();
    begin(event, { kind: "rotate", pointerId: event.pointerId, id: only.id });
  };

  const resizedBoxes = (
    gesture: Extract<Gesture, { kind: "resize" }>,
    point: SlidePoint,
    keepRatio: boolean,
  ): Map<string, SlideBox> => {
    const dx = point.x - gesture.start.x;
    const dy = point.y - gesture.start.y;
    const only = gesture.ids.length === 1 ? elementsById.get(gesture.ids[0]!) : undefined;
    const lineLike = only !== undefined && isLine(only);
    const frame = resizeBox(gesture.frame, gesture.handle, dx, dy, {
      keepRatio,
      minWidth: lineLike ? 0 : 1,
      minHeight: lineLike ? 0 : 1,
    });
    if (only !== undefined) {
      return new Map([[only.id, frame]]);
    }
    return new Map(
      gesture.ids.flatMap((id) => {
        const el = elementsById.get(id);
        return el === undefined ? [] : [[id, scaleBoxInto(boxOf(el), gesture.frame, frame)]];
      }),
    );
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current;
    if (gesture === null || gesture.pointerId !== event.pointerId) {
      return;
    }
    const point = toSlide(event);
    switch (gesture.kind) {
      case "press": {
        const moved = Math.hypot(
          event.clientX - gesture.startScreen.x,
          event.clientY - gesture.startScreen.y,
        );
        if (moved < dragThresholdPx) {
          return;
        }
        gestureRef.current = {
          kind: "move",
          pointerId: gesture.pointerId,
          start: gesture.start,
          ids: gesture.ids,
        };
        onPointerMove(event);
        return;
      }
      case "move": {
        const dx = point.x - gesture.start.x;
        const dy = point.y - gesture.start.y;
        setPreview(
          new Map(
            gesture.ids.flatMap((id) => {
              const el = elementsById.get(id);
              return el === undefined ? [] : [[id, moveBox(boxOf(el), dx, dy)]];
            }),
          ),
        );
        return;
      }
      case "resize":
        setPreview(resizedBoxes(gesture, point, event.shiftKey));
        return;
      case "rotate": {
        const el = elementsById.get(gesture.id);
        if (el !== undefined) {
          const box = boxOf(el);
          setPreview(
            new Map([[el.id, { ...box, rotation: rotationTowards(box, point, event.shiftKey) }]]),
          );
        }
        return;
      }
      case "marquee": {
        const rect = rectBetween(gesture.start, point);
        setMarquee(rect);
        const touched = slide.elements
          .filter((el) => rectTouchesBox(rect, boxOf(el)))
          .map((el) => el.id);
        onSelectionChange([...new Set([...gesture.base, ...touched])]);
        return;
      }
    }
  };

  const endGesture = (event: PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const gesture = gestureRef.current;
    if (gesture === null || gesture.pointerId !== event.pointerId) {
      return;
    }
    gestureRef.current = null;
    const boxes = previewRef.current;
    setPreview(null);
    setMarquee(null);
    if (cancelled) {
      return;
    }
    if (gesture.kind === "press") {
      if (gesture.narrowTo !== null) {
        onSelectionChange([gesture.narrowTo]);
      }
      return;
    }
    if (gesture.kind !== "marquee" && boxes !== null) {
      commitBoxes(boxes);
    }
  };

  // ---- Keyboard --------------------------------------------------------------

  const copySelection = (): ReadonlyArray<StudioSlideElement> =>
    slide.elements.filter((el) => selection.includes(el.id));

  const pasteElements = (copied: ReadonlyArray<StudioSlideElement>) => {
    const plan = planSlidePaste(copied, {
      slide,
      assetIds: new Set(Object.keys(resolvedAssets)),
      chartIds,
      newId: newElementId,
    });
    if (plan.elements.length > 0) {
      const added = apply(
        plan.elements.map((element) => ({ type: "add_element", slideId: slide.id, element })),
      );
      if (!added) {
        return;
      }
      onSelectionChange(plan.elements.map((el) => el.id));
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
    if (selected.length > 0) {
      apply([{ type: "remove_elements", slideId: slide.id, elementIds: selection }]);
      onSelectionChange([]);
    }
  };

  const nudge = (dx: number, dy: number) => {
    const boxes = new Map(selected.map((el) => [el.id, moveBox(boxOf(el), dx, dy)]));
    const changed = [...boxes].map(([elementId, box]) => ({ elementId, ...roundBox(box) }));
    // A run of presses on the same objects is one undo step.
    apply([{ type: "set_geometry", slideId: slide.id, boxes: changed }], {
      mergeKey: `nudge:${slide.id}:${selection.join(",")}`,
    });
  };

  const growBy = (dw: number, dh: number) => {
    const changed = selected.map((el) => {
      const min = isLine(el) ? 0 : 1;
      const box = boxOf(el);
      return {
        elementId: el.id,
        ...roundBox({
          ...box,
          width: Math.max(min, box.width + dw),
          height: Math.max(min, box.height + dh),
        }),
      };
    });
    apply([{ type: "set_geometry", slideId: slide.id, boxes: changed }], {
      mergeKey: `size:${slide.id}:${selection.join(",")}`,
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) {
      return;
    }
    const mod = event.metaKey || event.ctrlKey;
    if (event.key === "Tab" && !mod && !event.altKey) {
      const order = slide.elements.map((el) => el.id);
      if (order.length === 0) {
        return;
      }
      const current = selection.length === 1 ? order.indexOf(selection[0]!) : -1;
      const next = event.shiftKey ? (current === -1 ? -1 : current - 1) : current + 1;
      if (next < 0 || next >= order.length) {
        // Past either end, Tab leaves the slide as usual.
        if (selection.length > 0) {
          onSelectionChange([]);
        }
        return;
      }
      event.preventDefault();
      onSelectionChange([order[next]!]);
      return;
    }
    if (event.key === "Escape" && selection.length > 0) {
      // Handled here, so the editor itself does not close.
      event.preventDefault();
      onSelectionChange([]);
      return;
    }
    if (mod && !event.altKey && event.key.toLowerCase() === "a") {
      event.preventDefault();
      onSelectionChange(slide.elements.map((el) => el.id));
      return;
    }
    if (!canEdit || selected.length === 0) {
      return;
    }
    if (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "d") {
      event.preventDefault();
      pasteElements(copySelection());
      return;
    }
    if (!mod && (event.key === "Delete" || event.key === "Backspace")) {
      event.preventDefault();
      removeSelection();
      return;
    }
    const arrows: Readonly<Record<string, readonly [number, number]>> = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    };
    const direction = arrows[event.key];
    if (direction === undefined || mod) {
      return;
    }
    event.preventDefault();
    const step = event.shiftKey ? 10 : 1;
    if (event.altKey) {
      // ⌥ with arrows resizes: right and down grow, left and up shrink.
      growBy(direction[0] * step, direction[1] * step);
    } else {
      nudge(direction[0] * step, direction[1] * step);
    }
  };

  const onCopy = (event: ClipboardEvent<HTMLDivElement>) => {
    const copied = copySelection();
    if (copied.length === 0) {
      return;
    }
    event.preventDefault();
    event.clipboardData.setData(studioSlidesClipboardType, serializeSlideClipboard(copied));
    event.clipboardData.setData("text/plain", slideClipboardText(copied));
  };

  const onCut = (event: ClipboardEvent<HTMLDivElement>) => {
    if (!canEdit) {
      return;
    }
    onCopy(event);
    removeSelection();
  };

  const onPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (!canEdit) {
      return;
    }
    const copied = parseSlideClipboard(event.clipboardData.getData(studioSlidesClipboardType));
    if (copied === null) {
      return;
    }
    event.preventDefault();
    pasteElements(copied);
  };

  // ---- Drawing ---------------------------------------------------------------

  const single = selected.length === 1 ? selected[0] : undefined;
  const frame: SlideBox | null =
    single !== undefined
      ? shownBox(single)
      : selected.length > 1
        ? { ...(boundsOfBoxes(selected.map(shownBox)) ?? shownBox(selected[0]!)), rotation: 0 }
        : null;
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
      aria-keyshortcuts="Tab Escape Meta+A Meta+D Delete"
      tabIndex={0}
      onPointerDown={onStagePointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(event) => endGesture(event, false)}
      onPointerCancel={(event) => endGesture(event, true)}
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

const handleCursor: Readonly<Record<SlideResizeHandle, string>> = {
  nw: "cursor-nwse-resize",
  se: "cursor-nwse-resize",
  ne: "cursor-nesw-resize",
  sw: "cursor-nesw-resize",
  n: "cursor-ns-resize",
  s: "cursor-ns-resize",
  e: "cursor-ew-resize",
  w: "cursor-ew-resize",
};

const handleLabel: Readonly<Record<SlideResizeHandle, string>> = {
  nw: "top left",
  n: "top",
  ne: "top right",
  e: "right",
  se: "bottom right",
  s: "bottom",
  sw: "bottom left",
  w: "left",
};

/** Where a handle sits on its frame, as fractions of its width and height. */
const handleSpot = (handle: SlideResizeHandle) => ({
  left: handle.includes("w") ? 0 : handle.includes("e") ? 1 : 0.5,
  top: handle.includes("n") ? 0 : handle.includes("s") ? 1 : 0.5,
});

/** Positions a turned box on screen, `pad` pixels out from its edges. */
const boxStyle = (box: SlideBox, scale: number, pad: number) => ({
  left: box.x * scale - pad,
  top: box.y * scale - pad,
  width: box.width * scale + pad * 2,
  height: box.height * scale + pad * 2,
  transform: box.rotation !== 0 ? `rotate(${box.rotation}deg)` : undefined,
});

/** The thin outline each object keeps when several are selected. */
function BoxOutline({ box, scale }: { readonly box: SlideBox; readonly scale: number }) {
  return (
    <div
      data-testid="slides-object-outline"
      className="absolute border border-foreground"
      style={boxStyle(box, scale, 0)}
    />
  );
}

function SelectionFrame({
  box,
  scale,
  handles,
  knob,
  interactive,
  onHandlePointerDown,
  onKnobPointerDown,
}: {
  readonly box: SlideBox;
  readonly scale: number;
  readonly handles: ReadonlyArray<SlideResizeHandle>;
  readonly knob: boolean;
  readonly interactive: boolean;
  readonly onHandlePointerDown: (
    event: PointerEvent<HTMLElement>,
    handle: SlideResizeHandle,
  ) => void;
  readonly onKnobPointerDown: (event: PointerEvent<HTMLElement>) => void;
}) {
  return (
    <div
      data-testid="slides-selection-frame"
      className="absolute border-[1.5px] border-foreground"
      style={boxStyle(box, scale, framePadPx)}
    >
      {interactive
        ? handles.map((handle) => {
            const spot = handleSpot(handle);
            return (
              // A 16 px target around each 8 px handle.
              <div
                key={handle}
                data-handle={handle}
                aria-label={`Resize from the ${handleLabel[handle]}`}
                onPointerDown={(event) => onHandlePointerDown(event, handle)}
                className={cn(
                  "pointer-events-auto absolute flex size-4 -translate-x-1/2 -translate-y-1/2 items-center justify-center",
                  handleCursor[handle],
                )}
                style={{ left: `${spot.left * 100}%`, top: `${spot.top * 100}%` }}
              >
                <span className="size-2 border-[1.5px] border-foreground bg-background" />
              </div>
            );
          })
        : null}
      {interactive && knob ? (
        <>
          <span className="absolute left-1/2 top-[-16px] h-[11px] w-[1.5px] -translate-x-1/2 bg-foreground" />
          <div
            data-handle="rotate"
            aria-label="Rotate"
            onPointerDown={onKnobPointerDown}
            className="pointer-events-auto absolute left-1/2 top-[-31px] flex size-5 -translate-x-1/2 cursor-grab items-center justify-center"
          >
            <span className="size-2.5 rounded-full border-[1.5px] border-foreground bg-background" />
          </div>
        </>
      ) : null}
    </div>
  );
}
