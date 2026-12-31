import type { StudioBoardBody } from "@zeke/shared/studioBoards";
import {
  type WhiteboardBox,
  type WhiteboardItem,
  whiteboardMaxItems,
  type WhiteboardPoint,
} from "@zeke/shared/whiteboard";
import type * as Y from "yjs";
import { studioBoardToYDoc } from "./whiteboardFile.ts";
import { compareWhiteboardOrder } from "./whiteboardOrder.ts";
import { whiteboardLookKey, whiteboardRootNames } from "./whiteboardYjsLayout.ts";
import { readWhiteboardItem } from "./whiteboardYjsRead.ts";
import { isYMap } from "./yjsEntries.ts";

/** Where things are on a private whiteboard, for the code that reads and changes it without a canvas. */

export type BoardItems = ReadonlyMap<string, WhiteboardItem>;

const middleOf = ([x, y, width, height]: WhiteboardBox): WhiteboardPoint => [
  x + width / 2,
  y + height / 2,
];

/** The box around `boxes`; `null` for none. */
export const boxAround = (boxes: ReadonlyArray<WhiteboardBox>): WhiteboardBox | null => {
  if (boxes.length === 0) return null;
  let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y, width, height] of boxes) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x + width);
    bottom = Math.max(bottom, y + height);
  }
  return [left, top, right - left, bottom - top];
};

/** Where an item is; for an arrow, the box between its two ends. */
export const placeOf = (items: BoardItems, item: WhiteboardItem): WhiteboardBox => {
  if (item.type !== "arrow") return item.box;
  const [from, to] = [item.from, item.to].map(({ itemId, at }): WhiteboardBox => {
    const target = itemId === null ? undefined : items.get(itemId);
    const [x, y] = target === undefined || target.type === "arrow" ? at : middleOf(target.box);
    return [x, y, 0, 0];
  });
  return boxAround([from!, to!])!;
};

/** An item lies in another when its middle does and it is not the larger, as on the canvas. */
export const liesIn = (inner: WhiteboardBox, outer: WhiteboardBox): boolean => {
  const [x, y] = middleOf(inner);
  return (
    inner[2] <= outer[2] &&
    inner[3] <= outer[3] &&
    x >= outer[0] &&
    x <= outer[0] + outer[2] &&
    y >= outer[1] &&
    y <= outer[1] + outer[3]
  );
};

/** `ids` with whatever lies in the frames among them: what moves together. */
export const withContents = (items: BoardItems, ids: Iterable<string>): Set<string> => {
  const all = new Set(ids);
  // A set also visits what is added to it on the way, so frames within frames are covered.
  for (const id of all) {
    const frame = items.get(id);
    if (frame?.type !== "frame") continue;
    for (const item of items.values()) {
      if (!all.has(item.id) && liesIn(placeOf(items, item), frame.box)) all.add(item.id);
    }
  }
  return all;
};

const area = ([, , width, height]: WhiteboardBox) => width * height;

/** The smallest frame each item lies in, by the item's id. */
export const framesAround = (items: BoardItems): ReadonlyMap<string, string> => {
  const frames = [...items.values()]
    .flatMap((item) => (item.type === "frame" ? [item] : []))
    .sort((a, b) => area(a.box) - area(b.box) || (a.id < b.id ? -1 : 1));
  // Each item is held against every frame, and someone can put thousands of both on a board: plain
  // numbers side by side make that a tenth of a second and not many.
  const side = (at: 0 | 1 | 2 | 3) => Float64Array.from(frames, ({ box }) => box[at]);
  const [lefts, tops, widths, heights] = [side(0), side(1), side(2), side(3)];
  const placeAmong = new Map(frames.map(({ id }, at) => [id, at]));
  const around = new Map<string, string>();
  for (const item of items.values()) {
    const place = placeOf(items, item);
    const [, , width, height] = place;
    const [x, y] = middleOf(place);
    // A frame lies only in one that comes after it, so of two in the same place not each in the other.
    for (let at = (placeAmong.get(item.id) ?? -1) + 1; at < frames.length; at += 1) {
      // As `liesIn` says it.
      if (
        y >= tops[at]! &&
        y <= tops[at]! + heights[at]! &&
        x >= lefts[at]! &&
        x <= lefts[at]! + widths[at]! &&
        width <= widths[at]! &&
        height <= heights[at]!
      ) {
        around.set(item.id, frames[at]!.id);
        break;
      }
    }
  }
  return around;
};

/** Row by row from the top, each row from the left. */
export const inRows = <Placed extends { readonly id: string; readonly box: WhiteboardBox }>(
  placed: ReadonlyArray<Placed>,
): Array<Placed> => {
  const byTop = [...placed].sort(
    (a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0] || (a.id < b.id ? -1 : 1),
  );
  const rows: Array<Array<Placed>> = [];
  let rowEnds = -Infinity;
  for (const each of byTop) {
    if (each.box[1] < rowEnds) {
      rows[rows.length - 1]!.push(each);
      continue;
    }
    rows.push([each]);
    rowEnds = each.box[1] + Math.min(each.box[3], 400) / 2;
  }
  return rows.flatMap((row) => row.sort((a, b) => a.box[0] - b.box[0] || (a.id < b.id ? -1 : 1)));
};

/** A checked board as an edit works on it: its Yjs document, and its items read once. */
export class StudioBoardDraft {
  readonly ydoc: Y.Doc;
  readonly stored: Y.Map<unknown>;
  readonly items = new Map<string, WhiteboardItem>();

  constructor(body: StudioBoardBody) {
    this.ydoc = studioBoardToYDoc(body);
    this.stored = this.ydoc.getMap<unknown>(whiteboardRootNames.items);
    this.reread(this.stored.keys());
  }

  /** Reads `ids` again after they were written. */
  reread(ids: Iterable<string>): void {
    for (const id of ids) {
      const item = readWhiteboardItem(id, this.stored.get(id));
      if (item === null) this.items.delete(id);
      else this.items.set(id, item);
    }
  }
}

/**
 * Of the items `ids` names, those that show best what changed, in reading
 * order: a frame stands for what lies in it.
 */
export const outermostBoardItems = (
  body: StudioBoardBody,
  ids: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const items = readBoardItems(body);
  const frames = framesAround(items);
  const named = new Set(ids);
  const isInside = (id: string) => {
    let frame = frames.get(id);
    for (let depth = 0; frame !== undefined && depth < 100; depth += 1) {
      if (named.has(frame)) return true;
      frame = frames.get(frame);
    }
    return false;
  };
  const shown = [...named].flatMap((id) => {
    const item = items.get(id);
    return item === undefined || isInside(id) ? [] : [{ id, box: placeOf(items, item) }];
  });
  return inRows(shown).map(({ id }) => id);
};

/** Every readable item of a checked board. */
export const readBoardItems = (body: StudioBoardBody): BoardItems => {
  const draft = new StudioBoardDraft(body);
  draft.ydoc.destroy();
  return draft.items;
};

/** What an agent is told of a board, however it is kept. */
export interface BoardRead {
  readonly look: unknown;
  /** By id, in the order of their ids. */
  readonly items: BoardItems;
  /** How many entries did not read as an item. */
  readonly unreadable: number;
  /** How many are past what a board holds, which no app shows. */
  readonly tooMany: number;
}

/** {@link readBoardItems} of an open document, and no more of them than any app shows. */
export const readBoard = (ydoc: Y.Doc): BoardRead => {
  const readable: Array<WhiteboardItem> = [];
  let unreadable = 0;
  for (const [id, value] of ydoc.getMap<unknown>(whiteboardRootNames.items).entries()) {
    const item = readWhiteboardItem(id, value);
    if (item !== null) readable.push(item);
    else if (isYMap(value)) unreadable += 1;
  }
  const items = readable.sort(compareWhiteboardOrder).slice(0, whiteboardMaxItems);
  return {
    look: ydoc.getMap<unknown>(whiteboardRootNames.meta).get(whiteboardLookKey),
    items: new Map(items.sort((a, b) => (a.id < b.id ? -1 : 1)).map((item) => [item.id, item])),
    unreadable,
    tooMany: readable.length - items.length,
  };
};
