import type { WhiteboardItem } from "@zeke/shared/whiteboard";
import * as Y from "yjs";
import {
  packWhiteboardPoints,
  type Whiteboard,
  whiteboardOrderKeysBetween,
  whiteboardToYjsUpdate,
} from "../src/whiteboard.ts";

type Unordered<Item> = Item extends unknown ? Omit<Item, "order"> : never;

/** A board of `items`, back to front as given. */
export const boardOf = (
  items: ReadonlyArray<Unordered<WhiteboardItem>>,
  look: Whiteboard["look"] = "clean",
): Whiteboard => {
  const orders = whiteboardOrderKeysBetween(null, null, items.length);
  return {
    look,
    items: items.map((item, index) => ({ ...item, order: orders[index]! })),
    unreadable: 0,
  };
};

export const docOfBoard = (board: Whiteboard): Y.Doc => {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, whiteboardToYjsUpdate(board));
  return ydoc;
};

export const cardDocId = "aaaaaaaa-1111-4111-8111-111111111111";
export const assetId = "bbbbbbbb-2222-4222-8222-222222222222";

const stroke = packWhiteboardPoints([
  [10, 10, 0.5],
  [30, 25, 0.75],
  [50, 10, 1],
]);

/** One item of every type. */
export const everyItemBoard: Whiteboard = boardOf(
  [
    { id: "frame", type: "frame", box: [0, 0, 800, 600], color: "white", text: "Launch" },
    { id: "sticky", type: "sticky", box: [20, 20, 160, 160], color: "yellow", text: "Ship it" },
    { id: "text", type: "text", box: [200, 20, 300, 40], color: "ink", fontSize: 32, text: "Plan" },
    {
      id: "shape",
      type: "shape",
      box: [200, 100, 120, 80],
      shape: "diamond",
      color: "white",
      text: "Ready?",
    },
    {
      id: "arrow",
      type: "arrow",
      color: "ink",
      from: { itemId: "sticky", at: [180, 100] },
      to: { itemId: "shape", at: [200, 140] },
    },
    { id: "pen", type: "pen", box: stroke.box, color: "ink", width: 5, points: stroke.points },
    { id: "picture", type: "picture", box: [400, 100, 200, 150], assetId },
    {
      id: "card",
      type: "card",
      box: [400, 300, 240, 160],
      target: { kind: "doc", docId: cardDocId },
    },
  ],
  "sketchy",
);

/**
 * A realistic busy board of `items` items, in the plan's mix: half
 * stickies, a tenth each of text, shapes and arrows, and a fifth pen
 * strokes of 60 points.
 */
export const busyBoard = (items: number): Whiteboard =>
  boardOf(
    Array.from({ length: items }, (_, index): Unordered<WhiteboardItem> => {
      const id = `item${String(index).padStart(8, "0")}`;
      const x = (index % 40) * 200;
      const y = Math.floor(index / 40) * 200;
      switch (index % 10) {
        case 5:
          return {
            id,
            type: "text",
            box: [x, y, 180, 40],
            color: "ink",
            fontSize: 24,
            text: "What we heard from customers",
          };
        case 6:
          return {
            id,
            type: "shape",
            box: [x, y, 160, 100],
            shape: "rect",
            color: "white",
            text: "Decide",
          };
        case 7:
          return {
            id,
            type: "arrow",
            color: "ink",
            from: { itemId: `item${String(index - 1).padStart(8, "0")}`, at: [x, y] },
            to: { itemId: `item${String(index - 2).padStart(8, "0")}`, at: [x + 100, y + 50] },
          };
        case 8:
        case 9: {
          const { box, points } = packWhiteboardPoints(
            Array.from({ length: 60 }, (_point, step) => [
              x + step * 2,
              y + Math.sin((step + index) / 6) * 40,
              0.5,
            ]),
          );
          return { id, type: "pen", box, color: "ink", width: 5, points };
        }
        default:
          return {
            id,
            type: "sticky",
            box: [x, y, 160, 160],
            color: "yellow",
            text: "Interview five more teams about how they plan",
          };
      }
    }),
  );
