import type { DocCommentRequestAnchor } from "@zeke/shared/Server";
import { docCommentAnchorMaxBytes } from "@zeke/shared/docRules";
import { applyCommentMarkToYDoc } from "@zeke/doc-format";
import { applyDeckCommentAnchorToYDoc, type DeckCommentAnchorBytes } from "@zeke/doc-format/deck";
import {
  applyWhiteboardCommentAnchorToYDoc,
  type WhiteboardCommentPlace,
} from "@zeke/doc-format/whiteboard";
import {
  applyWorkbookCommentAnchorToYDoc,
  type WorkbookCommentAnchorCells,
} from "@zeke/doc-format/workbook";
import type * as Y from "yjs";

/**
 * A new comment's anchor, from the wire to the room, by the kind of
 * document (`docKindFormats.ts` picks a kind's two steps here):
 *
 * - `readCommentAnchor`: the Worker reads the request's anchor
 *   (`DocCommentRequestAnchor`) into what it sends the room, or says why
 *   it cannot: bytes it will not take, an anchor of another kind of
 *   document, or a kind whose comments name no anchor.
 * - `applyCommentAnchor`: the room writes that anchor into its own copy
 *   of the document, for a commenter who may not send edits, and returns
 *   just the update it made; `null` when it cannot anchor there (the
 *   comment stays in Postgres, unanchored).
 *
 * A kind's anchor plugs in as one more {@link DocCommentMarkAnchor} case
 * and one more {@link DocKindCommentAnchors} pair, with no change to the
 * comment routes or the room.
 */

/**
 * A prose doc's anchor: the commented text's ends, as encoded Yjs relative
 * positions. Flat, unlike another kind's, so it stays what rooms of an
 * earlier deploy and their tests already take.
 */
export interface DocTextCommentMark {
  readonly anchorStart: Uint8Array;
  readonly anchorEnd: Uint8Array;
}

/**
 * Another kind's anchor, tagged with its `kind`: a deck's slide, object or
 * text range, a workbook's cell or range, or a whiteboard's item or spot.
 */
export type DocKindCommentAnchor =
  | ({ readonly kind: "slide" } & DeckCommentAnchorBytes)
  | ({ readonly kind: "cell" } & WorkbookCommentAnchorCells)
  | { readonly kind: "board"; readonly place: WhiteboardCommentPlace };

export interface DocKindCommentMark {
  readonly anchor: DocKindCommentAnchor;
}

/** What the room is asked to anchor, by the kind of document. */
export type DocCommentMarkAnchor = DocTextCommentMark | DocKindCommentMark;

/** What the Worker asks the room to anchor for a comment it just stored. */
export type DocCommentMarkRequest = {
  readonly workspaceId: string;
  readonly docId: string;
  readonly commentId: string;
} & DocCommentMarkAnchor;

/** Why a request's anchor cannot be sent to the room. */
export type DocCommentAnchorProblem =
  /** Bytes the server will not take. */
  | "invalid"
  /** An anchor of another kind of document than this one. */
  | "other-kind"
  /** This kind's comments are on the document as a whole. */
  | "not-anchored";

export type ReadCommentAnchor = (
  anchor: DocCommentRequestAnchor,
) => DocCommentMarkAnchor | DocCommentAnchorProblem;

export type ApplyCommentAnchor = (
  ydoc: Y.Doc,
  mark: DocCommentMarkAnchor,
  commentId: string,
) => Uint8Array | null;

/** How a kind's comments name an anchor: read on the Worker, applied in the room. */
export interface DocKindCommentAnchors {
  readonly read: ReadCommentAnchor;
  readonly apply: ApplyCommentAnchor;
}

/** The bytes of one end of an anchor, or `undefined` when they are not base64 of an allowed size. */
const anchorBytes = (base64: string): Uint8Array | undefined => {
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    return undefined;
  }
  if (binary.length === 0 || binary.length > docCommentAnchorMaxBytes) {
    return undefined;
  }
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
};

/** Both ends of a range in base64, as bytes, or `undefined` when either is not allowed. */
const rangeBytes = (range: { readonly start: string; readonly end: string }) => {
  const start = anchorBytes(range.start);
  const end = anchorBytes(range.end);
  return start === undefined || end === undefined ? undefined : { start, end };
};

const isTextMark = (mark: DocCommentMarkAnchor): mark is DocTextCommentMark => !("anchor" in mark);

/** A prose doc: a range of its text, nothing else. */
export const textCommentAnchors: DocKindCommentAnchors = {
  read: (anchor) => {
    if ("kind" in anchor) return "other-kind";
    const range = rangeBytes(anchor);
    return range === undefined ? "invalid" : { anchorStart: range.start, anchorEnd: range.end };
  },
  apply: (ydoc, mark, commentId) =>
    isTextMark(mark)
      ? applyCommentMarkToYDoc(ydoc, { start: mark.anchorStart, end: mark.anchorEnd }, commentId)
      : null,
};

const readSlideCommentAnchor: ReadCommentAnchor = (anchor) => {
  if (!("kind" in anchor) || anchor.kind !== "slide") return "other-kind";
  // The wire schema already ties a range to its elementId; the room checks
  // the ids and positions against the deck itself.
  const range = anchor.range === undefined ? undefined : rangeBytes(anchor.range);
  if (anchor.range !== undefined && range === undefined) return "invalid";
  return {
    anchor: {
      kind: "slide",
      slideId: anchor.slideId,
      ...(anchor.elementId === undefined ? {} : { elementId: anchor.elementId }),
      ...(range === undefined ? {} : { range }),
    },
  };
};

/**
 * A deck: a slide, optionally one of its objects and a range of that text
 * box's text. The ids and bytes are checked again against the deck itself
 * when the room applies them (`applyDeckCommentAnchorToYDoc`).
 */
export const slideCommentAnchors: DocKindCommentAnchors = {
  read: readSlideCommentAnchor,
  apply: (ydoc, mark, commentId) => {
    if (isTextMark(mark) || mark.anchor.kind !== "slide") return null;
    const { kind: _kind, ...anchor } = mark.anchor;
    return applyDeckCommentAnchorToYDoc(ydoc, anchor, commentId);
  },
};

const readCellCommentAnchor: ReadCommentAnchor = (anchor) => {
  if (!("kind" in anchor) || anchor.kind !== "cell") return "other-kind";
  // The wire schema already took only canonical A1 and a safe sheet id;
  // the room checks the sheet against the workbook itself.
  return {
    anchor: {
      kind: "cell",
      sheetId: anchor.sheetId,
      start: anchor.start,
      ...(anchor.end === undefined ? {} : { end: anchor.end }),
    },
  };
};

/**
 * A workbook: one cell or a range of a sheet. The sheet id and addresses
 * are checked again against the workbook itself when the room applies
 * them (`applyWorkbookCommentAnchorToYDoc`), which puts a range's
 * top-left first.
 */
export const cellCommentAnchors: DocKindCommentAnchors = {
  read: readCellCommentAnchor,
  apply: (ydoc, mark, commentId) => {
    if (isTextMark(mark) || mark.anchor.kind !== "cell") return null;
    const { kind: _kind, ...anchor } = mark.anchor;
    return applyWorkbookCommentAnchorToYDoc(ydoc, anchor, commentId);
  },
};

const readBoardCommentAnchor: ReadCommentAnchor = (anchor) => {
  if (!("kind" in anchor) || anchor.kind !== "board") return "other-kind";
  // The wire schema already took exactly one of the two.
  if (anchor.itemId !== undefined) {
    return { anchor: { kind: "board", place: { itemId: anchor.itemId } } };
  }
  return anchor.point === undefined
    ? "invalid"
    : { anchor: { kind: "board", place: anchor.point } };
};

/**
 * A whiteboard: an item, or a spot on the board. The room checks the item
 * against the board itself (`applyWhiteboardCommentAnchorToYDoc`).
 */
export const boardCommentAnchors: DocKindCommentAnchors = {
  read: readBoardCommentAnchor,
  apply: (ydoc, mark, commentId) =>
    isTextMark(mark) || mark.anchor.kind !== "board"
      ? null
      : applyWhiteboardCommentAnchorToYDoc(ydoc, mark.anchor.place, commentId),
};

/**
 * The request's anchor read by a kind's `anchors`, or why it cannot be. A
 * kind with none (`null`) has its comments on the document as a whole; a
 * prose range's bytes are still checked first, as they were before kinds
 * had anchors.
 */
export const readCommentAnchorFor = (
  anchors: DocKindCommentAnchors | null,
  anchor: DocCommentRequestAnchor,
): DocCommentMarkAnchor | DocCommentAnchorProblem => {
  if (anchors !== null) return anchors.read(anchor);
  return !("kind" in anchor) && rangeBytes(anchor) === undefined ? "invalid" : "not-anchored";
};
