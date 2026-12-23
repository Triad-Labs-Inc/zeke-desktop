import { whiteboardColors, whiteboardShapes } from "./whiteboard.ts";

/**
 * The operations of `{ boardOps: [...] }` and what each takes, for the code
 * that applies them (`studioBoardOps.ts` in `@zeke/doc-format`) and for the
 * guide agents read, so neither knows a field the other does not.
 */

const colors = whiteboardColors.join(" | ");
const newId = "optional name for it, for later operations of this patch";
const at = "optional [x, y] of its top left corner; below everything when left out";
const items = "ids";
const gap = "optional space between them (16)";

export const studioBoardOpFields = {
  add_sticky: {
    text: "words",
    id: newId,
    color: `optional ${colors} (yellow)`,
    at,
    size: "optional [width, height] ([148, 148]); taller when the words need it",
  },
  add_text: {
    text: "a title or a line standing on the board, with no box",
    id: newId,
    fontSize: "optional 8 to 400 (24)",
    color: "optional color (ink)",
    at,
  },
  add_shape: {
    id: newId,
    shape: `optional ${whiteboardShapes.join(" | ")} (rect)`,
    text: "optional words",
    color: "optional color (white)",
    at,
    size: "optional [width, height] ([160, 100])",
  },
  add_frame: {
    title: "optional; shown above the frame",
    id: newId,
    color: "optional color (white)",
    at,
    size: "optional [width, height] ([480, 320])",
    items: "optional ids to put in it at once, as put_in_frame does",
    columns: "optional, for those items",
    gap,
  },
  add_arrow: {
    from: "an item's id, or [x, y]",
    to: "an item's id, or [x, y]",
    id: newId,
    color: "optional color (ink)",
  },
  move: {
    items: "ids; a frame takes along what lies in it",
    to: "[x, y] for the top left corner of them together",
    by: "[dx, dy], instead of to",
  },
  resize: { item: "id", size: "[width, height]", fontSize: "for a text, instead of size" },
  set_text: { item: "id of a sticky, text, shape or frame (its title)", text: "words" },
  set_color: { items, color: colors },
  reorder: { items, to: "front | back" },
  delete: { items: "ids; what lies in a frame stays, and arrows to an item come loose" },
  arrange: {
    items: "ids in reading order",
    columns: "optional; as many as there are items makes one row",
    at: "optional [x, y]; where they are now when left out",
    gap,
  },
  place: {
    items,
    beside: "id to put them to the right of",
    below: "id to put them under, instead of beside",
    gap: "optional (24)",
  },
  put_in_frame: {
    frame:
      "id; it grows to hold them, below what it holds already, and frames in its way move aside",
    items,
    columns: "optional; as many as fit when left out",
    gap,
  },
  tidy: {
    items: "optional ids to push apart where they overlap",
    frame: "optional id, for what lies in it; the whole board when both are left out",
    gap,
  },
} as const satisfies Readonly<Record<string, Readonly<Record<string, string>>>>;

export type StudioBoardOpName = keyof typeof studioBoardOpFields;
