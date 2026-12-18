import type {
  WorkbookCommentAnchorCells,
  WorkbookCommentAnchorPlace,
} from "@zeke/doc-format/workbookEditing";
import { formatA1Ref, parseA1Ref, type StudioSheetDefinition } from "@zeke/shared/studioSheets";
import type { DocCommentEncoded, NewDocCommentInput } from "../../docsIpc.ts";
import {
  type AnchoredCommentRules,
  type AnchoredCommentsView,
  type AnchoredThread,
  anchoredCommentsView,
} from "./anchoredComments.ts";
import { isOpenComment } from "./docComments.ts";
import {
  getCellDisplayText,
  type NormalizedSheetRange,
  normalizeSelectionRange,
  type SheetSelectionRange,
} from "./studioSheetsGridModel.ts";

/**
 * A Space workbook's comments on its cells and ranges (boards D26, B13,
 * B14): the anchor a new comment asks for, the order threads are listed
 * in, the clay corners and the selected thread's frame on the grid, and
 * the words that say what a comment is on. Where each comment stands now
 * comes from the workbook's Yjs copy (`readWorkbookCommentAnchors`,
 * `useSheetCommentAnchors.ts`).
 */

/** What a new comment is on: one cell (`start`) or a range, either corner first. */
export type SheetCommentTarget = WorkbookCommentAnchorCells;

/** A workbook comment's anchor as the window sends it. */
export type CellCommentRequestAnchor = Extract<
  NonNullable<NewDocCommentInput["anchor"]>,
  { readonly kind: "cell" }
>;

/** The anchor to send with a new comment on `target`. */
export const cellCommentRequestAnchor = (target: SheetCommentTarget): CellCommentRequestAnchor => ({
  kind: "cell",
  sheetId: target.sheetId,
  start: target.start,
  ...(target.end === undefined ? {} : { end: target.end }),
});

/** The rows and columns a comment's place covers; `null` for an address that is not A1. */
export const sheetCommentRange = (
  place: Pick<WorkbookCommentAnchorPlace, "start"> & { readonly end?: string | null | undefined },
): NormalizedSheetRange | null => {
  const from = parseA1Ref(place.start);
  const to = place.end === undefined || place.end === null ? from : parseA1Ref(place.end);
  if (from === null || to === null) return null;
  return normalizeSelectionRange({ anchor: from, focus: to });
};

/** The comment target for the grid's selection on sheet `sheetId`: no `end` for one cell. */
export const sheetCommentTargetFromSelection = (
  sheetId: string,
  selection: SheetSelectionRange,
): SheetCommentTarget => {
  const range = normalizeSelectionRange(selection);
  const start = formatA1Ref(range.startRow, range.startCol);
  const end = formatA1Ref(range.endRow, range.endCol);
  return start === end ? { sheetId, start } : { sheetId, start, end };
};

/**
 * How a workbook's comments are placed ({@link AnchoredCommentRules}):
 * by sheet in the workbook's order, then by top-left cell (row, then
 * column), then by bottom-right cell, so a cell comes before a range that
 * starts on it.
 */
export function sheetCommentRules(
  sheetIds: ReadonlyArray<string>,
): AnchoredCommentRules<WorkbookCommentAnchorPlace> {
  const ranges = new Map<WorkbookCommentAnchorPlace, NormalizedSheetRange | null>();
  const rangeOf = (place: WorkbookCommentAnchorPlace) => {
    if (!ranges.has(place)) ranges.set(place, sheetCommentRange(place));
    return ranges.get(place) ?? null;
  };
  return {
    scopeOf: (place) => place.sheetId,
    scopeOrder: sheetIds,
    compareAnchors: (a, b) => {
      const rangeA = rangeOf(a);
      const rangeB = rangeOf(b);
      if (rangeA === null || rangeB === null) return 0;
      return (
        rangeA.startRow - rangeB.startRow ||
        rangeA.startCol - rangeB.startCol ||
        rangeA.endRow - rangeB.endRow ||
        rangeA.endCol - rangeB.endCol
      );
    },
  };
}

/** A workbook's comments placed by `anchors`, seen from sheet `activeSheetId`. */
export const sheetCommentsView = (
  comments: ReadonlyArray<DocCommentEncoded>,
  anchors: ReadonlyMap<string, WorkbookCommentAnchorPlace>,
  sheetIds: ReadonlyArray<string>,
  activeSheetId: string | null,
): AnchoredCommentsView<WorkbookCommentAnchorPlace> =>
  anchoredCommentsView(comments, anchors, sheetCommentRules(sheetIds), activeSheetId);

/** The longest cell text a label or quote shows before it is cut. */
const shownTextMaxLength = 40;

/** `text` on one line, cut with an ellipsis past {@link shownTextMaxLength} characters. */
const shortText = (text: string): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= shownTextMaxLength
    ? line
    : `${line.slice(0, shownTextMaxLength - 1).trimEnd()}…`;
};

/** A cell's text as the grid shows it, on one line. */
const shownText = (sheet: StudioSheetDefinition | undefined, row: number, col: number) =>
  sheet === undefined ? "" : shortText(getCellDisplayText(sheet.cells[formatA1Ref(row, col)]));

/** The label of a comment whose sheet was deleted, when it quotes nothing. */
export const offSheetLabel = "No longer on a sheet";

/**
 * What a comment is on, as its card says it (board D26): a cell's address
 * with its row's label (column A) and its column's header (row 1) when
 * they have text, `E5 · Services, Q4`; a range's addresses, `B2:D4`; and,
 * once its sheet is deleted, its quote or {@link offSheetLabel}.
 */
export function sheetCommentAnchorLabel(input: {
  readonly place: WorkbookCommentAnchorPlace | null;
  /** Its sheet as the workbook reads now, for the row's label and the column's header. */
  readonly sheet: StudioSheetDefinition | undefined;
  readonly quote: string;
}): string {
  const { place, sheet, quote } = input;
  if (place === null) {
    const shown = shortText(quote);
    return shown === "" ? offSheetLabel : shown;
  }
  if (place.end !== null) return `${place.start}:${place.end}`;
  const cell = parseA1Ref(place.start);
  if (cell === null) return place.start;
  const rowLabel = cell.col === 1 ? "" : shownText(sheet, cell.row, 1);
  const colHeader = cell.row === 1 ? "" : shownText(sheet, 1, cell.col);
  const context = [rowLabel, colHeader].filter((part) => part !== "").join(", ");
  return context === "" ? place.start : `${place.start} · ${context}`;
}

/**
 * The quote a new comment on `target` keeps (Postgres, never the
 * workbook): one cell's text as the grid shows it, or its address when
 * empty; a range's addresses.
 */
export function sheetCommentQuote(
  sheet: StudioSheetDefinition | undefined,
  target: SheetCommentTarget,
): string {
  const range = sheetCommentRange(target);
  if (range === null) return target.start;
  const start = formatA1Ref(range.startRow, range.startCol);
  const end = formatA1Ref(range.endRow, range.endCol);
  if (start !== end) return `${start}:${end}`;
  const text = shownText(sheet, range.startRow, range.startCol);
  return text === "" ? start : text;
}

/** What hovering a clay corner shows: the thread's first message and how many replies. */
export interface SheetCommentPreview {
  readonly authorName: string;
  readonly body: string;
  readonly createdAt: string;
  readonly replyCount: number;
}

/** A clay corner on one cell: the open threads whose top-right cell it is. */
export interface SheetCommentCorner {
  /** The thread a click opens: the selected one when it is here, else the first in reading order. */
  readonly threadId: string;
  /** How many open threads share this corner. */
  readonly count: number;
  /** Whether the selected thread is one of them. */
  readonly active: boolean;
  readonly preview: SheetCommentPreview;
}

/** What the grid draws of a sheet's comments. */
export interface SheetGridCommentMarks {
  /** Clay corners by canonical A1 address of each open thread's top-right cell. */
  readonly cornerByCell: ReadonlyMap<string, SheetCommentCorner>;
  /** The selected thread's cells, open or resolved, when it stands on this sheet. */
  readonly selectedRange: NormalizedSheetRange | null;
}

export const noSheetGridCommentMarks: SheetGridCommentMarks = {
  cornerByCell: new Map(),
  selectedRange: null,
};

const previewOf = (comment: DocCommentEncoded): SheetCommentPreview => ({
  authorName: comment.authorName,
  body: comment.body,
  createdAt: comment.createdAt,
  replyCount: comment.replies.length,
});

/**
 * The grid's marks on sheet `sheetId` (board D26): a clay corner on the
 * top-right cell of each open thread (never a resolved one), and the
 * selected thread's cells. `threads` in reading order, from any sheet.
 */
export function sheetGridCommentMarks(
  threads: ReadonlyArray<AnchoredThread<WorkbookCommentAnchorPlace>>,
  activeCommentId: string | null,
  sheetId: string,
): SheetGridCommentMarks {
  const corners = new Map<string, SheetCommentCorner>();
  let selectedRange: NormalizedSheetRange | null = null;
  for (const thread of threads) {
    if (thread.anchor === null || thread.anchor.sheetId !== sheetId) continue;
    const range = sheetCommentRange(thread.anchor);
    if (range === null) continue;
    const active = thread.comment.id === activeCommentId;
    if (active) selectedRange = range;
    if (!isOpenComment(thread.comment)) continue;
    const key = formatA1Ref(range.startRow, range.endCol);
    const known = corners.get(key);
    if (known === undefined) {
      corners.set(key, {
        threadId: thread.comment.id,
        count: 1,
        active,
        preview: previewOf(thread.comment),
      });
    } else {
      corners.set(key, {
        threadId: active ? thread.comment.id : known.threadId,
        count: known.count + 1,
        active: known.active || active,
        preview: active ? previewOf(thread.comment) : known.preview,
      });
    }
  }
  return corners.size === 0 && selectedRange === null
    ? noSheetGridCommentMarks
    : { cornerByCell: corners, selectedRange };
}
