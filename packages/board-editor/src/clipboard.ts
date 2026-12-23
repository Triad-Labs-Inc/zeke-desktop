import {
  newWhiteboardItemId,
  type NewWhiteboardItem,
  whiteboardFromYjsUpdate,
  whiteboardToYjsUpdate,
} from "@zeke/doc-format/whiteboardEditing";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import {
  type WhiteboardArrowEnd,
  type WhiteboardItem,
  whiteboardMaxCoordinate,
} from "@zeke/shared/whiteboard";
import { arrowBounds, arrowCurveOf } from "./arrowCurve.ts";
import type { BoardModel } from "./boardModel.ts";
import { type Bounds, boundsAround, boundsOfBox, clamp } from "./geometry.ts";
import { withFrameContents } from "./placement.ts";

/**
 * Copies of items, for duplicating and for the clipboard. What is pasted
 * may come from anywhere, so it is read exactly as a board's own document
 * is: what does not read as an item within every limit is left out.
 */

/** The clipboard's name for copied items. */
export const boardClipboardType = "application/x-zeke-board-items";

/** The items copied, back to front, and the board they are from. */
export interface CopiedItems {
  readonly boardId: string | null;
  readonly items: ReadonlyArray<WhiteboardItem>;
}

/**
 * The items `ids` name, with what lies in their frames. An arrow's free
 * places are set to where it is drawn, for when its items do not come along.
 */
export const copyItems = (
  model: BoardModel,
  ids: Iterable<string>,
): ReadonlyArray<WhiteboardItem> => {
  const chosen = withFrameContents(model, ids);
  return model.ordered.flatMap(({ id, item }): ReadonlyArray<WhiteboardItem> => {
    if (!chosen.has(id)) return [];
    if (item.type !== "arrow") return [item];
    const { start, end } = model.curveOf(item);
    return [{ ...item, from: { ...item.from, at: start }, to: { ...item.to, at: end } }];
  });
};

/**
 * `items` under new ids, moved by `dx`, `dy`. An arrow's end follows its
 * item's copy; one whose item was not copied stays at it when `holds` says
 * the board has it, and is let go otherwise.
 */
export const renewedItems = (
  items: ReadonlyArray<WhiteboardItem>,
  dx: number,
  dy: number,
  holds: (itemId: string) => boolean,
): ReadonlyArray<NewWhiteboardItem> => {
  const ids = new Map(items.map((item) => [item.id, newWhiteboardItemId()]));
  const renewedEnd = ({ itemId, at }: WhiteboardArrowEnd): WhiteboardArrowEnd => {
    const kept = itemId === null ? undefined : (ids.get(itemId) ?? (holds(itemId) ? itemId : null));
    return { itemId: kept ?? null, at: [at[0] + dx, at[1] + dy] };
  };
  return items.map(({ order: _order, ...item }): NewWhiteboardItem => {
    const id = ids.get(item.id)!;
    if (item.type === "arrow") {
      return { ...item, id, from: renewedEnd(item.from), to: renewedEnd(item.to) };
    }
    const [x, y, width, height] = item.box;
    return { ...item, id, box: [x + dx, y + dy, width, height] };
  });
};

export const boundsOfItems = (items: ReadonlyArray<WhiteboardItem>): Bounds | null => {
  const byId = new Map(items.map((item) => [item.id, item]));
  return boundsAround(
    items.map((item) =>
      item.type === "arrow"
        ? arrowBounds(
            arrowCurveOf(item, (id) => {
              const target = byId.get(id);
              return target === undefined || target.type === "arrow"
                ? null
                : { box: target.box, shape: "rect" };
            }),
          )
        : boundsOfBox(item.box),
    ),
  );
};

/** How far to move what lies from `low` to `high` so its middle is at `to`, or as near as the board goes. */
const shiftAlong = (low: number, high: number, to: number) => {
  const room = Math.max(0, whiteboardMaxCoordinate - (high - low) / 2);
  return clamp(to, -room, room) - (low + high) / 2;
};

/** How far to move `bounds` so its middle is at `x`, `y`, all of it still on the board. */
export const shiftToMiddle = (
  bounds: Bounds,
  [x, y]: readonly [number, number],
): readonly [number, number] => [
  shiftAlong(bounds.left, bounds.right, x),
  shiftAlong(bounds.top, bounds.bottom, y),
];

const toBase64 = (bytes: Uint8Array): string => {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(text);
};

const fromBase64 = (text: string): Uint8Array =>
  Uint8Array.from(atob(text), (character) => character.charCodeAt(0));

export const encodeCopiedItems = ({ boardId, items }: CopiedItems): string =>
  JSON.stringify({ boardId, items: toBase64(whiteboardToYjsUpdate({ look: "clean", items })) });

/** The longest clipboard text read: a whole board's worth, in base64. */
const maxClipboardLength = Math.ceil((docMaxEncodedBytes * 4) / 3) + 1_000;

/** The items `text` holds; `null` when it holds none that read. */
export const decodeCopiedItems = (text: string): CopiedItems | null => {
  if (text === "" || text.length > maxClipboardLength) return null;
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) return null;
    const boardId: unknown = Reflect.get(value, "boardId");
    const packed: unknown = Reflect.get(value, "items");
    if (typeof packed !== "string") return null;
    const { items } = whiteboardFromYjsUpdate(fromBase64(packed));
    return items.length === 0
      ? null
      : { boardId: typeof boardId === "string" ? boardId : null, items };
  } catch {
    return null;
  }
};

/** What another app gets of copied items: their words, one item to a paragraph. */
export const plainTextOf = (items: ReadonlyArray<WhiteboardItem>): string =>
  items
    .flatMap((item) => ("text" in item && item.text.trim() !== "" ? [item.text.trim()] : []))
    .join("\n\n");

/** Pasted text no longer than this becomes a sticky; longer text stands on the board. */
const longestStickyPaste = 240;

export const pastedTextKind = (text: string): "sticky" | "text" =>
  text.length <= longestStickyPaste ? "sticky" : "text";
