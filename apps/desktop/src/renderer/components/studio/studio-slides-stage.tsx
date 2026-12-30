import type { DocAgentChangedSlide } from "@zeke/shared/docAgentPlaces";
import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import {
  parseSlideClipboard,
  planSlidePaste,
  serializeSlideClipboard,
  slideClipboardText,
  studioSlidesClipboardType,
} from "@zeke/shared/studioSlidesClipboard";
import type { StudioSlidesCommand } from "@zeke/shared/studioSlidesCommands";
import { isOneGroup, selectionUnits, withWholeGroups } from "@zeke/shared/studioSlidesGroups";
import {
  boxContainsPoint,
  boxesStillAt,
  elementBox,
  elementsBottomUp,
  moveBox,
  moveSnapTargets,
  rectBetween,
  rectTouchesBox,
  screenToSlidePoint,
  selectionFrame,
  type SlideBox,
  slideCornerHandles,
  type SlidePoint,
  type SlideRect,
  type SlideResizeHandle,
  slideResizeHandles,
  studioSlideRect,
  withElementBox,
} from "@zeke/shared/studioSlidesGeometry";
import {
  type StudioSlide,
  type StudioSlideElement,
  studioSlideHeight,
  type StudioSlideResolvedAsset,
  type StudioSlidesDeck,
  type StudioSlideTextElement,
  type StudioSlideTheme,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import {
  type ClipboardEvent,
  type KeyboardEvent,
  memo,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { SlidesApplyOptions } from "../../lib/slidesSession.ts";
import { StudioSlideCanvas } from "./studio-slide-canvas.tsx";
import { pictureFiles } from "./studio-slides-insert-actions.ts";
import {
  arrangeCommand,
  arrangements,
  canGroup,
  groupCommand,
  grownBoxes,
  minFrameSize,
  setGeometryCommand,
  ungroupCommand,
} from "./studio-slides-object-actions.ts";
import {
  dragPreview,
  type Gesture,
  pressSelection,
  type ShownDrag,
} from "./studio-slides-gestures.ts";
import {
  BoxOutline,
  CommentSelectionFrame,
  EditFrame,
  GapMarker,
  SelectionFrame,
} from "./studio-slides-selection-frame.tsx";
import {
  selectedTextBox,
  type SlideTextShortcut,
  slideTextShortcut,
} from "./studio-slides-text-actions.ts";
import {
  type SlideTextControls,
  type SlideTextEditStart,
  type SlideTextRange,
  StudioSlidesTextEditor,
} from "./studio-slides-text-editor.tsx";
import type { DeckCollaborator } from "../../lib/deckPresence.ts";
import { cn } from "../../lib/utils.ts";
import type { SlideTextFormatState } from "../../lib/slideText.ts";
import { SlidesPresenceOverlay } from "./studio-slides-presence.tsx";
import { SlideChangesLayer } from "./studio-slides-changes.tsx";
import { type SlideCommentMarks, SlideCommentPinsLayer } from "./studio-slides-comment-pins.tsx";
import { type SlideCommentDraft, SlideCommentDraftLayer } from "./studio-slides-comment-draft.tsx";
import { studioSlideTableHasCell, studioSlideTableCellAt } from "@zeke/shared/studioSlidesTables";
import {
  type SlideTableCellEditing,
  StudioSlidesTableCellEditor,
} from "./studio-slides-table-editor.tsx";

/** "fit" sizes the slide to the space; a number is a zoom, where 1 is 1280 px wide. */
export type SlidesZoom = "fit" | number;

/** The text box being edited in place, and where its caret starts. */
export interface SlideTextEditing {
  readonly elementId: string;
  readonly start: SlideTextEditStart;
}

/** The text selected in the box being edited or read, by its box. */
export interface SlideBoxTextRange extends SlideTextRange {
  readonly elementId: string;
}

/**
 * A commenter's way into a text box (C18): opened to select text in, to
 * comment on, and never to type in.
 */
export interface SlideTextReading {
  /** The box open to read, and where its caret starts; `null` for none. */
  readonly reading: SlideTextEditing | null;
  readonly onReadingChange: (reading: SlideTextEditing | null) => void;
}

/** A new comment being written on this slide, and its box (`SlideCommentDraftBox`). */
export interface SlideStageCommentDraft {
  readonly draft: SlideCommentDraft;
  readonly box: ReactNode;
}

export interface StudioSlidesStageProps {
  readonly slide: StudioSlide;
  readonly slideNumber: number;
  readonly theme: StudioSlideTheme;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>;
  /** Every chart id a pasted chart may point to: the document's and the deck's inline ones. */
  readonly chartIds: ReadonlySet<string>;
  /** Every image a pasted object may show: the deck's own. */
  readonly pictureIds: ReadonlySet<string>;
  readonly canEdit: boolean;
  /**
   * Editing stops only because the window is too narrow, where an edit
   * still saves: a move, resize or turn running then is kept as it is,
   * never put back (#455). Otherwise, as for a role lowered, it is.
   */
  readonly keepDragWhenLocked?: boolean;
  /** Whether objects can be selected at all: not for a Space deck's viewer (C17). */
  readonly selectable?: boolean;
  readonly zoom: SlidesZoom;
  /** The selected objects' ids, whole groups only; the editor keeps them, for its Format panel. */
  readonly selection: ReadonlyArray<string>;
  /** Sets the chosen objects: whole groups on this slide, or copies just added. */
  readonly onChosenChange: (ids: ReadonlyArray<string>) => void;
  /** Applies one gesture's commands as one undo step; false if refused. */
  readonly apply: (
    commands: ReadonlyArray<StudioSlidesCommand>,
    options?: SlidesApplyOptions,
  ) => boolean;
  /** The session's deck as it is now, which may be newer than the last render's. */
  readonly readDeck: () => StudioSlidesDeck;
  readonly onNotice: (message: string) => void;
  readonly editing: SlideTextEditing | null;
  readonly onEditingChange: (editing: SlideTextEditing | null) => void;
  /** The format of the text the toolbar acts on while a box is edited. */
  readonly onTextFormatChange: (state: SlideTextFormatState) => void;
  readonly onTextControls: (controls: SlideTextControls | null) => void;
  /** A text shortcut, on the selected box or the text being edited in it. */
  readonly onTextShortcut: (shortcut: SlideTextShortcut) => void;
  /** Pictures pasted from outside the deck, such as a screenshot. */
  readonly onPastePictures: (files: ReadonlyArray<File>) => void;
  /** The table cell being typed in; the editor keeps it, for its Format panel. */
  readonly tableCell: SlideTableCellEditing | null;
  readonly onTableCellChange: (cell: SlideTableCellEditing | null) => void;
  /** The others on this slide in a shared deck, drawn over it; none in Studio. */
  readonly presence?: ReadonlyArray<DeckCollaborator>;
  /** The caret in the text box being typed in, for the others in a shared deck. */
  readonly onTextCaret?: (objectId: string, anchor: number, head: number) => void;
  /** A Space deck's comment pins and underlines on this slide; none in Studio or for a viewer. */
  readonly comments?: SlideCommentMarks;
  /** What an agent changed on this slide, while someone looks at it. */
  readonly changes?: DocAgentChangedSlide | undefined;
  /**
   * A commenter's text boxes, to select text in (double-click or Enter);
   * none for an editor or a viewer. With it, the selection is a thin
   * outline with no handles (C18).
   */
  readonly textReading?: SlideTextReading;
  /** The text selected in the box being edited or read, as it changes. */
  readonly onTextRange?: (range: SlideBoxTextRange) => void;
  /** A new comment being written on this slide; none in Studio or for a viewer. */
  readonly commentDraft?: SlideStageCommentDraft | null;
}

/** Screen pixels a press may wander before it counts as a drag. */
const dragThresholdPx = 3;
/** Screen pixels within which a moved object snaps to a guide. */
const snapThresholdPx = 4;
/** Screen pixels around a thin object that still pick it. */
const hitSlopPx = 4;

const newElementId = (): string => `el-${crypto.randomUUID()}`;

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
      // Runs join as written; paragraphs with a space.
      const words = el.paragraphs
        .map((p) => p.runs.map((run) => run.text).join(""))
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
  pictureIds,
  canEdit,
  keepDragWhenLocked = false,
  selectable = true,
  zoom,
  selection,
  onChosenChange,
  apply,
  readDeck,
  onNotice,
  editing,
  onEditingChange,
  onTextFormatChange,
  onTextControls,
  onTextShortcut,
  onPastePictures,
  tableCell,
  onTableCellChange,
  presence,
  onTextCaret,
  comments,
  changes,
  textReading,
  onTextRange,
  commentDraft,
}: StudioSlidesStageProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  // The table cell a press began on: a click there, not a drag, types in it.
  const pressedCellRef = useRef<SlideTableCellEditing | null>(null);
  // Whatever picks objects, it picks every member of their groups.
  const select = (ids: ReadonlyArray<string>) =>
    onChosenChange(withWholeGroups(slide.elements, ids));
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
  const editedElement = editing === null ? undefined : elementsById.get(editing.elementId);
  const edited = canEdit && editedElement?.kind === "text" ? editedElement : null;
  const editedId = edited?.id;
  // A commenter's box open to select text in: only while they may not edit.
  const reading = canEdit ? null : (textReading?.reading ?? null);
  const readElement = reading === null ? undefined : elementsById.get(reading.elementId);
  const read = readElement?.kind === "text" ? readElement : null;
  const textBox = edited ?? read;
  const textBoxId = textBox?.id;
  const onTextBoxRange = useMemo(
    () =>
      onTextRange === undefined || textBoxId === undefined
        ? undefined
        : (range: SlideTextRange) => onTextRange({ elementId: textBoxId, ...range }),
    [onTextRange, textBoxId],
  );
  const onEditedCaret = useMemo(
    () =>
      onTextCaret === undefined || editedId === undefined
        ? undefined
        : (anchor: number, head: number) => onTextCaret(editedId, anchor, head),
    [onTextCaret, editedId],
  );
  const cellTable = tableCell === null ? undefined : elementsById.get(tableCell.elementId);
  const editedTable =
    canEdit &&
    tableCell !== null &&
    cellTable?.kind === "table" &&
    studioSlideTableHasCell(cellTable, tableCell)
      ? cellTable
      : null;
  // In drawing order, so copies overlap as the originals do.
  const selected = useMemo(() => {
    const ids = new Set(selectable ? selection : []);
    return elementsBottomUp(slide.elements).filter((el) => ids.has(el.id));
  }, [selectable, selection, slide.elements]);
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
    // A press anywhere but the text being edited or read ends it.
    if (editing !== null) {
      onEditingChange(null);
    }
    if (reading !== null) {
      textReading?.onReadingChange(null);
    }
    const point = toSlide(event);
    // A read-only deck still selects, so objects can be copied out of it; a viewer's never does.
    if (!selectable || event.button !== 0 || point === null) {
      return;
    }
    const hit = objectAt(point);
    const cell =
      canEdit && !event.shiftKey && hit?.kind === "table"
        ? studioSlideTableCellAt(hit, point)
        : null;
    pressedCellRef.current =
      hit !== undefined && cell !== null ? { elementId: hit.id, ...cell } : null;
    if (tableCell !== null && hit?.id !== tableCell.elementId) {
      onTableCellChange(null);
    }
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
      withWholeGroups(slide.elements, [hit.id]),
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
      minSize: minFrameSize(selected),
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
    const startBoxes = boxesOf(selectedIds);
    const frame = selectionFrame([...startBoxes.values()]);
    if (frame === null) {
      return;
    }
    begin(event, {
      kind: "rotate",
      pointerId: event.pointerId,
      start: point,
      startBoxes,
      frame,
    });
  };

  /** The topmost object under a point. */
  const objectAt = (point: SlidePoint) =>
    elementsBottomUp(slide.elements)
      .toReversed()
      .find((el) => boxContainsPoint(elementBox(el), point, hitSlopPx / liveScale()));

  const onDoubleClick = (event: MouseEvent<HTMLDivElement>) => {
    const point = toSlide(event);
    const hit = point === null ? undefined : objectAt(point);
    if (hit?.kind !== "text") {
      return;
    }
    const start = { kind: "point", clientX: event.clientX, clientY: event.clientY } as const;
    if (canEdit) {
      onEditingChange({ elementId: hit.id, start });
    } else if (selectable && textReading !== undefined) {
      textReading.onReadingChange({ elementId: hit.id, start });
    }
  };

  /** Escape from a table cell: the table stays selected and the slide has the keys. */
  const endTableEditing = () => {
    if (tableCell !== null) {
      select([tableCell.elementId]);
    }
    onTableCellChange(null);
    stageRef.current?.focus({ preventScroll: true });
  };

  /** Escape from the text: the box is selected again and the slide has the keys. */
  const endEditing = () => {
    if (editing !== null) {
      select([editing.elementId]);
    }
    onEditingChange(null);
    stageRef.current?.focus({ preventScroll: true });
  };

  /** Escape from text being read, as from text being edited. */
  const endReading = () => {
    if (reading !== null) {
      select([reading.elementId]);
    }
    textReading?.onReadingChange(null);
    stageRef.current?.focus({ preventScroll: true });
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    let gesture = gestureRef.current;
    const point = toSlide(event);
    if (gesture === null || gesture.pointerId !== event.pointerId || point === null) {
      return;
    }
    // Editing ended mid-gesture (a role lowered): a move, resize or turn stops unsaved.
    if (!canEdit && gesture.kind !== "marquee" && gesture.kind !== "press") {
      cancelGesture();
      return;
    }
    if (gesture.kind === "marquee") {
      const rect = rectBetween(gesture.start, point);
      setMarquee(rect);
      const touched = slide.elements
        .filter((el) => rectTouchesBox(rect, elementBox(el)))
        .map((el) => el.id);
      select([...gesture.base, ...touched]);
      return;
    }
    if (gesture.kind === "press") {
      const travelled = Math.hypot(
        event.clientX - gesture.startScreen.x,
        event.clientY - gesture.startScreen.y,
      );
      if (travelled < dragThresholdPx || !gesture.movable || !canEdit) {
        return;
      }
      const { startBoxes } = gesture;
      // A drag moves the table; it does not type in it.
      pressedCellRef.current = null;
      if (tableCell !== null) {
        onTableCellChange(null);
      }
      const still = slide.elements.filter((el) => !startBoxes.has(el.id)).map(elementBox);
      gesture = {
        kind: "move",
        pointerId: gesture.pointerId,
        start: gesture.start,
        startBoxes,
        targets: moveSnapTargets(still, studioSlideRect),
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
    if (cancelled || (!canEdit && gesture.kind !== "marquee" && gesture.kind !== "press")) {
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
      if (pressedCellRef.current !== null) {
        onTableCellChange(pressedCellRef.current);
      }
      return;
    }
    if (gesture.kind === "marquee" || boxes === null) {
      return;
    }
    keepDrag(gesture.startBoxes, boxes);
  };

  /** Saves where a drag left its objects, unless something else moved them meanwhile. */
  const keepDrag = (
    startBoxes: ReadonlyMap<string, SlideBox>,
    boxes: ReadonlyMap<string, SlideBox>,
  ) => {
    if (boxesStillAt(startBoxes, boxesOf([...startBoxes.keys()]))) {
      commitBoxes(boxes);
    } else {
      onNotice(
        startBoxes.size === 1
          ? "This object changed while you were dragging, so your change was not kept."
          : "These objects changed while you were dragging, so your change was not kept.",
      );
    }
  };

  // Read by the effect below at the render that locked editing.
  const keepLockedDrag = useRef(() => {});
  useLayoutEffect(() => {
    keepLockedDrag.current = () => {
      const gesture = gestureRef.current;
      if (gesture === null || gesture.kind === "marquee" || gesture.kind === "press") {
        return;
      }
      const boxes = dragRef.current?.boxes ?? null;
      gestureRef.current = null;
      setDrag(null);
      if (boxes !== null) {
        keepDrag(gesture.startBoxes, boxes);
      }
    };
  });
  // Before any later pointer event, which would otherwise put the drag back.
  useLayoutEffect(() => {
    if (!canEdit && keepDragWhenLocked) {
      keepLockedDrag.current();
    }
  }, [canEdit, keepDragWhenLocked]);

  // ---- Keyboard and clipboard ------------------------------------------------

  const pasteElements = (copied: ReadonlyArray<StudioSlideElement>) => {
    const plan = planSlidePaste(copied, {
      slide,
      assetIds: pictureIds,
      chartIds,
      newId: newElementId,
    });
    if (
      plan.elements.length > 0 &&
      apply(plan.elements.map((element) => ({ type: "add_element", slideId: slide.id, element })))
    ) {
      // The copies are not on this render's slide yet, and a paste always
      // holds whole groups, so they are chosen as they are.
      onChosenChange(plan.elements.map((el) => el.id));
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
    commitBoxes(grownBoxes(selected, dw, dh), {
      mergeKey: `size:${slide.id}:${selectedIds.join(",")}`,
    });

  const stepThroughObjects = (event: KeyboardEvent<HTMLDivElement>) => {
    // Each object on its own, or each group as one, in list order.
    const units = selectionUnits(slide.elements);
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

  /** Enter edits the selected text box; the text shortcuts format all of it. True when the key was one of them. */
  const textKey = (event: KeyboardEvent<HTMLDivElement>, box: StudioSlideTextElement): boolean => {
    const plainKey = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
    if (event.key === "Enter" && plainKey) {
      onEditingChange({ elementId: box.id, start: { kind: "end" } });
      return true;
    }
    const shortcut = slideTextShortcut(event);
    if (shortcut === null) {
      return false;
    }
    onTextShortcut(shortcut);
    return true;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) {
      return;
    }
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    if (!selectable) {
      return;
    }
    if (event.key === "Tab" && !mod && !event.altKey) {
      stepThroughObjects(event);
      return;
    }
    if (event.key === "Escape" && selectedIds.length > 0) {
      event.preventDefault();
      select([]);
      return;
    }
    if (mod && !event.altKey && key === "a") {
      event.preventDefault();
      select(slide.elements.map((el) => el.id));
      return;
    }
    const plainKey = !mod && !event.altKey && !event.shiftKey;
    if (!canEdit && textReading !== undefined && event.key === "Enter" && plainKey) {
      // A commenter's Enter opens the selected text box to select text in, never to type.
      const box = selectedTextBox(selected);
      if (box !== null) {
        event.preventDefault();
        textReading.onReadingChange({ elementId: box.id, start: { kind: "end" } });
      }
      return;
    }
    if (!canEdit || selectedIds.length === 0) {
      return;
    }
    const selectedBox = selectedTextBox(selected);
    if (selectedBox !== null && textKey(event, selectedBox)) {
      event.preventDefault();
      return;
    }
    const onlyTable = selected.length === 1 && selected[0]?.kind === "table" ? selected[0] : null;
    if (event.key === "Enter" && plainKey && onlyTable !== null) {
      // Enter types in the table's first cell, as it does in a text box.
      event.preventDefault();
      onTableCellChange({ elementId: onlyTable.id, row: 0, column: 0 });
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
    // Copying text in the box being edited is the text's own.
    if (event.target !== event.currentTarget || selected.length === 0) {
      return;
    }
    event.preventDefault();
    event.clipboardData.setData(studioSlidesClipboardType, serializeSlideClipboard(selected));
    event.clipboardData.setData("text/plain", slideClipboardText(selected));
  };

  const onCut = (event: ClipboardEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget && canEdit) {
      onCopy(event);
      removeSelection();
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || !canEdit) {
      return;
    }
    const copied = parseSlideClipboard(event.clipboardData.getData(studioSlidesClipboardType));
    if (copied !== null) {
      event.preventDefault();
      pasteElements(copied);
      return;
    }
    const pictures = pictureFiles(event.clipboardData.files);
    if (pictures.length > 0) {
      event.preventDefault();
      onPastePictures(pictures);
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
      aria-keyshortcuts="Tab Shift+Tab Escape Meta+A Meta+D Delete ArrowLeft ArrowRight ArrowUp ArrowDown Meta+] Meta+[ Meta+G Shift+Meta+G Enter T L"
      tabIndex={0}
      onPointerDown={onStagePointerDown}
      onDoubleClick={onDoubleClick}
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
      className={cn(
        "relative m-auto aspect-video shrink-0 touch-none shadow-slide outline-none",
        // What is selected shows where the keys go; the whole slide only while nothing is.
        selected.length === 0 && "focus-visible:ring-2 focus-visible:ring-ring",
      )}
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
        editingTextId={textBox?.id ?? null}
        editingCell={editedTable !== null ? tableCell : null}
        emptyTextHints={canEdit}
      />
      {textBox !== null ? (
        // In slide units, scaled with the slide, so the text matches it at any zoom.
        <div
          className="pointer-events-none absolute left-0 top-0 origin-top-left"
          style={{
            width: studioSlideWidth,
            height: studioSlideHeight,
            transform: `scale(${scale})`,
          }}
        >
          <StudioSlidesTextEditor
            // A box read is never the same editor as one typed in.
            key={`${textBox.id} ${edited === null ? "read" : "edit"}`}
            element={textBox}
            slideId={slide.id}
            theme={theme}
            start={(edited === null ? reading?.start : editing?.start) ?? { kind: "end" }}
            apply={apply}
            readDeck={readDeck}
            onFormatChange={onTextFormatChange}
            onControls={onTextControls}
            onEnd={edited === null ? endReading : endEditing}
            onShortcut={onTextShortcut}
            readOnly={edited === null}
            {...(onEditedCaret === undefined || edited === null ? {} : { onCaret: onEditedCaret })}
            {...(onTextBoxRange === undefined ? {} : { onRange: onTextBoxRange })}
          />
        </div>
      ) : null}
      {editedTable !== null && tableCell !== null ? (
        // In slide units, scaled with the slide, as the text editor is.
        <div
          className="pointer-events-none absolute left-0 top-0 origin-top-left"
          style={{
            width: studioSlideWidth,
            height: studioSlideHeight,
            transform: `scale(${scale})`,
          }}
        >
          <StudioSlidesTableCellEditor
            table={editedTable}
            cell={tableCell}
            slideId={slide.id}
            theme={theme}
            scale={scale}
            apply={apply}
            onMove={(cell) => onTableCellChange({ elementId: editedTable.id, ...cell })}
            onEnd={endTableEditing}
          />
        </div>
      ) : null}
      {changes === undefined || changes.objects.length === 0 ? null : (
        <SlideChangesLayer objects={changes.objects} slide={slide} theme={theme} scale={scale} />
      )}
      {comments === undefined ? null : (
        // Under the selection's frame, so a pin on an object's corner never hides its handle.
        <SlideCommentPinsLayer
          marks={comments}
          slideId={slide.id}
          elements={slide.elements}
          scale={scale}
        />
      )}
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-visible">
        {presence === undefined || presence.length === 0 ? null : (
          <SlidesPresenceOverlay collaborators={presence} elements={slide.elements} scale={scale} />
        )}
        {selected.length > 1
          ? selected.map((el) => <BoxOutline key={el.id} box={shownBox(el)} scale={scale} />)
          : null}
        {textBox !== null ? (
          <EditFrame box={elementBox(textBox)} scale={scale} />
        ) : frame !== null && !canEdit && textReading !== undefined ? (
          <CommentSelectionFrame box={frame} scale={scale} />
        ) : frame !== null ? (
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
            className="absolute border border-dashed border-slide-selection/70 shadow-slide-selection"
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
            className="absolute top-0 h-full w-px bg-slide-selection shadow-slide-selection"
            style={{ left: x * scale }}
          />
        ))}
        {(drag?.guides.y ?? []).map((y) => (
          <div
            key={`y${y}`}
            data-testid="slides-guide"
            className="absolute left-0 h-px w-full bg-slide-selection shadow-slide-selection"
            style={{ top: y * scale }}
          />
        ))}
        {(drag?.gaps ?? []).map((gap) => (
          <GapMarker key={`${gap.axis}${gap.from}${gap.at}`} gap={gap} scale={scale} />
        ))}
        {marquee !== null ? (
          <div
            data-testid="slides-marquee"
            className="absolute border border-slide-selection bg-slide-selection/10 shadow-slide-selection"
            style={{
              left: marquee.x * scale,
              top: marquee.y * scale,
              width: marquee.width * scale,
              height: marquee.height * scale,
            }}
          />
        ) : null}
      </div>
      {commentDraft === undefined || commentDraft === null ? null : (
        <SlideCommentDraftLayer draft={commentDraft.draft} elements={slide.elements} scale={scale}>
          {commentDraft.box}
        </SlideCommentDraftLayer>
      )}
      <span role="status" className="sr-only">
        {announcement}
      </span>
    </div>
  );
});
