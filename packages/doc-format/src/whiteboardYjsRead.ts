import { isSafeAssetRefId } from "@zeke/shared/studioSlidesElementValidation";
import { keepWholeCharacters } from "@zeke/shared/studioSlidesPlainText";
import { toWellFormedText } from "@zeke/shared/wellFormedText";
import {
  isWhiteboardCoordinate,
  isWhiteboardItemId,
  readWhiteboardCardTarget,
  type WhiteboardArrowEnd,
  type WhiteboardBox,
  type WhiteboardColor,
  whiteboardColors,
  whiteboardDefaultFontSize,
  whiteboardDefaultPenWidth,
  type WhiteboardItem,
  type WhiteboardLook,
  whiteboardLooks,
  whiteboardMaxFontSize,
  whiteboardMaxItems,
  whiteboardMaxPenWidth,
  whiteboardMaxSize,
  whiteboardMaxTextLength,
  whiteboardMinFontSize,
  whiteboardShapes,
} from "@zeke/shared/whiteboard";
import * as Y from "yjs";
import { compareWhiteboardOrder, isWhiteboardOrderKey } from "./whiteboardOrder.ts";
import { isPackedWhiteboardPoints } from "./whiteboardPen.ts";
import {
  whiteboardItemKeys,
  whiteboardLookKey,
  whiteboardRootNames,
} from "./whiteboardYjsLayout.ts";
import { isYMap, yTextAt } from "./yjsEntries.ts";

/** Reading a whiteboard from its Yjs layout (`whiteboardYjsLayout.ts`). */

/** A whiteboard as it reads now. */
export interface Whiteboard {
  readonly look: WhiteboardLook;
  /** Back to front. */
  readonly items: ReadonlyArray<WhiteboardItem>;
  /**
   * How many entries of the board did not read as an item: a newer app's,
   * or broken. They stay in the document.
   */
  readonly unreadable: number;
}

const isSize = (value: unknown): value is number =>
  typeof value === "number" && value >= 0 && value <= whiteboardMaxSize;

const readBox = (value: unknown): WhiteboardBox | null => {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const [x, y, width, height] = value as ReadonlyArray<unknown>;
  return isWhiteboardCoordinate(x) && isWhiteboardCoordinate(y) && isSize(width) && isSize(height)
    ? [x, y, width, height]
    : null;
};

const readEnd = (value: unknown): WhiteboardArrowEnd | null => {
  if (typeof value !== "object" || value === null) return null;
  const at: unknown = Reflect.get(value, "at");
  const itemId: unknown = Reflect.get(value, "itemId");
  if (!Array.isArray(at) || at.length !== 2) return null;
  const [x, y] = at as ReadonlyArray<unknown>;
  if (!isWhiteboardCoordinate(x) || !isWhiteboardCoordinate(y)) return null;
  return { itemId: isWhiteboardItemId(itemId) ? itemId : null, at: [x, y] };
};

const readText = (map: Y.Map<unknown>): string | null => {
  const text = yTextAt(map, whiteboardItemKeys.text);
  return text === undefined
    ? null
    : toWellFormedText(keepWholeCharacters(text.toJSON(), whiteboardMaxTextLength));
};

const readColor = (map: Y.Map<unknown>, fallback: WhiteboardColor): WhiteboardColor => {
  const value = map.get(whiteboardItemKeys.color);
  return whiteboardColors.find((color) => color === value) ?? fallback;
};

const readNumber = (value: unknown, min: number, max: number, fallback: number): number =>
  typeof value === "number" && value >= min && value <= max ? value : fallback;

/**
 * The item `id` with the entries `value` holds, or `null` when it does not
 * read as one: not a Y.Map, no usable id, order, type or place, or without
 * what its type is nothing without (its text, a stroke's points, a
 * picture's image, a card's target). A look that does not read (a colour, a
 * font size) falls back to its default instead. Never throws, never writes.
 * An arrow's ends are as stored: {@link readWhiteboardFromYDoc} frees those
 * whose item is gone.
 */
export const readWhiteboardItem = (id: string, value: unknown): WhiteboardItem | null => {
  if (!isWhiteboardItemId(id) || !isYMap(value)) return null;
  const order = value.get(whiteboardItemKeys.order);
  if (!isWhiteboardOrderKey(order)) return null;
  const type = value.get(whiteboardItemKeys.type);
  if (type === "arrow") {
    const from = readEnd(value.get(whiteboardItemKeys.from));
    const to = readEnd(value.get(whiteboardItemKeys.to));
    return from === null || to === null
      ? null
      : { id, order, type, color: readColor(value, "ink"), from, to };
  }
  const box = readBox(value.get(whiteboardItemKeys.box));
  if (box === null) return null;
  switch (type) {
    case "sticky": {
      const text = readText(value);
      return text === null
        ? null
        : { id, order, type, box, color: readColor(value, "yellow"), text };
    }
    case "text": {
      const text = readText(value);
      return text === null
        ? null
        : {
            id,
            order,
            type,
            box,
            color: readColor(value, "ink"),
            fontSize: readNumber(
              value.get(whiteboardItemKeys.fontSize),
              whiteboardMinFontSize,
              whiteboardMaxFontSize,
              whiteboardDefaultFontSize,
            ),
            text,
          };
    }
    case "shape": {
      const stored = value.get(whiteboardItemKeys.shape);
      const shape = whiteboardShapes.find((known) => known === stored);
      const text = readText(value);
      return shape === undefined || text === null
        ? null
        : { id, order, type, box, shape, color: readColor(value, "white"), text };
    }
    case "pen": {
      const points = value.get(whiteboardItemKeys.points);
      return isPackedWhiteboardPoints(points)
        ? {
            id,
            order,
            type,
            box,
            color: readColor(value, "ink"),
            width: readNumber(
              value.get(whiteboardItemKeys.width),
              0.25,
              whiteboardMaxPenWidth,
              whiteboardDefaultPenWidth,
            ),
            points,
          }
        : null;
    }
    case "picture": {
      const assetId = value.get(whiteboardItemKeys.assetId);
      return isSafeAssetRefId(assetId) ? { id, order, type, box, assetId } : null;
    }
    case "frame": {
      const text = readText(value);
      return text === null
        ? null
        : { id, order, type, box, color: readColor(value, "white"), text };
    }
    case "card": {
      const target = readWhiteboardCardTarget(value.get(whiteboardItemKeys.target));
      return target === null ? null : { id, order, type, box, target };
    }
    default:
      return null;
  }
};

const withLiveEnd = (end: WhiteboardArrowEnd, ids: ReadonlySet<string>): WhiteboardArrowEnd =>
  end.itemId === null || ids.has(end.itemId) ? end : { itemId: null, at: end.at };

/**
 * The whiteboard `ydoc` holds, without writing to it. Never throws: what
 * does not read is counted in `unreadable` and skipped, and past
 * `whiteboardMaxItems` the items at the front are not read, the same ones
 * on every client. An arrow's end whose item is not among those read is
 * free, at its fallback place.
 */
export const readWhiteboardFromYDoc = (ydoc: Y.Doc): Whiteboard => {
  const look = ydoc.getMap<unknown>(whiteboardRootNames.meta).get(whiteboardLookKey);
  const read: Array<WhiteboardItem> = [];
  let unreadable = 0;
  for (const [id, value] of ydoc.getMap<unknown>(whiteboardRootNames.items).entries()) {
    const item = readWhiteboardItem(id, value);
    if (item === null) unreadable += 1;
    else read.push(item);
  }
  const items = read.sort(compareWhiteboardOrder).slice(0, whiteboardMaxItems);
  const targets = new Set(items.filter((item) => item.type !== "arrow").map((item) => item.id));
  return {
    look: whiteboardLooks.find((known) => known === look) ?? "clean",
    items: items.map((item) =>
      item.type === "arrow"
        ? { ...item, from: withLiveEnd(item.from, targets), to: withLiveEnd(item.to, targets) }
        : item,
    ),
    unreadable,
  };
};

/** The whiteboard a whole Yjs state holds. Throws on bytes Yjs cannot apply. */
export const whiteboardFromYjsUpdate = (update: Uint8Array): Whiteboard => {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, update);
    return readWhiteboardFromYDoc(ydoc);
  } finally {
    ydoc.destroy();
  }
};
