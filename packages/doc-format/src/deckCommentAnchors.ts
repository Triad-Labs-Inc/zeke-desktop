import { docCommentAnchorMaxBytes } from "@zeke/shared/docRules";
import { isSafeIdString } from "@zeke/shared/studioSlidesElementValidation";
import * as Y from "yjs";
import { deckElementKeys, deckRootNames, deckSlideKeys } from "./deckYjsLayout.ts";
import { updateOfTransaction, yMapAt, yTextAt } from "./yjsEntries.ts";

/**
 * Where a Space deck's comments stand. A comment's text, author, quote,
 * replies and mentions live in Postgres only; the deck's Yjs document
 * holds just its anchor, in the `commentAnchors` root map
 * (`deckRootNames.commentAnchors`), keyed by the comment's id:
 * the slide, and optionally the object (element) and a range of a text
 * box's text.
 *
 * The map is outside `deck`, `slideOrder` and `slides`, so an editor's
 * undo (`Y.UndoManager` over those three) never takes an anchor away, and
 * no deck reader or writer touches it. The doc room writes an anchor for
 * the commenter (`applyDeckCommentAnchorToYDoc`), who may not send edits
 * of their own.
 *
 * An anchor is read against the deck as it is now
 * ({@link readDeckCommentAnchors}): one whose slide or object was deleted,
 * or whose text was deleted whole, is left out, and its comment stays
 * listed without one. A text range is two Yjs relative positions in the
 * box's `paragraphs` Y.Text, so it follows the text as people type.
 */

/** The root map of a deck's comment anchors. */
const deckCommentAnchorsRootName = deckRootNames.commentAnchors;

/** The longest comment id an anchor is kept under (a UUID is 36 characters). */
const commentIdMaxLength = 64;

/** Where a comment stands, as the room is asked to anchor it. */
export interface DeckCommentAnchorBytes {
  readonly slideId: string;
  /** The object on the slide; none for a comment on the slide as a whole. */
  readonly elementId?: string;
  /**
   * The commented text of a text box (`elementId`): where it starts and
   * ends, each an encoded Yjs relative position in its `paragraphs`
   * Y.Text ({@link deckCommentTextRange}).
   */
  readonly range?: { readonly start: Uint8Array; readonly end: Uint8Array };
}

/** Where a comment stands in the deck as it reads now. */
export interface DeckCommentAnchorPlace {
  readonly slideId: string;
  readonly elementId: string | null;
  /** The commented text's offsets in the box's `paragraphs` Y.Text, `from < to`. */
  readonly range: { readonly from: number; readonly to: number } | null;
}

/** Whether `value` is an id a deck may hold for a slide or an object (Studio's safe ids). */
const isDeckCommentAnchorId = (value: unknown): value is string => isSafeIdString(value);

const isCommentId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= commentIdMaxLength;

const isPositionBytes = (value: unknown): value is Uint8Array =>
  value instanceof Uint8Array && value.length > 0 && value.length <= docCommentAnchorMaxBytes;

/**
 * The encoded relative positions of the text between `from` and `to` of a
 * text box's `paragraphs`, for a comment on it: the start stays before the
 * character at `from`, and the end after the one before `to`, so text
 * typed just outside the range stays outside and text typed in it is in.
 */
export const deckCommentTextRange = (
  paragraphs: Y.Text,
  from: number,
  to: number,
): { readonly start: Uint8Array; readonly end: Uint8Array } => ({
  start: Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(paragraphs, from, 0)),
  end: Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(paragraphs, to, -1)),
});

/** The offset in `text` that `bytes` resolves to, or `null` when it is elsewhere or unreadable. */
const offsetIn = (ydoc: Y.Doc, text: Y.Text, bytes: unknown): number | null => {
  if (!isPositionBytes(bytes)) return null;
  try {
    const absolute = Y.createAbsolutePositionFromRelativePosition(
      Y.decodeRelativePosition(bytes),
      ydoc,
    );
    if (absolute === null || absolute.type !== text) return null;
    return Math.min(absolute.index, text.length);
  } catch {
    return null;
  }
};

/** The slide map, element map and text box text `slideId` and `elementId` name now. */
const targetOf = (ydoc: Y.Doc, slideId: string, elementId: string | null) => {
  const slide = yMapAt(ydoc.getMap<unknown>(deckRootNames.slides), slideId);
  if (slide === undefined) return null;
  if (elementId === null) return { slide, element: undefined, paragraphs: undefined };
  const elements = yMapAt(slide, deckSlideKeys.elements);
  const element = elements === undefined ? undefined : yMapAt(elements, elementId);
  if (element === undefined) return null;
  const paragraphs =
    element.get("kind") === "text" ? yTextAt(element, deckElementKeys.paragraphs) : undefined;
  return { slide, element, paragraphs };
};

/** The range `range` names in `paragraphs` now, or `null` when it is not a non-empty range of it. */
const rangeIn = (ydoc: Y.Doc, paragraphs: Y.Text | undefined, range: unknown) => {
  if (paragraphs === undefined || typeof range !== "object" || range === null) return null;
  const from = offsetIn(ydoc, paragraphs, Reflect.get(range, "start"));
  const to = offsetIn(ydoc, paragraphs, Reflect.get(range, "end"));
  return from === null || to === null || from >= to ? null : { from, to };
};

/** Where a new comment is to stand, as the editor sees it: offsets in a text box's text. */
export interface DeckCommentTarget {
  readonly slideId: string;
  /** The object on the slide; left out for the slide as a whole. */
  readonly elementId?: string;
  /** The commented text's offsets in the box's `paragraphs` Y.Text; both or neither, `from < to`. */
  readonly from?: number;
  readonly to?: number;
}

const isOffset = (value: number, length: number) =>
  Number.isInteger(value) && value >= 0 && value <= length;

/**
 * The anchor to ask the room for, for a new comment at `target` in the
 * deck as it reads now, or `null` when an id is not one a deck may hold,
 * the slide or object is not in the deck, or the range is given without
 * an object, without both ends, in an object that is not a text box, or
 * is not a non-empty range of its text. Reads `ydoc`, never writes it.
 */
export const deckCommentAnchorFor = (
  ydoc: Y.Doc,
  target: DeckCommentTarget,
): DeckCommentAnchorBytes | null => {
  const elementId = target.elementId ?? null;
  if (
    !isDeckCommentAnchorId(target.slideId) ||
    (elementId !== null && !isDeckCommentAnchorId(elementId))
  ) {
    return null;
  }
  const place = targetOf(ydoc, target.slideId, elementId);
  if (place === null) return null;
  if (elementId === null) {
    return target.from === undefined && target.to === undefined
      ? { slideId: target.slideId }
      : null;
  }
  if (target.from === undefined && target.to === undefined) {
    return { slideId: target.slideId, elementId };
  }
  const { from, to } = target;
  const paragraphs = place.paragraphs;
  if (
    from === undefined ||
    to === undefined ||
    paragraphs === undefined ||
    !isOffset(from, paragraphs.length) ||
    !isOffset(to, paragraphs.length) ||
    from >= to
  ) {
    return null;
  }
  return {
    slideId: target.slideId,
    elementId,
    range: deckCommentTextRange(paragraphs, from, to),
  };
};

/**
 * Anchors the comment `commentId` at `anchor`, in one transaction that
 * writes only its entry of the `commentAnchors` map, and returns just the
 * update that made (what the room stores and relays). `null`, with the
 * deck untouched, when an id is not one a deck may hold, the slide or
 * object is not in the deck, a range names no object, its object is not
 * a text box, either end does not fall in that box's text or the range
 * is empty or reversed, or the comment already has an anchor.
 */
export const applyDeckCommentAnchorToYDoc = (
  ydoc: Y.Doc,
  anchor: DeckCommentAnchorBytes,
  commentId: string,
): Uint8Array | null => {
  const elementId = anchor.elementId ?? null;
  if (
    !isCommentId(commentId) ||
    !isDeckCommentAnchorId(anchor.slideId) ||
    (elementId !== null && !isDeckCommentAnchorId(elementId)) ||
    (anchor.range !== undefined && elementId === null)
  ) {
    return null;
  }
  const anchors = ydoc.getMap<unknown>(deckCommentAnchorsRootName);
  if (anchors.has(commentId)) return null;
  const target = targetOf(ydoc, anchor.slideId, elementId);
  if (target === null) return null;
  let range: { readonly start: Uint8Array; readonly end: Uint8Array } | undefined;
  if (anchor.range !== undefined) {
    const offsets = rangeIn(ydoc, target.paragraphs, anchor.range);
    if (offsets === null || target.paragraphs === undefined) return null;
    // Re-encoded from the offsets, never the request's bytes: Yjs ignores
    // bytes after a relative position, so those could carry anything.
    range = deckCommentTextRange(target.paragraphs, offsets.from, offsets.to);
  }
  const entry = {
    slideId: anchor.slideId,
    ...(elementId === null ? {} : { elementId }),
    ...(range === undefined ? {} : { range }),
  };
  return updateOfTransaction(ydoc, () => anchors.set(commentId, entry));
};

/**
 * Every comment anchor `ydoc` holds that still stands in the deck as it is
 * now, by comment id. One whose slide or object is gone, whose object is
 * no longer a text box (for a range), or whose text was deleted whole, is
 * left out: its comment is listed without an anchor.
 */
export const readDeckCommentAnchors = (
  ydoc: Y.Doc,
): ReadonlyMap<string, DeckCommentAnchorPlace> => {
  const places = new Map<string, DeckCommentAnchorPlace>();
  for (const [commentId, value] of ydoc.getMap<unknown>(deckCommentAnchorsRootName).entries()) {
    if (typeof value !== "object" || value === null) continue;
    const slideId: unknown = Reflect.get(value, "slideId");
    const rawElementId: unknown = Reflect.get(value, "elementId");
    const rawRange: unknown = Reflect.get(value, "range");
    const elementId = rawElementId === undefined ? null : rawElementId;
    if (!isDeckCommentAnchorId(slideId)) continue;
    if (elementId !== null && !isDeckCommentAnchorId(elementId)) continue;
    const target = targetOf(ydoc, slideId, elementId);
    if (target === null) continue;
    let range: DeckCommentAnchorPlace["range"] = null;
    if (rawRange !== undefined) {
      range = rangeIn(ydoc, target.paragraphs, rawRange);
      if (range === null) continue;
    }
    places.set(commentId, { slideId, elementId, range });
  }
  return places;
};

/** A copy of `value` to put in another document: a Yjs type cloned, any other value as it is. */
const copyOf = (value: unknown): unknown =>
  value instanceof Y.AbstractType ? value.clone() : value;

/** The roots a deck's state may hold; the strip refuses any other rather than guess its type. */
const deckRoots: ReadonlySet<string> = new Set(Object.values(deckRootNames));

/** Copies the map root `name` of `source` into `target`, when `source` holds it. */
const copyMapRoot = (source: Y.Doc, target: Y.Doc, name: string) => {
  if (!source.share.has(name)) return;
  const to = target.getMap<unknown>(name);
  for (const [key, value] of source.getMap<unknown>(name).entries()) to.set(key, copyOf(value));
};

/**
 * A deck's whole state with no comment anchor, for a copy (a kept
 * version opened as a new deck, a seeded create, edits saved as a new
 * private deck): the copy has none of the original's comments. Every
 * slide, object, skipped entry, picture, note, formatting and format
 * marker is kept.
 *
 * Deleting a Y.Map entry still leaves its key (the comment's id) in the
 * encoded state, so a state that holds the `commentAnchors` map at all is
 * rebuilt in a fresh `Y.Doc` from the deck's own roots (`deck`,
 * `slideOrder`, `slides`); one that never held it is answered as it is.
 * Answers the whole state (`Y.encodeStateAsUpdate`); throws on bytes a
 * `Y.Doc` cannot apply, that are not a whole state, or that hold a root
 * the deck layout does not write.
 */
export const stripDeckCommentAnchorsFromYjsUpdate = (update: Uint8Array): Uint8Array => {
  const source = new Y.Doc();
  try {
    Y.applyUpdate(source, update);
    // An anchor waiting on what it builds on is not in `share` yet, so an
    // incomplete update is refused before the check for anchors.
    if (source.store.pendingStructs !== null || source.store.pendingDs !== null) {
      throw new Error("Not a whole deck state.");
    }
    if (!source.share.has(deckCommentAnchorsRootName)) return update;
    for (const name of source.share.keys()) {
      if (!deckRoots.has(name)) throw new Error("Not a deck state.");
    }
    const target = new Y.Doc();
    try {
      target.transact(() => {
        copyMapRoot(source, target, deckRootNames.meta);
        if (source.share.has(deckRootNames.slideOrder)) {
          const order = source.getArray<unknown>(deckRootNames.slideOrder).toArray();
          target.getArray<unknown>(deckRootNames.slideOrder).insert(0, order.map(copyOf));
        }
        copyMapRoot(source, target, deckRootNames.slides);
      });
      return Y.encodeStateAsUpdate(target);
    } finally {
      target.destroy();
    }
  } finally {
    source.destroy();
  }
};
