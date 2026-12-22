import { packWhiteboardPoints, simplifyWhiteboardStroke } from "@zeke/doc-format/whiteboardEditing";
import {
  type WhiteboardArrow,
  type WhiteboardArrowEnd,
  type WhiteboardBox,
  type WhiteboardColor,
  type WhiteboardItem,
  whiteboardMaxCoordinate,
  whiteboardMaxFontSize,
  whiteboardMaxPenPoints,
  whiteboardMaxSize,
  whiteboardMinFontSize,
  type WhiteboardPenPoint,
  type WhiteboardPoint,
  type WhiteboardShape,
} from "@zeke/shared/whiteboard";
import type { BoardEdits } from "./boardEdits.ts";
import type { BoardModel } from "./boardModel.ts";
import { type Bounds, boundsAround, boundsOfBox, boxBetween, clamp } from "./geometry.ts";
import { itemAt, itemsTouching, takesArrows } from "./hitTesting.ts";
import { StrokeRecorder } from "./penStroke.ts";
import { withFrameContents } from "./placement.ts";
import type { BoardTool } from "./tools.ts";
import { newItemSizes } from "./tools.ts";
import { type BoardView, pannedBy, toBoard } from "./view.ts";

/**
 * What a press, a move and a release on the board mean, one state machine
 * per gesture, without the DOM. A gesture in progress lives here and in
 * what it `shows`; it writes to the document once, when it ends.
 */

/** A pointer, in screen pixels from the corner of the board. */
export interface PointerInput {
  readonly x: number;
  readonly y: number;
  readonly shift: boolean;
  readonly alt: boolean;
  /** A finger, which covers what it points at: more around it counts as hit. */
  readonly isFinger?: boolean;
  /** How hard a pen presses, 0 to 1; `null` for a mouse, which cannot tell. */
  readonly pressure: number | null;
  /** The places passed since the last event, oldest first, this one included. */
  readonly passed?: ReadonlyArray<{
    readonly x: number;
    readonly y: number;
    readonly pressure: number | null;
  }>;
}

/** What a gesture in progress puts on the board before it is written. */
export interface GesturePreview {
  readonly move?: {
    readonly ids: ReadonlySet<string>;
    readonly dx: number;
    readonly dy: number;
    readonly raise: boolean;
    /** The items stay, and copies are carried. */
    readonly copies: boolean;
  };
  readonly box?: {
    readonly id: string;
    readonly box: WhiteboardBox;
    readonly fontSize?: number;
  };
  /** An arrow whose end is being dragged. */
  readonly arrow?: WhiteboardArrow;
  readonly newArrow?: { readonly from: WhiteboardArrowEnd; readonly to: WhiteboardArrowEnd };
  readonly newBox?: { readonly box: WhiteboardBox; readonly shape: WhiteboardShape };
  readonly stroke?: {
    readonly points: ReadonlyArray<WhiteboardPenPoint>;
    readonly color: WhiteboardColor;
    readonly width: number;
  };
  readonly marquee?: Bounds;
  /** The item an arrow would hold on to. */
  readonly target?: string;
}

/** What gestures may do to the board and the window. */
export interface GestureBoard {
  readonly model: BoardModel;
  readonly edits: BoardEdits;
  readonly view: () => BoardView;
  readonly setView: (view: BoardView) => void;
  readonly selected: () => ReadonlySet<string>;
  readonly select: (ids: Iterable<string>) => void;
  readonly setTool: (tool: BoardTool) => void;
  readonly editText: (id: string, options?: { readonly isNew?: boolean }) => void;
  readonly duplicate: (ids: Iterable<string>, dx: number, dy: number) => void;
}

export interface Gesture {
  readonly kind: "pan" | "marquee" | "move" | "resize" | "arrow" | "box" | "pen";
  /** Whether it ends in an edit: then it is dropped when the person may no longer edit. */
  readonly writes: boolean;
  /** Whether the others see it as it goes, so its end must reach them too. */
  readonly isLive: boolean;
  readonly preview: GesturePreview;
  readonly move: (input: PointerInput) => void;
  readonly end: (input: PointerInput) => void;
}

const nothing: GesturePreview = {};

/** A press that moves less than this is a click, in screen pixels. */
const dragThreshold = 3;
const drawnThreshold = 12;

const distance = (a: { x: number; y: number }, b: { x: number; y: number }) =>
  Math.hypot(a.x - b.x, a.y - b.y);

export class PanGesture implements Gesture {
  readonly kind = "pan";
  readonly writes = false;
  readonly isLive = false;
  readonly preview = nothing;
  readonly #board: GestureBoard;
  #last: { readonly x: number; readonly y: number };

  constructor(board: GestureBoard, start: PointerInput) {
    this.#board = board;
    this.#last = start;
  }

  move(input: PointerInput): void {
    const { x, y } = this.#last;
    this.#last = input;
    this.#board.setView(pannedBy(this.#board.view(), x - input.x, y - input.y));
  }

  end(input: PointerInput): void {
    this.move(input);
  }
}

export class MarqueeGesture implements Gesture {
  readonly kind = "marquee";
  readonly writes = false;
  readonly isLive = false;
  preview: GesturePreview = nothing;
  readonly #board: GestureBoard;
  readonly #start: WhiteboardPoint;
  readonly #kept: ReadonlySet<string>;

  constructor(board: GestureBoard, start: PointerInput) {
    this.#board = board;
    this.#start = toBoard(board.view(), [start.x, start.y]);
    this.#kept = start.shift ? new Set(board.selected()) : new Set();
    if (!start.shift) board.select([]);
  }

  move(input: PointerInput): void {
    const marquee = boundsOfBox(
      boxBetween(this.#start, toBoard(this.#board.view(), [input.x, input.y])),
    );
    this.preview = { marquee };
    this.#board.select([...this.#kept, ...itemsTouching(this.#board.model, marquee)]);
  }

  end(): void {
    this.preview = nothing;
  }
}

/** `dx` and `dy`, cut so that nothing of `moved` leaves the board. */
const keptOnBoard = (moved: Bounds | null, dx: number, dy: number): readonly [number, number] => {
  if (moved === null) return [dx, dy];
  const max = whiteboardMaxCoordinate;
  return [
    clamp(dx, Math.min(0, -max - moved.left), Math.max(0, max - moved.right)),
    clamp(dy, Math.min(0, -max - moved.top), Math.max(0, max - moved.bottom)),
  ];
};

export class MoveGesture implements Gesture {
  readonly kind = "move";
  readonly writes = true;
  readonly isLive = true;
  preview: GesturePreview = nothing;
  readonly #board: GestureBoard;
  readonly #start: PointerInput;
  readonly #from: WhiteboardPoint;
  readonly #pressed: string;
  /** What moves: the selection and what lies in its frames. */
  readonly #ids: ReadonlySet<string>;
  /** What comes to the front: only what was grabbed, and never a frame, which would cover the rest. */
  readonly #raised: ReadonlyArray<string>;
  readonly #bounds: Bounds | null;

  constructor(board: GestureBoard, start: PointerInput, pressed: string) {
    this.#board = board;
    this.#start = start;
    this.#from = toBoard(board.view(), [start.x, start.y]);
    this.#pressed = pressed;
    const { model } = board;
    const grabbed = [...board.selected()];
    this.#ids = withFrameContents(model, grabbed);
    const hasFrame = grabbed.some((id) => model.item(id)?.type === "frame");
    this.#raised = hasFrame ? [] : grabbed;
    this.#bounds = model.boundsOf(this.#ids);
  }

  move(input: PointerInput): void {
    if (this.preview.move === undefined && distance(input, this.#start) < dragThreshold) return;
    const [x, y] = toBoard(this.#board.view(), [input.x, input.y]);
    const [dx, dy] = keptOnBoard(this.#bounds, x - this.#from[0], y - this.#from[1]);
    this.preview = {
      move: {
        ids: this.#ids,
        dx,
        dy,
        raise: this.#raised.length > 0,
        copies: this.#start.alt,
      },
    };
  }

  end(input: PointerInput): void {
    this.move(input);
    const { move } = this.preview;
    this.preview = nothing;
    if (move === undefined) {
      if (!input.shift) this.#board.select([this.#pressed]);
      return;
    }
    if (move.dx === 0 && move.dy === 0) return;
    if (move.copies) this.#board.duplicate(this.#ids, move.dx, move.dy);
    else this.#board.edits.move(this.#ids, move.dx, move.dy, this.#raised);
  }
}

/** Moves the selection by the arrow keys: written once, when they come to rest. */
export class NudgeGesture implements Gesture {
  readonly kind = "move";
  readonly writes = true;
  readonly isLive = true;
  preview: GesturePreview = nothing;
  readonly #board: GestureBoard;
  readonly #ids: ReadonlySet<string>;
  readonly #bounds: Bounds | null;

  constructor(board: GestureBoard) {
    this.#board = board;
    this.#ids = withFrameContents(board.model, board.selected());
    this.#bounds = board.model.boundsOf(this.#ids);
  }

  nudge(x: number, y: number): void {
    const { dx = 0, dy = 0 } = this.preview.move ?? {};
    const [nextX, nextY] = keptOnBoard(this.#bounds, dx + x, dy + y);
    this.preview = {
      move: { ids: this.#ids, dx: nextX, dy: nextY, raise: false, copies: false },
    };
  }

  move(): void {}

  end(): void {
    const { move } = this.preview;
    this.preview = nothing;
    if (move !== undefined) this.#board.edits.move(this.#ids, move.dx, move.dy, []);
  }
}

export type Corner = "nw" | "ne" | "sw" | "se";

type BoxedItem = Exclude<WhiteboardItem, WhiteboardArrow>;

const smallestSide = (item: BoxedItem): number => {
  switch (item.type) {
    case "frame":
      return 96;
    case "sticky":
    case "shape":
    case "card":
      return 48;
    default:
      return 8;
  }
};

/** Whether a corner drags both sides by the same share. Shift turns it around, except where it would distort. */
const keepsShape = (item: BoxedItem, shift: boolean): boolean => {
  if (item.type === "picture" || item.type === "text") return true;
  return item.type === "sticky" ? !shift : shift || item.type === "pen";
};

/** The box of `item` with `corner` dragged to `to`, the opposite corner staying. */
export const resizedBox = (
  item: BoxedItem,
  corner: Corner,
  to: WhiteboardPoint,
  shift: boolean,
): WhiteboardBox => {
  const [x, y, width, height] = item.box;
  const isLeft = corner.endsWith("w");
  const isTop = corner.startsWith("n");
  const smallest = smallestSide(item);
  let nextWidth = clamp(isLeft ? x + width - to[0] : to[0] - x, smallest, whiteboardMaxSize);
  let nextHeight = clamp(isTop ? y + height - to[1] : to[1] - y, smallest, whiteboardMaxSize);
  if (keepsShape(item, shift) && (width > 0 || height > 0)) {
    let scale = Math.max(
      width === 0 ? 0 : nextWidth / width,
      height === 0 ? 0 : nextHeight / height,
    );
    scale = Math.min(scale, whiteboardMaxSize / Math.max(width, height));
    if (item.type === "text") {
      scale = clamp(
        scale,
        whiteboardMinFontSize / item.fontSize,
        whiteboardMaxFontSize / item.fontSize,
      );
    }
    nextWidth = width * scale;
    nextHeight = height * scale;
  }
  return [
    isLeft ? x + width - nextWidth : x,
    isTop ? y + height - nextHeight : y,
    nextWidth,
    nextHeight,
  ];
};

export class ResizeGesture implements Gesture {
  readonly kind = "resize";
  readonly writes = true;
  readonly isLive = false;
  preview: GesturePreview = nothing;
  readonly #board: GestureBoard;
  readonly #start: PointerInput;
  readonly #item: BoxedItem;
  readonly #corner: Corner;
  /** From the pointer to the corner it took hold of, so the corner does not jump to it. */
  readonly #hold: WhiteboardPoint;

  constructor(board: GestureBoard, start: PointerInput, item: BoxedItem, corner: Corner) {
    this.#board = board;
    this.#start = start;
    this.#item = item;
    this.#corner = corner;
    const [x, y] = toBoard(board.view(), [start.x, start.y]);
    const bounds = boundsOfBox(item.box);
    this.#hold = [
      (corner.endsWith("w") ? bounds.left : bounds.right) - x,
      (corner.startsWith("n") ? bounds.top : bounds.bottom) - y,
    ];
  }

  move(input: PointerInput): void {
    if (this.preview.box === undefined && distance(input, this.#start) < 1) return;
    const [x, y] = toBoard(this.#board.view(), [input.x, input.y]);
    const item = this.#item;
    const to: WhiteboardPoint = [x + this.#hold[0], y + this.#hold[1]];
    const box = resizedBox(item, this.#corner, to, input.shift);
    this.preview = {
      box: {
        id: item.id,
        box,
        ...(item.type === "text"
          ? { fontSize: item.fontSize * (box[2] / (item.box[2] || 1)) }
          : {}),
      },
    };
  }

  end(input: PointerInput): void {
    this.move(input);
    const { box } = this.preview;
    this.preview = nothing;
    if (box !== undefined) this.#board.edits.setBox(box.id, box.box, box.fontSize);
  }
}

/** Draws a new arrow, or drags one end of an old one. */
export class ArrowGesture implements Gesture {
  readonly kind = "arrow";
  readonly writes = true;
  readonly isLive = false;
  preview: GesturePreview = nothing;
  readonly #board: GestureBoard;
  readonly #start: PointerInput;
  readonly #from: WhiteboardArrowEnd;
  readonly #old: { readonly arrow: WhiteboardArrow; readonly end: "from" | "to" } | null;

  constructor(
    board: GestureBoard,
    start: PointerInput,
    old: { readonly arrow: WhiteboardArrow; readonly end: "from" | "to" } | null = null,
  ) {
    this.#board = board;
    this.#start = start;
    this.#old = old;
    this.#from = this.#endAt(start, null);
  }

  /** An end where the pointer is: at the item there, unless `other` already is. */
  #endAt(input: PointerInput, other: string | null): WhiteboardArrowEnd {
    const view = this.#board.view();
    const at = toBoard(view, [input.x, input.y]);
    const target = itemAt(this.#board.model, at, view.zoom, takesArrows)?.id ?? null;
    return { itemId: target === other ? null : target, at };
  }

  move(input: PointerInput): void {
    if (this.#old !== null) {
      const { arrow, end } = this.#old;
      const moved = this.#endAt(input, arrow[end === "from" ? "to" : "from"].itemId);
      this.preview = {
        arrow: { ...arrow, [end]: moved },
        ...(moved.itemId === null ? {} : { target: moved.itemId }),
      };
      return;
    }
    const to = this.#endAt(input, this.#from.itemId);
    this.preview = {
      newArrow: { from: this.#from, to },
      ...(to.itemId === null ? {} : { target: to.itemId }),
    };
  }

  end(input: PointerInput): void {
    this.move(input);
    const { arrow, newArrow } = this.preview;
    this.preview = nothing;
    const { edits } = this.#board;
    if (arrow !== undefined && this.#old !== null) {
      if (distance(input, this.#start) >= 1) {
        edits.setArrowEnd(arrow.id, this.#old.end, arrow[this.#old.end]);
      }
      return;
    }
    if (newArrow === undefined) return;
    if (newArrow.to.itemId === null && distance(input, this.#start) < drawnThreshold) return;
    const ids = edits.add([{ type: "arrow", color: "ink", ...newArrow }]);
    if (ids === null) return;
    this.#board.setTool("select");
    this.#board.select(ids);
  }
}

/** Draws the box of a new shape or frame. */
export class BoxGesture implements Gesture {
  readonly kind = "box";
  readonly writes = true;
  readonly isLive = false;
  preview: GesturePreview = nothing;
  readonly #board: GestureBoard;
  readonly #start: PointerInput;
  readonly #from: WhiteboardPoint;
  /** The shape to add; `null` for a frame. */
  readonly #shape: WhiteboardShape | null;

  constructor(board: GestureBoard, start: PointerInput, shape: WhiteboardShape | null) {
    this.#board = board;
    this.#start = start;
    this.#from = toBoard(board.view(), [start.x, start.y]);
    this.#shape = shape;
  }

  move(input: PointerInput): void {
    const [x, y] = toBoard(this.#board.view(), [input.x, input.y]);
    let dx = clamp(x - this.#from[0], -whiteboardMaxSize, whiteboardMaxSize);
    let dy = clamp(y - this.#from[1], -whiteboardMaxSize, whiteboardMaxSize);
    if (input.shift) {
      const side = Math.max(Math.abs(dx), Math.abs(dy));
      dx = dx < 0 ? -side : side;
      dy = dy < 0 ? -side : side;
    }
    this.preview = {
      newBox: {
        box: boxBetween(this.#from, [this.#from[0] + dx, this.#from[1] + dy]),
        shape: this.#shape ?? "rect",
      },
    };
  }

  end(input: PointerInput): void {
    this.move(input);
    const drawn = this.preview.newBox?.box;
    this.preview = nothing;
    const isDrawn =
      drawn !== undefined &&
      Math.abs(input.x - this.#start.x) >= drawnThreshold &&
      Math.abs(input.y - this.#start.y) >= drawnThreshold;
    addBoxItem(this.#board, this.#shape, isDrawn ? drawn : null, this.#from);
  }
}

/** Adds a shape (or a frame, for `null`) at `box`, or at its usual size around `middle`, and types in it. */
export const addBoxItem = (
  board: GestureBoard,
  shape: WhiteboardShape | null,
  box: WhiteboardBox | null,
  [x, y]: WhiteboardPoint,
): void => {
  const [width, height] = newItemSizes[shape === null ? "frame" : "shape"];
  const placed = box ?? [x - width / 2, y - height / 2, width, height];
  const id =
    shape === null
      ? board.edits.addFrame(placed)
      : (board.edits.add([{ type: "shape", box: placed, shape, color: "white", text: "" }])?.[0] ??
        null);
  if (id === null) return;
  board.setTool("select");
  board.select([id]);
  board.editText(id);
};

export class PenGesture implements Gesture {
  readonly kind = "pen";
  readonly writes = true;
  readonly isLive = true;
  preview: GesturePreview = nothing;
  readonly #board: GestureBoard;
  readonly #color: WhiteboardColor;
  readonly #width: number;
  readonly #recorder: StrokeRecorder;
  #last: PointerInput | NonNullable<PointerInput["passed"]>[number];

  constructor(board: GestureBoard, start: PointerInput, color: WhiteboardColor, width: number) {
    this.#board = board;
    this.#color = color;
    this.#width = width;
    const [x, y] = toBoard(board.view(), [start.x, start.y]);
    this.#recorder = new StrokeRecorder([x, y, start.pressure ?? 0.5], width);
    this.#last = start;
    this.#show(this.#recorder.points);
  }

  #show(points: ReadonlyArray<WhiteboardPenPoint>) {
    this.preview = { stroke: { points, color: this.#color, width: this.#width } };
  }

  move(input: PointerInput): void {
    const view = this.#board.view();
    for (const passed of input.passed ?? [input]) {
      if (distance(passed, this.#last) < 0.7) continue;
      this.#last = passed;
      const [x, y] = toBoard(view, [passed.x, passed.y]);
      this.#recorder.add([x, y, passed.pressure ?? 0.5], passed.pressure !== null);
    }
    this.#show(this.#recorder.points);
  }

  end(input: PointerInput): void {
    this.move(input);
    this.preview = nothing;
    // Finer when zoomed in: what does not show at this size is what is left out.
    const points = simplifyWhiteboardStroke(this.#recorder.finish(), {
      tolerance: 0.35 / Math.max(1, this.#board.view().zoom),
      maxPoints: whiteboardMaxPenPoints,
    });
    const all = boundsAround(points.map(([x, y]) => ({ left: x, top: y, right: x, bottom: y })));
    if (all === null) return;
    this.#board.edits.add([
      {
        type: "pen",
        color: this.#color,
        width: this.#width,
        ...packWhiteboardPoints(points),
      },
    ]);
  }
}
