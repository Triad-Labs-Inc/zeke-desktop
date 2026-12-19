import { newSpaceSheetId, type WorkbookCommentAnchorPlace } from "@zeke/doc-format/workbookEditing";
import type { DocRemoteCursor } from "@zeke/shared/docSyncProtocol";
import {
  colIndexToLetters,
  formatA1Ref,
  parseA1Ref,
  type StudioSheetCell,
  type StudioSheetDefinition,
  type StudioSheetPatchOp,
  studioMaxSheetCols,
  studioMaxSheetNameLength,
  studioMaxSheetRows,
  type StudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";
import { displayValue, type SheetValue, type WorkbookValues } from "./mobileSheetsFormulas.ts";

/**
 * What the phone's workbook screen shows and changes, plain and pure: how
 * much of a sheet the grid draws, what each cell says and how, the
 * formula bar's words, the selection's summary, where comments and other
 * people's cells are, and the sheet operations an edit sends. Vitest
 * checks it without React Native.
 */

/** Rows and columns the grid always draws, past the used range, so there is room to type. */
const extraRows = 20;
const extraCols = 4;
/** The most the grid draws on a phone: enough for any sheet read on a small screen, and fast. */
export const maxGridRows = 500;
export const maxGridCols = 52;

/** How many rows and columns the grid draws for `sheet`, past its last used cell. */
export const gridSizeOf = (
  sheet: Pick<StudioSheetDefinition, "cells"> | undefined,
  minRows = 30,
  minCols = 8,
) => {
  let rows = 0;
  let cols = 0;
  for (const address of Object.keys(sheet?.cells ?? {})) {
    const ref = parseA1Ref(address);
    if (ref === null) continue;
    rows = Math.max(rows, ref.row);
    cols = Math.max(cols, ref.col);
  }
  return {
    rows: Math.min(Math.max(minRows, rows + extraRows), maxGridRows, studioMaxSheetRows),
    cols: Math.min(Math.max(minCols, cols + extraCols), maxGridCols, studioMaxSheetCols),
  };
};

/** "A", "B", …, "AA": a column's letters, 1-based. */
export const columnLabel = (col: number) => colIndexToLetters(col);

/** "B4": a cell's address, 1-based row and column. */
export const cellAddress = (row: number, col: number) => formatA1Ref(row, col);

/** A cell as the grid draws it: its words, which side they sit on, and how. */
export interface CellLook {
  readonly text: string;
  readonly align: "left" | "center" | "right";
  readonly numeric: boolean;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly error: boolean;
  readonly textColor: string | null;
  readonly fill: string | null;
}

const blankLook: CellLook = {
  text: "",
  align: "left",
  numeric: false,
  bold: false,
  italic: false,
  error: false,
  textColor: null,
  fill: null,
};

const safeColor = (value: string | undefined) =>
  value !== undefined && /^#[0-9a-f]{6}$/i.test(value) ? value : null;

/** How the grid draws a cell: numbers right, text left, unless the cell says otherwise. */
export const cellLookOf = (
  cell: StudioSheetCell | undefined,
  value: SheetValue | undefined,
): CellLook => {
  if (cell === undefined) return blankLook;
  const shown = value ?? { kind: "text" as const, value: cell.input };
  const numeric = shown.kind === "number";
  return {
    text: displayValue(shown, cell.numberFormat),
    align: cell.style?.align ?? (numeric ? "right" : shown.kind === "bool" ? "center" : "left"),
    numeric,
    bold: cell.style?.bold === true,
    italic: cell.style?.italic === true,
    error: shown.kind === "error",
    textColor: safeColor(cell.style?.textColor),
    fill: safeColor(cell.style?.bgColor),
  };
};

/** The cell's calculated value, if it has one. */
export const valueAt = (values: WorkbookValues, sheetId: string, address: string) =>
  values.get(sheetId)?.get(address);

/** What the formula bar shows for a cell: what was typed (its formula with sheets by name). */
export const formulaBarText = (cell: StudioSheetCell | undefined) => cell?.input ?? "";

/**
 * The quiet summary under the bar for the selected cell: its value and,
 * for a formula, what it calculates to; `null` when there is nothing to say.
 */
export const selectionSummary = (
  cell: StudioSheetCell | undefined,
  value: SheetValue | undefined,
): string | null => {
  if (cell === undefined || value === undefined) return null;
  const isFormula = cell.input.startsWith("=");
  if (value.kind === "error") return isFormula ? `Error · ${value.value}` : null;
  if (value.kind === "number") {
    return `${isFormula ? "Result" : "Value"} · ${displayValue(value, cell.numberFormat)}`;
  }
  return isFormula ? `Result · ${displayValue(value)}` : null;
};

/** The operation that makes a cell read `input`: an empty one clears it. */
export const setCellOp = (sheetId: string, address: string, input: string): StudioSheetPatchOp => ({
  op: "set_cell",
  sheetId,
  cell: address,
  input: input === "" ? null : input,
});

/** "Sheet2", "Sheet3"…: the first such name no sheet has (names compare without case). */
export const nextSheetName = (workbook: Pick<StudioSheetsWorkbook, "sheets">) => {
  const taken = new Set(workbook.sheets.map((sheet) => sheet.name.toLowerCase()));
  for (let index = workbook.sheets.length + 1; ; index += 1) {
    const name = `Sheet${index}`;
    if (!taken.has(name.toLowerCase()) && name.length <= studioMaxSheetNameLength) return name;
  }
};

/** A new sheet at the end, with a random id, named for the person to rename later. */
export const addSheetOp = (
  workbook: Pick<StudioSheetsWorkbook, "sheets">,
  sheetId: string = newSpaceSheetId(),
): Extract<StudioSheetPatchOp, { readonly op: "add_sheet" }> => ({
  op: "add_sheet",
  sheetId,
  name: nextSheetName(workbook),
  index: workbook.sheets.length,
});

/** Open comments on `sheetId`, by the cell they start at (a range's top-left cell). */
export const commentCellsOf = (
  anchors: ReadonlyMap<string, WorkbookCommentAnchorPlace>,
  sheetId: string,
  openIds: ReadonlySet<string>,
): ReadonlyMap<string, ReadonlyArray<string>> => {
  const cells = new Map<string, Array<string>>();
  for (const [commentId, anchor] of anchors) {
    if (anchor.sheetId !== sheetId || !openIds.has(commentId)) continue;
    const ids = cells.get(anchor.start);
    if (ids === undefined) cells.set(anchor.start, [commentId]);
    else ids.push(commentId);
  }
  return cells;
};

/** Someone else's selected cell on a sheet: who, and what they are typing there. */
export interface RemoteCell {
  readonly userId: string;
  readonly name: string;
  readonly editing: string | null;
}

/** The others' selected cells on `sheetId` (the top-left of each one's range), by address. */
export const remoteCellsOf = (
  cursors: Iterable<DocRemoteCursor>,
  sheetId: string,
): ReadonlyMap<string, RemoteCell> => {
  const cells = new Map<string, RemoteCell>();
  for (const cursor of cursors) {
    const place = cursor.cells;
    if (place === undefined || place.sheetId !== sheetId) continue;
    if (place.startRow < 1 || place.startCol < 1) continue;
    if (place.startRow > studioMaxSheetRows || place.startCol > studioMaxSheetCols) continue;
    cells.set(formatA1Ref(place.startRow, place.startCol), {
      userId: cursor.userId,
      name: cursor.name,
      editing: place.editing,
    });
  }
  return cells;
};

/** The sheet to show: the one asked for while it is there, else the first. */
export const activeSheetOf = (
  workbook: Pick<StudioSheetsWorkbook, "sheets">,
  sheetId: string | null,
): StudioSheetDefinition | undefined =>
  workbook.sheets.find((sheet) => sheet.sheetId === sheetId) ?? workbook.sheets[0];

/** A column's width on the phone, in points: the sheet's own (`columnWidths`, by column number), kept readable. */
export const columnWidthOf = (
  sheet: Pick<StudioSheetDefinition, "columnWidths"> | undefined,
  col: number,
): number => {
  const width = sheet?.columnWidths?.[String(col)];
  return width === undefined ? 96 : Math.max(56, Math.min(220, Math.round(width * 0.85)));
};
