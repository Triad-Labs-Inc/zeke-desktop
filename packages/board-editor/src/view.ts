import { whiteboardMaxCoordinate, type WhiteboardPoint } from "@zeke/shared/whiteboard";
import { type Bounds, clamp, finiteOr } from "./geometry.ts";

/**
 * Where the window looks at the board: the board point in its top left
 * corner, and how many screen pixels one board unit takes.
 */
export interface BoardView {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

export interface ScreenSize {
  readonly width: number;
  readonly height: number;
}

export const minZoom = 0.03;
export const maxZoom = 6;

/** The room "show everything" leaves around the items, both sides together, and how far up it moves them. */
export interface FitMargin {
  readonly across: number;
  readonly down: number;
  readonly lift: number;
}

/** For the tool bar and the selection bar. */
export const windowFitMargin: FitMargin = { across: 100, down: 190, lift: 12 };
const maxFitZoom = 1.1;

const animationMs = 320;

export const toBoard = (view: BoardView, [x, y]: WhiteboardPoint): WhiteboardPoint => [
  x / view.zoom + view.x,
  y / view.zoom + view.y,
];

export const toScreen = (view: BoardView, [x, y]: WhiteboardPoint): WhiteboardPoint => [
  (x - view.x) * view.zoom,
  (y - view.y) * view.zoom,
];

export const visibleBounds = (view: BoardView, size: ScreenSize): Bounds => ({
  left: view.x,
  top: view.y,
  right: view.x + size.width / view.zoom,
  bottom: view.y + size.height / view.zoom,
});

/** `view` kept where the board can still hold something. */
const held = ({ x, y, zoom }: BoardView): BoardView => ({
  x: clamp(x, -whiteboardMaxCoordinate, whiteboardMaxCoordinate),
  y: clamp(y, -whiteboardMaxCoordinate, whiteboardMaxCoordinate),
  zoom,
});

/** `view` moved by screen pixels, as scrolling by them does. */
export const pannedBy = (view: BoardView, dx: number, dy: number): BoardView =>
  held({
    ...view,
    x: view.x + finiteOr(dx, 0) / view.zoom,
    y: view.y + finiteOr(dy, 0) / view.zoom,
  });

/** `view` zoomed to `zoom`, the board point under the screen point `at` staying there. */
export const zoomedTo = (view: BoardView, at: WhiteboardPoint, zoom: number): BoardView => {
  if (![...at, zoom].every(Number.isFinite)) return view;
  const next = clamp(zoom, minZoom, maxZoom);
  const [x, y] = toBoard(view, at);
  return held({ x: x - at[0] / next, y: y - at[1] / next, zoom: next });
};

/** How much one wheel step of a pinch (or ctrl and the wheel) zooms. */
export const wheelZoomFactor = (deltaY: number): number =>
  Math.exp(-clamp(finiteOr(deltaY, 0), -60, 60) * 0.0095);

export const viewCentredOn = ([x, y]: WhiteboardPoint, size: ScreenSize, zoom: number): BoardView =>
  held({ x: x - size.width / 2 / zoom, y: y - size.height / 2 / zoom, zoom });

/** The view that shows all of `bounds`; the middle of an empty board for `null`. */
export const viewShowing = (
  bounds: Bounds | null,
  size: ScreenSize,
  fitMargin: FitMargin = windowFitMargin,
): BoardView => {
  if (bounds === null) return viewCentredOn([0, 0], size, 1);
  const width = Math.max(1, bounds.right - bounds.left);
  const height = Math.max(1, bounds.bottom - bounds.top);
  const zoom = clamp(
    Math.min(
      Math.max(40, size.width - fitMargin.across) / width,
      Math.max(40, size.height - fitMargin.down) / height,
    ),
    minZoom,
    maxFitZoom,
  );
  const middle: WhiteboardPoint = [
    (bounds.left + bounds.right) / 2,
    (bounds.top + bounds.bottom) / 2 + fitMargin.lift / zoom,
  ];
  return viewCentredOn(middle, size, zoom);
};

/** How large what is typed in is shown on a phone: a new sticky takes over half its width. */
const writingZoom = 1.45;
const smallestWritingZoom = 0.5;
const writingMargin = 24;

/** The view a phone shows while the text of the item at `bounds` is typed: all of it, large enough to read. */
export const viewForWriting = (bounds: Bounds, size: ScreenSize): BoardView => {
  const width = Math.max(1, bounds.right - bounds.left);
  const height = Math.max(1, bounds.bottom - bounds.top);
  const zoom = clamp(
    Math.min((size.width - 2 * writingMargin) / width, (size.height - 2 * writingMargin) / height),
    smallestWritingZoom,
    writingZoom,
  );
  return viewCentredOn(
    [(bounds.left + bounds.right) / 2, (bounds.top + bounds.bottom) / 2],
    size,
    zoom,
  );
};

/** `view` moved just enough that `bounds` shows, with `margin` screen pixels around it. */
export const viewRevealing = (
  view: BoardView,
  bounds: Bounds,
  size: ScreenSize,
  margin: number,
): BoardView => {
  const shift = (low: number, high: number, length: number) => {
    const room = Math.max(0, length - 2 * margin);
    if (high - low > room || low < margin) return low - margin;
    return high > length - margin ? high - (length - margin) : 0;
  };
  const [left, top] = toScreen(view, [bounds.left, bounds.top]);
  const [right, bottom] = toScreen(view, [bounds.right, bounds.bottom]);
  return pannedBy(view, shift(left, right, size.width), shift(top, bottom, size.height));
};

export interface ViewAnimation {
  readonly from: BoardView;
  readonly to: BoardView;
  readonly startedAt: number;
  /** Left out, that of a view the board moves by itself. */
  readonly lasts?: number;
}

const coastMs = 1_000;
/** Slower than this, in screen pixels a millisecond, a finger did not mean to throw the view. */
const slowestThrow = 0.15;
const fastestThrow = 6;

/** Where a view thrown at `vx` and `vy` screen pixels a millisecond comes to rest; `null` when it stays. */
export const thrownView = (
  view: BoardView,
  vx: number,
  vy: number,
): Pick<ViewAnimation, "to" | "lasts"> | null => {
  const speed = Math.hypot(vx, vy);
  if (speed < slowestThrow) return null;
  // The eased way starts at three times its middle speed: at the finger's own.
  const reach = (Math.min(1, fastestThrow / speed) * coastMs) / 3;
  return { to: pannedBy(view, -vx * reach, -vy * reach), lasts: coastMs };
};

/**
 * The view of `animation` at `now`, and whether it is over. The zoom moves
 * by equal ratios and the place follows it, so both seem to arrive together.
 */
export const viewDuring = (
  { from, to, startedAt, lasts = animationMs }: ViewAnimation,
  now: number,
): { readonly view: BoardView; readonly done: boolean } => {
  const share = clamp((now - startedAt) / lasts, 0, 1);
  if (share === 1) return { view: to, done: true };
  const eased = 1 - (1 - share) ** 3;
  const zoom = from.zoom * (to.zoom / from.zoom) ** eased;
  const moved =
    Math.abs(to.zoom - from.zoom) < 1e-6
      ? eased
      : (1 / zoom - 1 / from.zoom) / (1 / to.zoom - 1 / from.zoom);
  return {
    view: { x: from.x + (to.x - from.x) * moved, y: from.y + (to.y - from.y) * moved, zoom },
    done: false,
  };
};
