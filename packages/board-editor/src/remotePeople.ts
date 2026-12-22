import type { DocBoardCursor } from "@zeke/shared/docSyncProtocol";
import {
  type WhiteboardColor,
  whiteboardColors,
  type WhiteboardItem,
  type WhiteboardPenPoint,
  type WhiteboardPoint,
} from "@zeke/shared/whiteboard";
import type { BoardItemChange, BoardModel } from "./boardModel.ts";
import { type Bounds, boundsOfBox, boundsOfPoints, clamp, grown, holdsBounds } from "./geometry.ts";
import { sameList } from "./localCursor.ts";
import { type Shift, withFrameContents } from "./placement.ts";
import { pointsOfCursorStroke, strokeStart } from "./penStroke.ts";

/** Someone else on the board, as the host knows them. */
export interface BoardPerson {
  /** Their connection: one person with two windows is here twice. */
  readonly id: string;
  readonly name: string;
  /** Strong enough for white text on it (`docPresenceColorOf`). */
  readonly color: string;
  readonly cursor: DocBoardCursor;
}

/** Someone else as they are drawn now. */
export interface ShownPerson {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly pointer: WhiteboardPoint | null;
  readonly itemIds: ReadonlyArray<string>;
  readonly stroke: {
    readonly points: ReadonlyArray<WhiteboardPenPoint>;
    readonly color: WhiteboardColor;
    readonly width: number;
  } | null;
}

/** How quickly what is shown catches up with what arrived: most of the way in this time. */
const easingMs = 55;
/**
 * How long the end of a drag or a stroke is held in place for the edit it
 * leads to. Without that edit it was given up, and goes back.
 */
export const landingWaitMs = 900;
/** How long an edit that arrived ahead of its drag is remembered. */
const earlyEditMs = 1_500;

interface Drag {
  /** The items the cursor named when it was picked up; `items` has what lies in their frames too. */
  readonly itemIds: ReadonlyArray<string>;
  /** Each item, and whether the edit that ends the drag has arrived for it. */
  readonly items: Map<string, { landed: boolean }>;
  /** Where the drag is, and where it is shown. */
  dx: number;
  dy: number;
  shownX: number;
  shownY: number;
  /** When its end arrived; `null` while it goes on. */
  endedAt: number | null;
}

interface Stroke {
  points: ReadonlyArray<WhiteboardPenPoint>;
  length: number;
  shownLength: number;
  readonly color: WhiteboardColor;
  readonly width: number;
  /** The saved stroke is on the board: this one is no longer drawn. */
  landed: boolean;
  endedAt: number | null;
}

interface Here {
  person: BoardPerson;
  shown: WhiteboardPoint | null;
  drag: Drag | null;
  stroke: Stroke | null;
}

/** An item still on its way from where a drag showed it to where the document has it. */
interface Settling {
  dx: number;
  dy: number;
}

const settledWithin = 0.25;

/** The point of `item` a move of it changes; `null` for an arrow that only follows its ends. */
const anchorOf = (model: BoardModel, item: WhiteboardItem | null): WhiteboardPoint | null => {
  if (item === null) return null;
  if (item.type !== "arrow") return [item.box[0], item.box[1]];
  const free = [item.from, item.to].find(
    ({ itemId }) => itemId === null || model.targetOf(itemId) === null,
  );
  return free?.at ?? null;
};

const lengthOf = (points: ReadonlyArray<WhiteboardPenPoint>) =>
  points.reduce((sum, point, index) => {
    const previous = points[index - 1];
    return previous === undefined
      ? 0
      : sum + Math.hypot(point[0] - previous[0], point[1] - previous[1]);
  }, 0);

/**
 * The others on the board. Their cursors come about twelve times a second
 * and are eased between; their drags and strokes are shown from those
 * cursors until the edit they lead to arrives. The edit and the end of the
 * cursor come by different ways, in either order, and an item must neither
 * move twice nor jump back in between:
 *
 * - The edit first: the item stands where the document has it from then on,
 *   whatever the drag still says.
 * - The end first: the item is held where it was let go until the edit is
 *   here, for {@link landingWaitMs} at most.
 */
export class RemotePeople {
  readonly #model: BoardModel;
  readonly #here = new Map<string, Here>();
  readonly #settling = new Map<string, Settling>();
  /** Moves others saved a moment ago, by item, for a drag that arrives after its own edit. */
  readonly #early = new Map<string, { dx: number; dy: number; at: number }>();
  #lastFrame: number | null = null;
  reducedMotion = false;

  constructor(model: BoardModel) {
    this.#model = model;
  }

  get size(): number {
    return this.#here.size;
  }

  setPeople(people: ReadonlyArray<BoardPerson>, now: number): void {
    const ids = new Set(people.map((person) => person.id));
    for (const [id, here] of this.#here) {
      if (ids.has(id)) continue;
      this.#here.delete(id);
      if (here.drag !== null) this.#letGo(here.drag);
    }
    for (const person of people) {
      const { pointer } = person.cursor;
      const at: WhiteboardPoint | null = pointer === null ? null : [pointer.x, pointer.y];
      let here = this.#here.get(person.id);
      if (here === undefined) {
        here = { person, shown: at, drag: null, stroke: null };
        this.#here.set(person.id, here);
      } else if (here.person.cursor === person.cursor) {
        here.person = person;
        continue;
      }
      here.person = person;
      if (at === null || here.shown === null) here.shown = at;
      this.#followDrag(here, person.cursor, now);
      this.#followStroke(here, person.cursor, now);
    }
  }

  #followDrag(here: Here, { drag, itemIds }: DocBoardCursor, now: number) {
    if (drag === null) {
      if (here.drag !== null && here.drag.endedAt === null) {
        here.drag.endedAt = now;
        this.#dropLanded(here);
      }
      this.#forgetEarly(itemIds);
      return;
    }
    if (here.drag !== null && here.drag.endedAt !== null) {
      this.#letGo(here.drag);
      here.drag = null;
    }
    if (here.drag === null) {
      here.drag = this.#pickUp(itemIds, drag, now);
    } else if (!sameList(here.drag.itemIds, itemIds)) {
      const { items: before } = here.drag;
      // An item in both goes on without a jump: it eases out of the old drag as it does into the new.
      this.#letGo(here.drag);
      here.drag = this.#pickUp(itemIds, drag, now);
      for (const [id, item] of here.drag.items) item.landed ||= before.get(id)?.landed === true;
    }
    here.drag.dx = drag.dx;
    here.drag.dy = drag.dy;
  }

  /** Whoever holds `itemIds` is at rest, so the drag behind a move just saved is over: the next is new. */
  #forgetEarly(itemIds: ReadonlyArray<string>) {
    if (this.#early.size === 0) return;
    for (const id of withFrameContents(this.#model, itemIds)) this.#early.delete(id);
  }

  #pickUp(
    itemIds: ReadonlyArray<string>,
    drag: { readonly dx: number; readonly dy: number },
    now: number,
  ): Drag {
    const items: Drag["items"] = new Map();
    for (const id of withFrameContents(this.#model, itemIds)) {
      if (anchorOf(this.#model, this.#model.item(id)) === null) continue;
      const early = this.#early.get(id);
      const landed =
        early !== undefined &&
        now - early.at < earlyEditMs &&
        // Nearer to what was just saved than to nothing: it is that same drag.
        Math.hypot(drag.dx - early.dx, drag.dy - early.dy) < Math.hypot(drag.dx, drag.dy) / 2;
      items.set(id, { landed });
    }
    return { itemIds, items, dx: 0, dy: 0, shownX: 0, shownY: 0, endedAt: null };
  }

  /** Nothing holds these items any longer: they ease back to where the document has them. */
  #letGo(drag: Drag) {
    for (const [id, { landed }] of drag.items) {
      if (!landed) this.#settle(id, drag.shownX, drag.shownY);
    }
  }

  #settle(id: string, dx: number, dy: number) {
    if (this.reducedMotion || Math.hypot(dx, dy) < settledWithin) this.#settling.delete(id);
    else this.#settling.set(id, { dx, dy });
  }

  /** Forgets a drag that ended once every item of it has landed. */
  #dropLanded(here: Here) {
    const { drag } = here;
    if (drag === null || drag.endedAt === null) return;
    for (const [id, item] of drag.items) {
      if (!item.landed && this.#model.item(id) !== null) return;
    }
    here.drag = null;
  }

  #followStroke(here: Here, { stroke }: DocBoardCursor, now: number) {
    if (stroke === null) {
      if (here.stroke === null) return;
      if (here.stroke.landed) here.stroke = null;
      else here.stroke.endedAt ??= now;
      return;
    }
    if (here.stroke === null || here.stroke.endedAt !== null) {
      here.stroke = {
        points: [],
        length: 0,
        shownLength: 0,
        color: whiteboardColors.find((color) => color === stroke.color) ?? "ink",
        width: stroke.width,
        landed: false,
        endedAt: null,
      };
    }
    here.stroke.points = pointsOfCursorStroke(stroke.points);
    here.stroke.length = lengthOf(here.stroke.points);
  }

  /** Takes in edits other people made. */
  onItemsChanged(changes: ReadonlyArray<BoardItemChange>, now: number): void {
    for (const { id, before, after } of changes) {
      const [from, to] = [anchorOf(this.#model, before), anchorOf(this.#model, after)];
      if (after?.type === "pen" && before === null) this.#landStroke(after);
      if (to === null) this.#settling.delete(id);
      if (from === null || to === null || (from[0] === to[0] && from[1] === to[1])) continue;
      this.#landItem(id, from, to, now);
    }
    for (const here of this.#here.values()) this.#dropLanded(here);
    for (const [id, { at }] of this.#early) if (now - at > earlyEditMs) this.#early.delete(id);
  }

  #landItem(id: string, from: WhiteboardPoint, to: WhiteboardPoint, now: number) {
    let isCarried = false;
    for (const { drag } of this.#here.values()) {
      const item = drag?.items.get(id);
      if (drag === null || item === undefined || item.landed) continue;
      isCarried = true;
      item.landed = true;
      // From where it is on the screen to where it now is on the board.
      this.#settle(id, from[0] + drag.shownX - to[0], from[1] + drag.shownY - to[1]);
    }
    if (!isCarried) this.#early.set(id, { dx: to[0] - from[0], dy: to[1] - from[1], at: now });
  }

  #landStroke(pen: Extract<WhiteboardItem, { type: "pen" }>) {
    const saved = boundsOfBox(pen.box);
    for (const here of this.#here.values()) {
      const { stroke } = here;
      if (stroke === null || stroke.landed || stroke.color !== pen.color) continue;
      if (stroke.width !== pen.width || !coversStroke(saved, stroke)) continue;
      if (stroke.endedAt === null) stroke.landed = true;
      else here.stroke = null;
      return;
    }
  }

  /** Moves everything shown toward where it is; whether there is more to do. */
  advance(now: number): boolean {
    // A frame's time can lie before the moment a redraw outside of frames took from the clock.
    const elapsed = this.#lastFrame === null ? 16 : clamp(now - this.#lastFrame, 0, 100);
    const share = this.reducedMotion ? 1 : 1 - Math.exp(-elapsed / easingMs);
    let moving = false;
    const ease = (shown: number, target: number) => {
      const next = shown + (target - shown) * share;
      if (Math.abs(target - next) < settledWithin) return target;
      moving = true;
      return next;
    };
    for (const here of this.#here.values()) {
      const { pointer } = here.person.cursor;
      if (pointer !== null && here.shown !== null) {
        here.shown = [ease(here.shown[0], pointer.x), ease(here.shown[1], pointer.y)];
      }
      const { drag, stroke } = here;
      if (drag !== null) {
        drag.shownX = ease(drag.shownX, drag.dx);
        drag.shownY = ease(drag.shownY, drag.dy);
        if (drag.endedAt !== null) {
          moving = true;
          if (now - drag.endedAt > landingWaitMs) {
            this.#letGo(drag);
            here.drag = null;
          }
        }
      }
      if (stroke !== null) {
        stroke.shownLength = ease(stroke.shownLength, stroke.length);
        if (stroke.endedAt !== null) {
          moving = true;
          if (now - stroke.endedAt > landingWaitMs) here.stroke = null;
        }
      }
    }
    for (const [id, settling] of this.#settling) {
      settling.dx = ease(settling.dx, 0);
      settling.dy = ease(settling.dy, 0);
      if (settling.dx === 0 && settling.dy === 0) this.#settling.delete(id);
    }
    this.#lastFrame = moving ? now : null;
    return moving;
  }

  /** How far items are shown from where the document has them. */
  shifts(): ReadonlyArray<Shift> {
    const shifts: Array<Shift> = [];
    for (const { drag } of this.#here.values()) {
      if (drag === null || (drag.shownX === 0 && drag.shownY === 0)) continue;
      const ids = [...drag.items].flatMap(([id, { landed }]) => (landed ? [] : [id]));
      const raise = !ids.some((id) => this.#model.item(id)?.type === "frame");
      if (ids.length > 0) shifts.push({ ids, dx: drag.shownX, dy: drag.shownY, raise });
    }
    for (const [id, { dx, dy }] of this.#settling) {
      if (this.#model.item(id) !== null) shifts.push({ ids: [id], dx, dy, raise: false });
    }
    return shifts;
  }

  shown(): ReadonlyArray<ShownPerson> {
    return Array.from(this.#here.values(), ({ person, shown, stroke }) => ({
      id: person.id,
      name: person.name,
      color: person.color,
      pointer: shown,
      itemIds: person.cursor.itemIds,
      stroke:
        stroke === null || stroke.landed
          ? null
          : {
              points: strokeStart(
                stroke.points,
                stroke.length === 0 ? 1 : stroke.shownLength / stroke.length,
              ),
              color: stroke.color,
              width: stroke.width,
            },
    }));
  }

  /** Where someone is: their pointer, or else what they hold; `null` when neither shows. */
  placeOf(id: string): WhiteboardPoint | null {
    const cursor = this.#here.get(id)?.person.cursor;
    if (cursor === undefined) return null;
    if (cursor.pointer !== null) return [cursor.pointer.x, cursor.pointer.y];
    const held = this.#model.boundsOf(cursor.itemIds);
    return held === null ? null : [(held.left + held.right) / 2, (held.top + held.bottom) / 2];
  }
}

/** Whether a saved stroke is the one seen being drawn: it reaches at least as far, from there. */
const coversStroke = (saved: Bounds, stroke: Stroke): boolean => {
  const seen = boundsOfPoints(stroke.points.map(([x, y]) => [x, y]));
  if (seen === null) return false;
  const room = grown(saved, 2 + stroke.width);
  return holdsBounds(room, seen);
};
