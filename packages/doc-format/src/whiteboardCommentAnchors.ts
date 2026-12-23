import { isWhiteboardCoordinate, isWhiteboardItemId } from "@zeke/shared/whiteboard";
import type * as Y from "yjs";
import { whiteboardRootNames } from "./whiteboardYjsLayout.ts";
import { readWhiteboardItem } from "./whiteboardYjsRead.ts";
import { updateOfTransaction } from "./yjsEntries.ts";
import { stripRootFromYjsUpdate, type YjsRootKind } from "./yjsRootStrip.ts";

/**
 * Where a whiteboard's comments stand: on an item, which it follows, or at
 * a spot on the board. A comment's text, author, replies and mentions live
 * in Postgres only; the board's Yjs document holds just its anchor, in the
 * `commentAnchors` root map, keyed by the comment's id.
 *
 * The map is outside `whiteboardUndoScope`, so an editor's undo never takes
 * an anchor away. The doc room writes an anchor for the commenter
 * ({@link applyWhiteboardCommentAnchorToYDoc}), who may not send edits of
 * their own. An anchor whose item was deleted is left out when read, and
 * its comment stays listed without one.
 */

/** Where a comment stands: an item, or a spot. */
export type WhiteboardCommentPlace =
  { readonly itemId: string } | { readonly x: number; readonly y: number };

/** The longest comment id an anchor is kept under (a UUID is 36 characters). */
const commentIdMaxLength = 64;

/** The place `value` holds, with only its own fields, whether or not its item is still there. */
const storedPlace = (value: unknown): WhiteboardCommentPlace | null => {
  if (typeof value !== "object" || value === null) return null;
  const itemId: unknown = Reflect.get(value, "itemId");
  if (itemId !== undefined) return isWhiteboardItemId(itemId) ? { itemId } : null;
  const x: unknown = Reflect.get(value, "x");
  const y: unknown = Reflect.get(value, "y");
  return isWhiteboardCoordinate(x) && isWhiteboardCoordinate(y) ? { x, y } : null;
};

/** The place `value` holds when it still stands in `ydoc`; else `null`. */
const readPlace = (ydoc: Y.Doc, value: unknown): WhiteboardCommentPlace | null => {
  const place = storedPlace(value);
  if (place === null || !("itemId" in place)) return place;
  const stored = ydoc.getMap<unknown>(whiteboardRootNames.items).get(place.itemId);
  return readWhiteboardItem(place.itemId, stored) === null ? null : place;
};

/**
 * Anchors the comment `commentId` at `place`, in one transaction that
 * writes only its entry of the `commentAnchors` map, and returns just the
 * update that made (what the room stores and relays). `null`, with the
 * board untouched, when the item is not on the board, the spot is not on
 * it either, or the comment already has an anchor.
 */
export const applyWhiteboardCommentAnchorToYDoc = (
  ydoc: Y.Doc,
  place: WhiteboardCommentPlace,
  commentId: string,
): Uint8Array | null => {
  const anchors = ydoc.getMap<unknown>(whiteboardRootNames.commentAnchors);
  const entry = readPlace(ydoc, place);
  if (
    entry === null ||
    commentId.length === 0 ||
    commentId.length > commentIdMaxLength ||
    anchors.has(commentId)
  ) {
    return null;
  }
  return updateOfTransaction(ydoc, () => anchors.set(commentId, entry));
};

/**
 * Every comment anchor the board holds, by comment id, those on items
 * deleted since included: undoing the delete brings the item back under
 * its id, and its comments with it. For a reader that knows the items.
 */
export const storedWhiteboardCommentPlaces = (
  ydoc: Y.Doc,
): ReadonlyMap<string, WhiteboardCommentPlace> => {
  const places = new Map<string, WhiteboardCommentPlace>();
  for (const [commentId, value] of ydoc
    .getMap<unknown>(whiteboardRootNames.commentAnchors)
    .entries()) {
    const place = storedPlace(value);
    if (place !== null) places.set(commentId, place);
  }
  return places;
};

/** Every comment anchor that still stands on the board as it is now, by comment id. */
export const readWhiteboardCommentAnchors = (
  ydoc: Y.Doc,
): ReadonlyMap<string, WhiteboardCommentPlace> => {
  const places = new Map<string, WhiteboardCommentPlace>();
  for (const [commentId, value] of ydoc
    .getMap<unknown>(whiteboardRootNames.commentAnchors)
    .entries()) {
    const place = readPlace(ydoc, value);
    if (place !== null) places.set(commentId, place);
  }
  return places;
};

type WhiteboardRootName = (typeof whiteboardRootNames)[keyof typeof whiteboardRootNames];

/**
 * How the stripper handles each root; it refuses any other rather than guess
 * its type. Exhaustive, so a new root fails to compile until it says which.
 */
const whiteboardRootKinds: Readonly<Record<WhiteboardRootName, YjsRootKind>> = {
  [whiteboardRootNames.meta]: "map",
  [whiteboardRootNames.items]: "map",
  [whiteboardRootNames.commentAnchors]: "strip",
};

const isWhiteboardRootName = (name: string): name is WhiteboardRootName =>
  Object.hasOwn(whiteboardRootKinds, name);

/**
 * A whiteboard's whole state with no comment anchor, for a copy: the copy
 * has none of the original's comments. Every item, skipped entry and
 * format marker is kept. Throws as {@link stripRootFromYjsUpdate} does.
 */
export const stripWhiteboardCommentAnchorsFromYjsUpdate = (update: Uint8Array): Uint8Array =>
  stripRootFromYjsUpdate(
    update,
    whiteboardRootNames.commentAnchors,
    (name) => (isWhiteboardRootName(name) ? whiteboardRootKinds[name] : undefined),
    "whiteboard",
  );
