import { formatVersionMarkerKey } from "./yjsUpdateFormat.ts";

/**
 * How a whiteboard is kept in a Yjs document. `whiteboardYjsRead.ts` reads
 * it and `whiteboardYjs.ts` writes it; the item types are
 * `@zeke/shared/whiteboard`.
 *
 * Root types:
 *
 * - `whiteboard` (Y.Map): `look`, one value for the whole board, and
 *   `formatVersion.<n>: true`, written only by a format `<n>` newer than
 *   the first ({@link whiteboardFormatVersionKey}).
 * - `items` (Y.Map): item id to the item's Y.Map, made once, under a random
 *   id, by whoever adds it. Deleting an item deletes its map, so an edit
 *   sent at the same time names nothing and cannot bring it back.
 * - `commentAnchors` (Y.Map): comment id to where the comment stands,
 *   written by the doc room only, outside undo
 *   (`whiteboardCommentAnchors.ts`).
 *
 * An item's Y.Map holds `type`, `order`, and one entry per property, so two
 * people changing different properties of one item both keep theirs.
 *
 * - `box` is one value, `[x, y, width, height]`: Yjs keeps a record of
 *   every overwritten entry, and four entries for one drag would grow a
 *   busy board several times faster. A drag is written once, on drop;
 *   until then it is presence (`DocBoardCursor`).
 * - `text` is a Y.Text made with its item, so two people type in one
 *   sticky. It is never replaced by another: that would drop the other
 *   person's typing.
 * - `order` is a text key between its neighbours' (`whiteboardOrder.ts`),
 *   so reordering writes only the items moved.
 * - An arrow has no box. Each end (`from`, `to`) is one value: the item it
 *   points at, and the place it falls back to once that item is gone.
 * - A stroke's `points` are packed bytes placed within its `box`
 *   (`whiteboardPen.ts`), so moving or resizing one writes only the box.
 * - A card's `target` holds ids only (`WhiteboardCardTarget`). Content
 *   copied here would reach everyone with the board, whatever their access
 *   to what the card shows.
 *
 * The reader skips an item it cannot read and never repairs it, so a newer
 * app's item stays whole through an older app's edits, as does an entry
 * the reader does not know.
 */

export const whiteboardRootNames = {
  meta: "whiteboard",
  items: "items",
  commentAnchors: "commentAnchors",
} as const;

/** The `whiteboard` map entry a format `version` newer than the first sets to `true`. */
export const whiteboardFormatVersionKey = formatVersionMarkerKey;

/** The `whiteboard` map entry holding the board's look. */
export const whiteboardLookKey = "look";

/** The entries of an item's Y.Map. */
export const whiteboardItemKeys = {
  type: "type",
  order: "order",
  box: "box",
  color: "color",
  text: "text",
  fontSize: "fontSize",
  shape: "shape",
  from: "from",
  to: "to",
  width: "width",
  points: "points",
  assetId: "assetId",
  target: "target",
} as const;
