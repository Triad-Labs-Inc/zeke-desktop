import {
  addWhiteboardItems,
  type NewWhiteboardItem,
  packWhiteboardPoints,
  readWhiteboardFromYDoc,
} from "@zeke/doc-format/whiteboardEditing";
import type { DocBoardCursor } from "@zeke/shared/docSyncProtocol";
import {
  type WhiteboardBox,
  type WhiteboardCardTarget,
  type WhiteboardItem,
  whiteboardMaxTextLength,
} from "@zeke/shared/whiteboard";
import * as Y from "yjs";
import { BoardController, type BoardControllerOptions } from "../src/boardController.ts";
import type { BoardCard, BoardCardContent, BoardCardHost } from "../src/cards.ts";
import { storedBytesOf } from "../src/fullness.ts";
import type { PointerInput } from "../src/gestures.ts";
import type { MeasureText } from "../src/textLayout.ts";

/** Every letter half its size wide, a little wider in the handwriting font. */
export const measure: MeasureText = (text, font) =>
  text.length * (font.family.includes("Shantell") ? 0.55 : 0.5);

export const sticky = (
  id: string,
  x: number,
  y: number,
  more: { text?: string; size?: number } = {},
): NewWhiteboardItem => ({
  id,
  type: "sticky",
  box: [x, y, more.size ?? 100, more.size ?? 100],
  color: "yellow",
  text: more.text ?? "",
});

export const pen = (id: string, points: ReadonlyArray<readonly [number, number]>, width = 5) =>
  ({
    id,
    type: "pen",
    color: "ink",
    width,
    ...packWhiteboardPoints(points.map(([x, y]) => [x, y, 0.5])),
  }) satisfies NewWhiteboardItem;

const arrowEnd = (at: string | readonly [number, number]) =>
  typeof at === "string" ? { itemId: at, at: [0, 0] as const } : { itemId: null, at };

export const arrow = (
  id: string,
  from: string | readonly [number, number],
  to: string | readonly [number, number],
): NewWhiteboardItem => {
  return { id, type: "arrow", color: "ink", from: arrowEnd(from), to: arrowEnd(to) };
};

export const boardWith = (items: ReadonlyArray<NewWhiteboardItem>): Y.Doc => {
  const ydoc = new Y.Doc();
  addWhiteboardItems(ydoc, items);
  return ydoc;
};

const net = Symbol("net");

/** A second copy of `ydoc`; `sync` carries what each lacks to the other. */
export const copyOf = (ydoc: Y.Doc): { readonly other: Y.Doc; readonly sync: () => void } => {
  const other = new Y.Doc();
  const sync = () => {
    Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc, Y.encodeStateVector(other)), net);
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(other, Y.encodeStateVector(ydoc)), net);
  };
  sync();
  return { other, sync };
};

export interface TestBoard {
  readonly ydoc: Y.Doc;
  readonly controller: BoardController;
  readonly sent: Array<DocBoardCursor | null>;
  /** How many transactions changed the document since the last call. */
  readonly writes: () => number;
  readonly item: (id: string) => WhiteboardItem | undefined;
  readonly box: (id: string) => WhiteboardBox | undefined;
  readonly items: () => ReadonlyArray<WhiteboardItem>;
}

/** A window 1000 by 800 on the board, at 100% with the board's origin in its corner. */
export const openBoard = (
  ydoc: Y.Doc,
  options: Partial<BoardControllerOptions> & { readonly canEdit?: boolean } = {},
): TestBoard => {
  const sent: Array<DocBoardCursor | null> = [];
  const controller = new BoardController({
    ydoc,
    boardId: "board",
    canEdit: true,
    measure,
    onCursor: (cursor) => sent.push(cursor),
    ...options,
  });
  controller.setSize({ width: 1000, height: 800 });
  controller.setView({ x: 0, y: 0, zoom: 1 });
  let writes = 0;
  ydoc.on("update", () => {
    writes += 1;
  });
  const items = () => readWhiteboardFromYDoc(ydoc).items;
  const item = (id: string) => items().find((each) => each.id === id);
  return {
    ydoc,
    controller,
    sent,
    writes: () => {
      const count = writes;
      writes = 0;
      return count;
    },
    item,
    box: (id) => {
      const found = item(id);
      return found === undefined || found.type === "arrow" ? undefined : found.box;
    },
    items,
  };
};

/** The item `id`, which has to be a `type`. */
export const itemOf = <Type extends WhiteboardItem["type"]>(
  board: { readonly items: () => ReadonlyArray<WhiteboardItem> },
  id: string,
  type: Type,
): Extract<WhiteboardItem, { type: Type }> => {
  const isOne = (item: WhiteboardItem): item is Extract<WhiteboardItem, { type: Type }> =>
    item.id === id && item.type === type;
  const found = board.items().find(isOne);
  if (found === undefined) throw new Error(`No ${type} ${id}`);
  return found;
};

export const at = (x: number, y: number, more: Partial<PointerInput> = {}): PointerInput => ({
  x,
  y,
  shift: false,
  alt: false,
  pressure: null,
  ...more,
});

export type Place = readonly [x: number, y: number];

/** Presses at `from` and moves to `to` in a few steps, without letting go. */
export const press = (
  controller: BoardController,
  [x, y]: Place,
  to: Place,
  more: Partial<PointerInput> = {},
) => {
  controller.pointerDown(at(x, y, more));
  for (const share of [0.25, 0.5, 0.75, 1]) {
    controller.pointerMove(at(x + (to[0] - x) * share, y + (to[1] - y) * share, more));
  }
};

export const drag = (
  controller: BoardController,
  from: Place,
  to: Place,
  more: Partial<PointerInput> = {},
) => {
  press(controller, from, to, more);
  controller.pointerUp(at(to[0], to[1], more));
};

export const click = (
  controller: BoardController,
  x: number,
  y: number,
  more: Partial<PointerInput> = {},
) => {
  controller.pointerDown(at(x, y, more));
  controller.pointerUp(at(x, y, more));
};

/** Stickies that take `bytes`, or hardly less, in the document the server keeps, with `items` among them. */
export const filledBoard = (bytes: number, items: ReadonlyArray<NewWhiteboardItem> = []): Y.Doc => {
  const long = whiteboardMaxTextLength;
  const fill = (i: number) => sticky(`fill${i}`, 0, 2_000, { text: "x".repeat(long) });
  const fillBytes =
    storedBytesOf(boardWith([fill(100), fill(101)])) - storedBytesOf(boardWith([fill(100)]));
  const withLast = (count: number, last: number) =>
    boardWith([
      ...items,
      ...Array.from({ length: count }, (_, i) => fill(i)),
      sticky("last", 0, 2_000, { text: "x".repeat(last) }),
    ]);
  let count = 0;
  let last = 1_000;
  for (let tries = 0; tries < 8; tries += 1) {
    const ydoc = withLast(count, last);
    const missing = bytes - storedBytesOf(ydoc);
    if (missing >= 0 && missing < 50) return ydoc;
    // A little below what is missing: more items make the others' order keys a little longer.
    last += missing - 25;
    // What the last cannot hold goes into others.
    const more = Math.floor(last / fillBytes);
    count += more;
    last = Math.min(last - more * fillBytes, long);
  }
  throw new Error("The board could not be filled so far.");
};

const docId = "11111111-1111-4111-8111-111111111111";

export const cardItem = (
  id: string,
  target: WhiteboardCardTarget = { kind: "doc", docId },
  box: WhiteboardBox = [0, 0, 320, 220],
): NewWhiteboardItem => ({ id, type: "card", box, target });

export const cardContent = (more: Partial<BoardCardContent> = {}): BoardCardContent => ({
  title: "Exit interviews",
  place: "Doc",
  body: { kind: "text", text: "I set it up alone and never saw why my team would want it." },
  footer: { text: "Edited 2 hours ago", isNew: false },
  label: "Doc, Exit interviews",
  ...more,
});

export const ready = (more: Partial<BoardCardContent> = {}): BoardCard => ({
  status: "ready",
  content: cardContent(more),
});

/** A host whose cards all show `card`, until `set` gives them another. */
export const fakeCards = (first: BoardCard = { status: "loading" }) => {
  let card = first;
  const listeners = new Set<() => void>();
  const shown: Array<ReadonlyArray<WhiteboardCardTarget>> = [];
  const opened: Array<WhiteboardCardTarget> = [];
  const host: BoardCardHost = {
    get: () => card,
    show: (targets) => void shown.push(targets),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    open: (target) => void opened.push(target),
    readLink: () => Promise.resolve(null),
    search: (_query, onFound) => {
      onFound({ results: [], isSearching: false, problem: null });
      return () => undefined;
    },
    choices: () => null,
  };
  return {
    host,
    shown,
    opened,
    set: (next: BoardCard) => {
      card = next;
      for (const listener of listeners) listener();
    },
  };
};
