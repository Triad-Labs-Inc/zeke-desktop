import { simplifyWhiteboardStroke } from "@zeke/doc-format/whiteboardEditing";
import {
  type DocBoardCursor,
  type DocBoardCursorStroke,
  docMaxCursorBoardItems,
  docMaxCursorStrokePoints,
} from "@zeke/shared/docSyncProtocol";
import {
  type WhiteboardColor,
  whiteboardMaxCoordinate,
  whiteboardMaxPenWidth,
  type WhiteboardPenPoint,
  type WhiteboardPoint,
} from "@zeke/shared/whiteboard";
import { clamp, clampCoordinate, finiteOr } from "./geometry.ts";

/** What this person is doing on the board, before it is cut to what a cursor carries. */
export interface LocalPlace {
  readonly pointer: WhiteboardPoint | null;
  readonly selected: Iterable<string>;
  readonly drag: { readonly dx: number; readonly dy: number } | null;
  readonly stroke: {
    readonly points: ReadonlyArray<WhiteboardPenPoint>;
    readonly color: WhiteboardColor;
    readonly width: number;
  } | null;
}

/** Between two cursors sent: twelve and a half a second, under the room's limit of twenty. */
export const cursorIntervalMs = 80;

/** Quarters of a board unit, as the frame rounds them: fewer digits, and nothing lost on the way. */
const quarter = (value: number) => Math.round(value * 4) / 4;

const strokeOf = (stroke: NonNullable<LocalPlace["stroke"]>): DocBoardCursorStroke => ({
  points: simplifyWhiteboardStroke(stroke.points, {
    tolerance: 0.5,
    maxPoints: docMaxCursorStrokePoints,
  }).flatMap(([x, y]) => [quarter(clampCoordinate(x)), quarter(clampCoordinate(y))]),
  color: stroke.color,
  width: clamp(finiteOr(stroke.width, 0.25), 0.25, whiteboardMaxPenWidth),
});

const firstOf = (ids: Iterable<string>): ReadonlyArray<string> => {
  const first: Array<string> = [];
  for (const id of ids) {
    if (first.length === docMaxCursorBoardItems) break;
    first.push(id);
  }
  return first;
};

/** The cursor for `place`: always one every reader takes (`isDocBoardCursor`). */
export const boardCursorOf = (place: LocalPlace): DocBoardCursor => {
  const furthest = 2 * whiteboardMaxCoordinate;
  const stroke = place.stroke === null ? null : strokeOf(place.stroke);
  return {
    pointer:
      place.pointer === null
        ? null
        : {
            x: quarter(clampCoordinate(place.pointer[0])),
            y: quarter(clampCoordinate(place.pointer[1])),
          },
    itemIds: firstOf(place.selected),
    drag:
      place.drag === null
        ? null
        : {
            dx: quarter(clamp(finiteOr(place.drag.dx, 0), -furthest, furthest)),
            dy: quarter(clamp(finiteOr(place.drag.dy, 0), -furthest, furthest)),
          },
    stroke: stroke === null || stroke.points.length < 2 ? null : stroke,
  };
};

export const sameList = <T>(a: ReadonlyArray<T>, b: ReadonlyArray<T>) =>
  a.length === b.length && a.every((value, index) => value === b[index]);

const sameCursor = (a: DocBoardCursor | null, b: DocBoardCursor | null): boolean => {
  if (a === null || b === null) return a === b;
  return (
    a.pointer?.x === b.pointer?.x &&
    a.pointer?.y === b.pointer?.y &&
    a.drag?.dx === b.drag?.dx &&
    a.drag?.dy === b.drag?.dy &&
    sameList(a.itemIds, b.itemIds) &&
    a.stroke?.color === b.stroke?.color &&
    a.stroke?.width === b.stroke?.width &&
    sameList(a.stroke?.points ?? [], b.stroke?.points ?? [])
  );
};

/**
 * Sends this window's place, at most once every {@link cursorIntervalMs}.
 * What happens in between is left out but for two things: the last place
 * always goes, and so does the end of a drag or a stroke, even when the
 * next one starts at once. Without it the others would take the two for one.
 */
export class LocalCursor {
  readonly #send: (cursor: DocBoardCursor | null) => void;
  #latest: (() => DocBoardCursor | null) | null = null;
  #ended: DocBoardCursor | null = null;
  #sent: DocBoardCursor | null = null;
  #sentAt = Number.NEGATIVE_INFINITY;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(send: (cursor: DocBoardCursor | null) => void) {
    this.#send = send;
  }

  /** `read` is called when the place is sent, not before: it may be costly. */
  place(read: () => LocalPlace): void {
    this.#latest = () => boardCursorOf(read());
    this.#schedule();
  }

  /** A drag or a stroke ended, at `place`. */
  end(place: LocalPlace): void {
    const cursor = boardCursorOf(place);
    this.#latest = () => cursor;
    if (this.#sent !== null && (this.#sent.drag !== null || this.#sent.stroke !== null)) {
      this.#ended = cursor;
    }
    this.#schedule();
  }

  /** The person left the board: nothing more follows, not even what waits. */
  leave(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#latest = null;
    this.#ended = null;
    if (this.#sent !== null) this.#send(null);
    this.#sent = null;
  }

  #schedule() {
    if (this.#timer !== undefined) return;
    const wait = this.#sentAt + cursorIntervalMs - Date.now();
    if (wait <= 0) this.#flush();
    else this.#timer = setTimeout(() => this.#flush(), wait);
  }

  #flush() {
    this.#timer = undefined;
    const ended = this.#ended;
    this.#ended = null;
    if (ended === null) {
      const next = this.#latest?.() ?? null;
      this.#latest = null;
      this.#deliver(next);
      return;
    }
    this.#deliver(ended);
    if (this.#latest !== null) this.#schedule();
  }

  #deliver(cursor: DocBoardCursor | null) {
    if (sameCursor(cursor, this.#sent)) return;
    this.#sent = cursor;
    this.#sentAt = Date.now();
    this.#send(cursor);
  }
}
