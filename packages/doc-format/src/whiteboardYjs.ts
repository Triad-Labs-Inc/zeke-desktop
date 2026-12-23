import { keepWholeCharacters } from "@zeke/shared/studioSlidesPlainText";
import { toWellFormedText } from "@zeke/shared/wellFormedText";
import {
  readWhiteboardCardTarget,
  type WhiteboardArrow,
  type WhiteboardArrowEnd,
  type WhiteboardBox,
  type WhiteboardCardTarget,
  type WhiteboardColor,
  type WhiteboardItem,
  type WhiteboardLook,
  whiteboardMaxCoordinate,
  whiteboardMaxItems,
  whiteboardMaxSize,
  whiteboardMaxTextLength,
  type WhiteboardPoint,
  type WhiteboardShape,
} from "@zeke/shared/whiteboard";
import * as Y from "yjs";
import {
  compareWhiteboardOrder,
  isWhiteboardOrderKey,
  randomBase62,
  whiteboardOrderKeysBetween,
} from "./whiteboardOrder.ts";
import {
  whiteboardItemKeys,
  whiteboardLookKey,
  whiteboardRootNames,
} from "./whiteboardYjsLayout.ts";
import {
  readWhiteboardFromYDoc,
  readWhiteboardItem,
  type Whiteboard,
} from "./whiteboardYjsRead.ts";
import { isYMap, type PlainValue, setEntry, yMapAt, yTextAt } from "./yjsEntries.ts";

/**
 * Editing a whiteboard in its Yjs layout (`whiteboardYjsLayout.ts`). Each
 * edit is one transaction, with the caller's `origin` for its undo
 * manager, and writes only the entries it changes, so what others do at
 * the same time stays. An id that names no item any more is ignored: that
 * is someone else's delete, not a mistake.
 */

type WithoutPlace<Item> = Item extends unknown ? Omit<Item, "id" | "order"> : never;

/** A new item: its id and order are made here unless given. */
export type NewWhiteboardItem = WithoutPlace<WhiteboardItem> & {
  readonly id?: string;
  readonly order?: string;
};

/** A new item's id: 71 random bits, short because arrows and presence repeat it. */
export const newWhiteboardItemId = (): string => randomBase62(12);

/** What a whiteboard's `Y.UndoManager` follows: everything but the comment anchors. */
export const whiteboardUndoScope = (ydoc: Y.Doc): Array<Y.Map<unknown>> => [
  ydoc.getMap<unknown>(whiteboardRootNames.items),
  ydoc.getMap<unknown>(whiteboardRootNames.meta),
];

const itemsOf = (ydoc: Y.Doc) => ydoc.getMap<unknown>(whiteboardRootNames.items);

/** `value` within `max` either way, to a quarter unit: Yjs then stores it in 5 bytes, not 9. */
const quarterWithin = (value: number, max: number) =>
  Number.isFinite(value) ? Math.max(-max, Math.min(max, Math.round(value * 4) / 4)) : 0;

const pointToStore = ([x, y]: WhiteboardPoint): [number, number] => [
  quarterWithin(x, whiteboardMaxCoordinate),
  quarterWithin(y, whiteboardMaxCoordinate),
];

const boxToStore = ([x, y, width, height]: WhiteboardBox): Array<number> => [
  ...pointToStore([x, y]),
  Math.max(0, quarterWithin(width, whiteboardMaxSize)),
  Math.max(0, quarterWithin(height, whiteboardMaxSize)),
];

const endToStore = (end: WhiteboardArrowEnd): PlainValue =>
  end.itemId === null
    ? { at: pointToStore(end.at) }
    : { itemId: end.itemId, at: pointToStore(end.at) };

const textToStore = (text: string) =>
  toWellFormedText(keepWholeCharacters(text, whiteboardMaxTextLength));

const itemMapOf = (item: NewWhiteboardItem, order: string): Y.Map<unknown> => {
  const map = new Y.Map<unknown>();
  map.set(whiteboardItemKeys.type, item.type);
  map.set(whiteboardItemKeys.order, order);
  if (item.type === "arrow") {
    map.set(whiteboardItemKeys.color, item.color);
    map.set(whiteboardItemKeys.from, endToStore(item.from));
    map.set(whiteboardItemKeys.to, endToStore(item.to));
    return map;
  }
  map.set(whiteboardItemKeys.box, boxToStore(item.box));
  if (item.type === "picture") {
    map.set(whiteboardItemKeys.assetId, item.assetId);
    return map;
  }
  if (item.type === "card") {
    // Only the fields a target has: content someone's copy froze beside them
    // must never reach the people of another board.
    const target = readWhiteboardCardTarget(item.target);
    if (target !== null) map.set(whiteboardItemKeys.target, target);
    return map;
  }
  map.set(whiteboardItemKeys.color, item.color);
  if (item.type === "pen") {
    map.set(whiteboardItemKeys.width, item.width);
    map.set(whiteboardItemKeys.points, item.points);
    return map;
  }
  map.set(whiteboardItemKeys.text, new Y.Text(textToStore(item.text)));
  if (item.type === "text") map.set(whiteboardItemKeys.fontSize, item.fontSize);
  if (item.type === "shape") map.set(whiteboardItemKeys.shape, item.shape);
  return map;
};

/** Every item's id and order key, back to front; those with no usable key left out. */
const orderedItems = (ydoc: Y.Doc) => {
  const ordered: Array<{ readonly id: string; readonly order: string }> = [];
  for (const [id, map] of itemsOf(ydoc).entries()) {
    const order = isYMap(map) ? map.get(whiteboardItemKeys.order) : undefined;
    if (isWhiteboardOrderKey(order)) ordered.push({ id, order });
  }
  return ordered.sort(compareWhiteboardOrder);
};

/** The order key of the item in front of all others; `null` when none has a usable one. */
const topOrder = (ydoc: Y.Doc): string | null => {
  let top: string | null = null;
  for (const map of itemsOf(ydoc).values()) {
    const order = isYMap(map) ? map.get(whiteboardItemKeys.order) : undefined;
    if (isWhiteboardOrderKey(order) && (top === null || order > top)) top = order;
  }
  return top;
};

/**
 * Adds `added` in front of everything, in their order, and answers their
 * ids. Adds none and answers `null` when the board would hold more than
 * `whiteboardMaxItems`: the last would be on no one's screen.
 */
export const addWhiteboardItems = (
  ydoc: Y.Doc,
  added: ReadonlyArray<NewWhiteboardItem>,
  origin?: unknown,
): ReadonlyArray<string> | null => {
  if (added.length === 0) return [];
  const items = itemsOf(ydoc);
  if (items.size + added.length > whiteboardMaxItems) return null;
  const orders = added.every((item) => item.order !== undefined)
    ? []
    : whiteboardOrderKeysBetween(topOrder(ydoc), null, added.length);
  const ids = added.map((item) => item.id ?? newWhiteboardItemId());
  ydoc.transact(() => {
    added.forEach((item, index) => {
      items.set(ids[index]!, itemMapOf(item, item.order ?? orders[index]!));
    });
  }, origin);
  return ids;
};

/** The items `ids` name that the board still holds, each once, with their maps. */
const heldItems = (ydoc: Y.Doc, ids: Iterable<string>) => {
  const items = itemsOf(ydoc);
  return [...new Set(ids)].flatMap((id) => {
    const map = yMapAt(items, id);
    const item = readWhiteboardItem(id, map);
    return map === undefined || item === null ? [] : [{ id, map, item }];
  });
};

const shifted = ([x, y]: WhiteboardPoint, dx: number, dy: number): WhiteboardPoint => [
  x + dx,
  y + dy,
];

/**
 * Moves the items by `dx`, `dy`, once, when a drag ends (a drag in progress
 * is presence). An arrow's free ends move, those the reader frees too; an
 * end at an item stays there, wherever that item goes.
 */
export const moveWhiteboardItems = (
  ydoc: Y.Doc,
  ids: Iterable<string>,
  dx: number,
  dy: number,
  origin?: unknown,
): void => {
  const items = itemsOf(ydoc);
  const isAtItem = ({ itemId }: WhiteboardArrowEnd) => {
    const target = itemId === null ? null : readWhiteboardItem(itemId, items.get(itemId));
    return target !== null && target.type !== "arrow";
  };
  ydoc.transact(() => {
    for (const { map, item } of heldItems(ydoc, ids)) {
      if (item.type === "arrow") {
        for (const key of ["from", "to"] as const) {
          const end = item[key];
          if (isAtItem(end)) continue;
          setEntry(map, key, endToStore({ itemId: null, at: shifted(end.at, dx, dy) }));
        }
        continue;
      }
      const [x, y, width, height] = item.box;
      setEntry(map, whiteboardItemKeys.box, boxToStore([x + dx, y + dy, width, height]));
    }
  }, origin);
};

/** Gives items new boxes: a resize, an alignment. An arrow has none and is left as it is. */
export const setWhiteboardItemBoxes = (
  ydoc: Y.Doc,
  boxes: ReadonlyMap<string, WhiteboardBox>,
  origin?: unknown,
): void => {
  ydoc.transact(() => {
    for (const { id, map, item } of heldItems(ydoc, boxes.keys())) {
      if (item.type !== "arrow") setEntry(map, whiteboardItemKeys.box, boxToStore(boxes.get(id)!));
    }
  }, origin);
};

/** What {@link styleWhiteboardItems} changes; each goes only to the item types that have it. */
export interface WhiteboardStylePatch {
  readonly color?: WhiteboardColor;
  readonly shape?: WhiteboardShape;
  readonly fontSize?: number;
  /** A pen stroke's width. */
  readonly width?: number;
}

export const styleWhiteboardItems = (
  ydoc: Y.Doc,
  ids: Iterable<string>,
  patch: WhiteboardStylePatch,
  origin?: unknown,
): void => {
  ydoc.transact(() => {
    for (const { map, item } of heldItems(ydoc, ids)) {
      if (patch.color !== undefined && "color" in item) {
        setEntry(map, whiteboardItemKeys.color, patch.color);
      }
      if (patch.shape !== undefined && item.type === "shape") {
        setEntry(map, whiteboardItemKeys.shape, patch.shape);
      }
      if (patch.fontSize !== undefined && item.type === "text") {
        setEntry(map, whiteboardItemKeys.fontSize, patch.fontSize);
      }
      if (patch.width !== undefined && item.type === "pen") {
        setEntry(map, whiteboardItemKeys.width, patch.width);
      }
    }
  }, origin);
};

/** Puts one end of an arrow somewhere else. */
export const setWhiteboardArrowEnd = (
  ydoc: Y.Doc,
  arrowId: string,
  end: "from" | "to",
  value: WhiteboardArrowEnd,
  origin?: unknown,
): void => {
  ydoc.transact(() => {
    for (const { map, item } of heldItems(ydoc, [arrowId])) {
      if (item.type === "arrow") setEntry(map, end, endToStore(value));
    }
  }, origin);
};

/** Points a card at `target`: another document, or another part of the same one. */
export const setWhiteboardCardTarget = (
  ydoc: Y.Doc,
  cardId: string,
  target: WhiteboardCardTarget,
  origin?: unknown,
): void => {
  const read = readWhiteboardCardTarget(target);
  if (read === null) return;
  ydoc.transact(() => {
    for (const { map, item } of heldItems(ydoc, [cardId])) {
      if (item.type === "card") setEntry(map, whiteboardItemKeys.target, read);
    }
  }, origin);
};

/** Where the line from the middle of `box` toward `toward` leaves the box. */
const edgePointToward = (
  [x, y, width, height]: WhiteboardBox,
  toward: WhiteboardPoint,
): WhiteboardPoint => {
  const middle: WhiteboardPoint = [x + width / 2, y + height / 2];
  const dx = toward[0] - middle[0];
  const dy = toward[1] - middle[1];
  const reach = Math.min(
    dx === 0 ? Infinity : width / 2 / Math.abs(dx),
    dy === 0 ? Infinity : height / 2 / Math.abs(dy),
    1,
  );
  return dx === 0 && dy === 0 ? middle : shifted(middle, dx * reach, dy * reach);
};

/**
 * Deletes the items. An arrow that pointed at one and is not deleted with
 * it stays, its end freed where it touched the item. An arrow someone
 * else points at a deleted item at the same moment frees itself when read,
 * at its fallback place.
 */
export const deleteWhiteboardItems = (
  ydoc: Y.Doc,
  ids: Iterable<string>,
  origin?: unknown,
): void => {
  const items = itemsOf(ydoc);
  const deleted = new Set([...ids].filter((id) => items.has(id)));
  if (deleted.size === 0) return;
  const boxOf = (itemId: string | null): WhiteboardBox | undefined => {
    const item = itemId === null ? null : readWhiteboardItem(itemId, items.get(itemId));
    return item === null || item.type === "arrow" ? undefined : item.box;
  };
  const middleOf = (end: WhiteboardArrowEnd): WhiteboardPoint => {
    const box = boxOf(end.itemId);
    return box === undefined ? end.at : [box[0] + box[2] / 2, box[1] + box[3] / 2];
  };
  const freedEnd = (arrow: WhiteboardArrow, key: "from" | "to"): WhiteboardArrowEnd => {
    const end = arrow[key];
    const box = boxOf(end.itemId);
    const other = middleOf(arrow[key === "from" ? "to" : "from"]);
    return { itemId: null, at: box === undefined ? end.at : edgePointToward(box, other) };
  };
  ydoc.transact(() => {
    for (const [id, map] of items.entries()) {
      if (deleted.has(id) || !(map instanceof Y.Map)) continue;
      if (map.get(whiteboardItemKeys.type) !== "arrow") continue;
      const arrow = readWhiteboardItem(id, map);
      if (arrow?.type !== "arrow") continue;
      for (const key of ["from", "to"] as const) {
        const itemId = arrow[key].itemId;
        if (itemId !== null && deleted.has(itemId)) {
          setEntry(map, key, endToStore(freedEnd(arrow, key)));
        }
      }
    }
    for (const id of deleted) items.delete(id);
  }, origin);
};

/**
 * Brings the items in front of all others (or behind them), keeping their
 * order among themselves. Writes only those items, and nothing when they
 * are there already.
 */
export const reorderWhiteboardItems = (
  ydoc: Y.Doc,
  ids: Iterable<string>,
  to: "front" | "back",
  origin?: unknown,
): void => {
  const items = itemsOf(ydoc);
  const chosen = new Set(ids);
  const ordered = orderedItems(ydoc);
  const moved = ordered.filter(({ id }) => chosen.has(id));
  const others = ordered.filter(({ id }) => !chosen.has(id));
  const neighbour = to === "front" ? others.at(-1) : others[0];
  if (moved.length === 0 || neighbour === undefined) return;
  const isThere =
    to === "front"
      ? compareWhiteboardOrder(neighbour, moved[0]!) < 0
      : compareWhiteboardOrder(neighbour, moved.at(-1)!) > 0;
  if (isThere) return;
  const orders =
    to === "front"
      ? whiteboardOrderKeysBetween(neighbour.order, null, moved.length)
      : whiteboardOrderKeysBetween(null, neighbour.order, moved.length);
  ydoc.transact(() => {
    moved.forEach(({ id }, index) => {
      const map = yMapAt(items, id);
      if (map !== undefined) setEntry(map, whiteboardItemKeys.order, orders[index]);
    });
  }, origin);
};

export const setWhiteboardLook = (ydoc: Y.Doc, look: WhiteboardLook, origin?: unknown): void => {
  ydoc.transact(() => {
    setEntry(ydoc.getMap<unknown>(whiteboardRootNames.meta), whiteboardLookKey, look);
  }, origin);
};

/** The item's text, to type into and to watch; `undefined` for an item with none. */
export const whiteboardItemText = (ydoc: Y.Doc, id: string): Y.Text | undefined => {
  const map = yMapAt(itemsOf(ydoc), id);
  return map === undefined ? undefined : yTextAt(map, whiteboardItemKeys.text);
};

const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * Makes `text` read as `next` by writing only the part that differs, so
 * someone typing elsewhere in it keeps their words. `next` is cut to
 * `whiteboardMaxTextLength`.
 */
export const writeWhiteboardText = (text: Y.Text, next: string, origin?: unknown): void => {
  const before = text.toJSON();
  const after = textToStore(next);
  if (before === after) return;
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (start < shorter && before[start] === after[start]) start += 1;
  let end = 0;
  while (
    end < shorter - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  ) {
    end += 1;
  }
  // Never between the two halves of a character: Yjs would store each half as U+FFFD.
  if (
    start > 0 &&
    (isLowSurrogate(before.charCodeAt(start)) || isLowSurrogate(after.charCodeAt(start)))
  ) {
    start -= 1;
  }
  if (
    end > 0 &&
    (isLowSurrogate(before.charCodeAt(before.length - end)) ||
      isLowSurrogate(after.charCodeAt(after.length - end)))
  ) {
    end -= 1;
  }
  const write = () => {
    const removed = before.length - start - end;
    if (removed > 0) text.delete(start, removed);
    const inserted = after.slice(start, after.length - end);
    if (inserted !== "") text.insert(start, inserted);
  };
  if (text.doc === null) write();
  else text.doc.transact(write, origin);
};

/** The whole Yjs state of a new document holding `board`, its items under their own ids and order. */
export const whiteboardToYjsUpdate = (board: Pick<Whiteboard, "look" | "items">): Uint8Array => {
  const ydoc = new Y.Doc();
  try {
    ydoc.transact(() => {
      setWhiteboardLook(ydoc, board.look);
      const items = itemsOf(ydoc);
      for (const item of board.items) items.set(item.id, itemMapOf(item, item.order));
    });
    return Y.encodeStateAsUpdate(ydoc);
  } finally {
    ydoc.destroy();
  }
};

/**
 * The board of a whole state that may come from anyone, written afresh with
 * only the entries an item has, or `null` when something on it does not
 * read. What a reader skips would otherwise still reach everyone who syncs
 * the board: a card's copied content, or text deleted long ago. Throws on
 * bytes Yjs cannot apply.
 */
export const rebuildWhiteboardYjsUpdate = (update: Uint8Array): Uint8Array | null => {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, update);
    const board = readWhiteboardFromYDoc(ydoc);
    return board.items.length < itemsOf(ydoc).size ? null : whiteboardToYjsUpdate(board);
  } finally {
    ydoc.destroy();
  }
};
