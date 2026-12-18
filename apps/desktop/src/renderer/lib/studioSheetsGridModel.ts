import type { StudioChartKind } from "@zeke/shared/studioCharts";
import {
  colIndexToLetters,
  formatA1Ref,
  parseA1Ref,
  studioMaxSheetCols,
  studioMaxSheetColumnWidth,
  studioMaxSheetFormulaLength,
  studioMaxSheetRangeExpand,
  studioMaxSheetRows,
  studioMinSheetColumnWidth,
  type StudioSheetCell,
  type StudioSheetCellPatch,
  type StudioSheetCellStyle,
  type StudioSheetChartBinding,
  type StudioSheetChartSeriesBinding,
  type StudioSheetDefinition,
  type StudioSheetPatchOp,
  type StudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";

/**
 * Pure, Effect-free state and algorithm helpers for Studio's Native Sheets grid:
 * - 1-based A1 cell/range selection normalization & stats
 * - RFC-4180 TSV clipboard serialization & parsing
 * - View-level column filtering preserving true underlying A1 row addresses
 * - 2D vertical/horizontal column windowing geometry
 * - Inverse `sheetOps` undo/redo entry builders
 * - Chart range inference from active selection
 */

export const defaultSheetColWidthPx = 112;
export const sheetRowHeaderWidthPx = 52;
export const sheetRowHeightPx = 28;
export const sheetMinGridRows = 50;
export const sheetMinGridCols = 20;
export const sheetMaxUndoHistory = 100;

export interface SheetCoord {
  /** 1-based sheet row (`1..studioMaxSheetRows`). */
  readonly row: number;
  /** 1-based sheet column (`1..studioMaxSheetCols`). */
  readonly col: number;
}

export interface SheetSelectionRange {
  readonly anchor: SheetCoord;
  readonly focus: SheetCoord;
}

export interface NormalizedSheetRange {
  readonly startRow: number;
  readonly endRow: number;
  readonly startCol: number;
  readonly endCol: number;
}

export interface SheetSelectionStats {
  readonly count: number;
  readonly numericCount: number;
  readonly sum: number;
  readonly average: number | null;
}

export interface SheetGridDimensions {
  readonly maxPopulatedRow: number;
  readonly maxPopulatedCol: number;
  readonly rowCount: number;
  readonly colCount: number;
}

export interface SheetColumnFilter {
  /** 1-based column index. */
  readonly col: number;
  readonly query: string;
}

export interface VisibleDataRowsModel {
  readonly filtered: boolean;
  readonly frozenRows: number;
  readonly totalDataRows: number;
  readonly visibleCount: number;
  readonly matchedRows: ReadonlyArray<number> | null;
}

export interface SheetUndoEntry {
  readonly label: string;
  readonly redoOps: ReadonlyArray<StudioSheetPatchOp>;
  readonly undoOps: ReadonlyArray<StudioSheetPatchOp>;
}

export interface SheetNumberFormatPreset {
  readonly id: string;
  readonly label: string;
  readonly example: string;
  readonly format: string | null;
}

export const studioSheetNumberFormatPresets: ReadonlyArray<SheetNumberFormatPreset> = [
  { id: "general", label: "General", example: "1234.5", format: null },
  { id: "integer", label: "Integer", example: "1,235", format: "#,##0" },
  { id: "number", label: "Number", example: "1,234.50", format: "#,##0.00" },
  { id: "currency", label: "Currency", example: "$1,235", format: "$#,##0" },
  { id: "currency-cents", label: "Currency (cents)", example: "$1,234.50", format: "$#,##0.00" },
  { id: "percent", label: "Percent", example: "12.5%", format: "0.0%" },
];

export const clampSheetRow = (row: number, maxRow: number = studioMaxSheetRows): number =>
  Math.max(1, Math.min(Math.min(studioMaxSheetRows, maxRow), Math.trunc(row)));

export const clampSheetCol = (col: number, maxCol: number = studioMaxSheetCols): number =>
  Math.max(1, Math.min(Math.min(studioMaxSheetCols, maxCol), Math.trunc(col)));

export const clampCoord = (
  row: number,
  col: number,
  maxRow: number = studioMaxSheetRows,
  maxCol: number = studioMaxSheetCols,
): SheetCoord => ({
  row: clampSheetRow(row, maxRow),
  col: clampSheetCol(col, maxCol),
});

export const clampColumnWidthPx = (width: number): number =>
  Math.round(Math.max(studioMinSheetColumnWidth, Math.min(studioMaxSheetColumnWidth, width)));

export const singleCellSelection = (row: number, col: number): SheetSelectionRange => ({
  anchor: { row, col },
  focus: { row, col },
});

export const normalizeSelectionRange = (sel: SheetSelectionRange): NormalizedSheetRange => ({
  startRow: Math.min(sel.anchor.row, sel.focus.row),
  endRow: Math.max(sel.anchor.row, sel.focus.row),
  startCol: Math.min(sel.anchor.col, sel.focus.col),
  endCol: Math.max(sel.anchor.col, sel.focus.col),
});

export const isCellInRange = (row: number, col: number, norm: NormalizedSheetRange): boolean =>
  row >= norm.startRow && row <= norm.endRow && col >= norm.startCol && col <= norm.endCol;

export const selectionToA1 = (sel: SheetSelectionRange): string => {
  const norm = normalizeSelectionRange(sel);
  const start = formatA1Ref(norm.startRow, norm.startCol);
  if (norm.startRow === norm.endRow && norm.startCol === norm.endCol) {
    return start;
  }
  return `${start}:${formatA1Ref(norm.endRow, norm.endCol)}`;
};

export const expandSelectionRefs = (
  sel: SheetSelectionRange,
  maxCells: number = studioMaxSheetRangeExpand,
  visibleRowSet?: ReadonlySet<number>,
): ReadonlyArray<string> => {
  const norm = normalizeSelectionRange(sel);
  const refs: Array<string> = [];
  const cap = Math.min(studioMaxSheetRangeExpand, Math.max(1, maxCells));
  for (let r = norm.startRow; r <= norm.endRow; r += 1) {
    if (visibleRowSet !== undefined && !visibleRowSet.has(r)) {
      continue;
    }
    for (let c = norm.startCol; c <= norm.endCol; c += 1) {
      if (refs.length >= cap) {
        return refs;
      }
      refs.push(formatA1Ref(r, c));
    }
  }
  return refs;
};

export const getColumnWidthPx = (
  sheet: StudioSheetDefinition,
  col: number,
  fallback: number = defaultSheetColWidthPx,
): number => {
  const stored = sheet.columnWidths?.[String(col)];
  if (stored !== undefined && Number.isFinite(stored)) {
    return clampColumnWidthPx(stored);
  }
  return fallback;
};

export const getCellDisplayText = (cell: StudioSheetCell | undefined): string => {
  if (cell === undefined) {
    return "";
  }
  if (cell.error !== undefined && cell.error !== null && cell.error.length > 0) {
    return cell.error;
  }
  if (cell.formatted !== undefined && cell.formatted.length > 0) {
    return cell.formatted;
  }
  if (cell.value !== undefined && cell.value !== null) {
    return String(cell.value);
  }
  return cell.input;
};

export const isNumericCell = (cell: StudioSheetCell | undefined): boolean =>
  cell !== undefined &&
  (cell.error === undefined || cell.error === null) &&
  typeof cell.value === "number" &&
  Number.isFinite(cell.value);

export const computeSheetGridDimensions = (
  sheet: StudioSheetDefinition,
  minExtraRow = 0,
  minExtraCol = 0,
): SheetGridDimensions => {
  let maxPopulatedRow = Math.max(1, sheet.frozenRows ?? 0);
  let maxPopulatedCol = Math.max(1, sheet.frozenCols ?? 0);

  for (const addr of Object.keys(sheet.cells)) {
    const parsed = parseA1Ref(addr);
    if (parsed !== null) {
      if (parsed.row > maxPopulatedRow) {
        maxPopulatedRow = parsed.row;
      }
      if (parsed.col > maxPopulatedCol) {
        maxPopulatedCol = parsed.col;
      }
    }
  }

  if (sheet.columnWidths !== undefined) {
    for (const key of Object.keys(sheet.columnWidths)) {
      const colNum = Number.parseInt(key, 10);
      if (Number.isInteger(colNum) && colNum > maxPopulatedCol && colNum <= studioMaxSheetCols) {
        maxPopulatedCol = colNum;
      }
    }
  }

  const rowCount = Math.min(
    studioMaxSheetRows,
    Math.max(sheetMinGridRows, maxPopulatedRow + 25, minExtraRow),
  );
  const colCount = Math.min(
    studioMaxSheetCols,
    Math.max(sheetMinGridCols, maxPopulatedCol + 8, minExtraCol),
  );

  return { maxPopulatedRow, maxPopulatedCol, rowCount, colCount };
};

export const computeSelectionStats = (
  sheet: StudioSheetDefinition,
  sel: SheetSelectionRange,
  visibleRowSet?: ReadonlySet<number>,
): SheetSelectionStats => {
  const norm = normalizeSelectionRange(sel);
  const totalSelected = (norm.endRow - norm.startRow + 1) * (norm.endCol - norm.startCol + 1);
  if (totalSelected <= 1) {
    if (visibleRowSet !== undefined && !visibleRowSet.has(norm.startRow)) {
      return { count: 0, numericCount: 0, sum: 0, average: null };
    }
    const cell = sheet.cells[formatA1Ref(norm.startRow, norm.startCol)];
    if (isNumericCell(cell) && typeof cell?.value === "number") {
      return { count: 1, numericCount: 1, sum: cell.value, average: cell.value };
    }
    return { count: cell !== undefined ? 1 : 0, numericCount: 0, sum: 0, average: null };
  }

  let count = 0;
  let numericCount = 0;
  let sum = 0;
  let visited = 0;
  for (let r = norm.startRow; r <= norm.endRow; r += 1) {
    if (visibleRowSet !== undefined && !visibleRowSet.has(r)) {
      continue;
    }
    for (let c = norm.startCol; c <= norm.endCol; c += 1) {
      visited += 1;
      if (visited > studioMaxSheetRangeExpand) {
        return {
          count,
          numericCount,
          sum,
          average: numericCount > 0 ? sum / numericCount : null,
        };
      }
      const cell = sheet.cells[formatA1Ref(r, c)];
      if (cell !== undefined) {
        const display = getCellDisplayText(cell);
        if (display.length > 0) {
          count += 1;
        }
        if (isNumericCell(cell) && typeof cell.value === "number") {
          numericCount += 1;
          sum += cell.value;
        }
      }
    }
  }
  return {
    count,
    numericCount,
    sum,
    average: numericCount > 0 ? sum / numericCount : null,
  };
};

const quoteTsvField = (value: string): string => {
  if (value.includes("\t") || value.includes("\n") || value.includes("\r") || value.includes('"')) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
};

/**
 * Serializes a rectangular cell selection to RFC-4180 TSV (`\t` columns, `\n` rows).
 */
export const serializeRangeToTsv = (
  sheet: StudioSheetDefinition,
  sel: SheetSelectionRange,
  mode: "display" | "input" = "display",
  visibleRowSet?: ReadonlySet<number>,
): string => {
  const norm = normalizeSelectionRange(sel);
  const rows: Array<string> = [];
  let emittedCells = 0;
  for (let r = norm.startRow; r <= norm.endRow; r += 1) {
    if (visibleRowSet !== undefined && !visibleRowSet.has(r)) {
      continue;
    }
    const cols: Array<string> = [];
    for (let c = norm.startCol; c <= norm.endCol; c += 1) {
      if (emittedCells >= studioMaxSheetRangeExpand) {
        break;
      }
      emittedCells += 1;
      const cell = sheet.cells[formatA1Ref(r, c)];
      const raw = mode === "input" ? (cell?.input ?? "") : getCellDisplayText(cell);
      cols.push(quoteTsvField(raw));
    }
    rows.push(cols.join("\t"));
    if (emittedCells >= studioMaxSheetRangeExpand) {
      break;
    }
  }
  return rows.join("\n");
};

const maxClipboardParseChars = 2 * 1024 * 1024;

export interface ParsedTsvClipboard {
  readonly rows: ReadonlyArray<ReadonlyArray<string>>;
  readonly truncated: boolean;
}

/**
 * Parses clipboard TSV text (supporting `\r\n`, `\n`, and RFC-4180 double-quoted
 * fields containing tabs, newlines, or escaped `""` quotes) into a bounded 2D
 * string matrix while explicitly flagging any cell-count, row-count, or
 * per-cell-length truncation so callers never silently lose pasted data.
 */
export const parseTsvClipboardDetailed = (rawText: string): ParsedTsvClipboard => {
  if (rawText.length === 0) {
    return { rows: [], truncated: false };
  }
  let truncated = rawText.length > maxClipboardParseChars;
  const boundedRaw = truncated ? rawText.slice(0, maxClipboardParseChars) : rawText;
  // Strip a single trailing newline emitted by spreadsheet apps when copying ranges.
  const text = boundedRaw.endsWith("\r\n")
    ? boundedRaw.slice(0, -2)
    : boundedRaw.endsWith("\n")
      ? boundedRaw.slice(0, -1)
      : boundedRaw;
  if (text.length === 0) {
    return { rows: [[""]], truncated };
  }

  const rows: Array<Array<string>> = [];
  let currentRow: Array<string> = [];
  let field = "";
  let inQuotes = false;
  let totalCells = 0;
  let i = 0;

  const appendChar = (ch: string) => {
    if (field.length < studioMaxSheetFormulaLength) field += ch;
    else truncated = true;
  };
  const pushField = () => {
    currentRow.push(field);
    field = "";
  };

  while (i < text.length && rows.length < studioMaxSheetRows) {
    if (totalCells >= studioMaxSheetRangeExpand) {
      truncated = true;
      break;
    }
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          appendChar('"');
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        appendChar(ch);
        i += 1;
      }
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === "\t") {
      pushField();
      totalCells += 1;
      i += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      pushField();
      totalCells += 1;
      rows.push(currentRow);
      currentRow = [];
      i += ch === "\r" && text[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    appendChar(ch);
    i += 1;
  }

  if (i < text.length) truncated = true;
  if (totalCells < studioMaxSheetRangeExpand && rows.length < studioMaxSheetRows) {
    pushField();
    rows.push(currentRow);
  } else {
    truncated = true;
    if (currentRow.length > 0 && rows.length < studioMaxSheetRows) rows.push(currentRow);
  }
  return { rows, truncated };
};

export const parseTsvClipboard = (rawText: string): ReadonlyArray<ReadonlyArray<string>> =>
  parseTsvClipboardDetailed(rawText).rows;

export interface BuiltPasteCells {
  readonly cells: Readonly<Record<string, StudioSheetCellPatch | null>>;
  readonly endRow: number;
  readonly endCol: number;
  readonly cellCount: number;
  readonly truncated: boolean;
}

/**
 * Maps a parsed 2D clipboard matrix onto a single batched `set_cells` map
 * starting at `anchor`, bounded to `[1..studioMaxSheetRows]`, `[1..studioMaxSheetCols]`,
 * and `studioMaxSheetRangeExpand` cells. When `visibleRowOrder` is supplied (active
 * filter), consecutive pasted rows land only on visible row numbers.
 */
export const buildPasteCellsMap = (
  anchor: SheetCoord,
  matrix: ReadonlyArray<ReadonlyArray<string>>,
  visibleRowOrder?: ReadonlyArray<number>,
): BuiltPasteCells => {
  const cells: Record<string, StudioSheetCellPatch | null> = {};
  let endRow = anchor.row;
  let endCol = anchor.col;
  let cellCount = 0;
  let truncated = false;
  const anchorVisibleIdx = visibleRowOrder !== undefined ? visibleRowOrder.indexOf(anchor.row) : -1;
  if (visibleRowOrder !== undefined && anchorVisibleIdx < 0) {
    // Active filter hides the anchor row — never silently overwrite hidden rows.
    return {
      cells: {},
      endRow: anchor.row,
      endCol: anchor.col,
      cellCount: 0,
      truncated: matrix.length > 0,
    };
  }

  for (let rIdx = 0; rIdx < matrix.length; rIdx += 1) {
    let targetRow: number;
    if (visibleRowOrder !== undefined) {
      const mapped = visibleRowOrder[anchorVisibleIdx + rIdx];
      if (mapped === undefined) {
        truncated = true;
        break;
      }
      targetRow = mapped;
    } else {
      targetRow = anchor.row + rIdx;
    }
    if (targetRow > studioMaxSheetRows) {
      truncated = true;
      break;
    }
    const rowVals = matrix[rIdx]!;
    for (let cIdx = 0; cIdx < rowVals.length; cIdx += 1) {
      const targetCol = anchor.col + cIdx;
      if (targetCol > studioMaxSheetCols) {
        truncated = true;
        break;
      }
      if (cellCount >= studioMaxSheetRangeExpand) {
        truncated = true;
        break;
      }
      const ref = formatA1Ref(targetRow, targetCol);
      const rawVal = rowVals[cIdx]!;
      const boundedVal =
        rawVal.length > studioMaxSheetFormulaLength
          ? rawVal.slice(0, studioMaxSheetFormulaLength)
          : rawVal;
      // Use `{ input: "" }` for empty pasted cells so existing numberFormat/style is preserved
      // (while `studioSheetsPatch` automatically deletes empty unformatted/unstyled cells).
      cells[ref] = { input: boundedVal };
      cellCount += 1;
      if (targetRow > endRow) {
        endRow = targetRow;
      }
      if (targetCol > endCol) {
        endCol = targetCol;
      }
    }
    if (cellCount >= studioMaxSheetRangeExpand) {
      break;
    }
  }

  return { cells, endRow, endCol, cellCount, truncated };
};

/**
 * Computes view-level visible data rows (strictly below `frozenRows`) without
 * mutating underlying sheet row numbers so edits on a filtered row still target
 * its true A1 address.
 */
export const computeVisibleDataRows = (
  sheet: StudioSheetDefinition,
  rowCount: number,
  frozenRows: number,
  maxPopulatedRow: number,
  filter: SheetColumnFilter | null,
): VisibleDataRowsModel => {
  const clampedFrozen = Math.max(0, Math.min(rowCount, frozenRows));
  const totalDataRows = Math.max(0, rowCount - clampedFrozen);
  const trimmedQuery = filter?.query.trim().toLowerCase() ?? "";

  if (filter === null || trimmedQuery.length === 0) {
    return {
      filtered: false,
      frozenRows: clampedFrozen,
      totalDataRows,
      visibleCount: totalDataRows,
      matchedRows: null,
    };
  }

  const colLetters = colIndexToLetters(clampSheetCol(filter.col));
  const lastRowToCheck = Math.min(rowCount, Math.max(clampedFrozen, maxPopulatedRow));
  const matched: Array<number> = [];
  for (let row = clampedFrozen + 1; row <= lastRowToCheck; row += 1) {
    const cell = sheet.cells[`${colLetters}${row}`];
    if (cell === undefined) {
      continue;
    }
    const display = getCellDisplayText(cell).toLowerCase();
    const input = cell.input.toLowerCase();
    if (display.includes(trimmedQuery) || input.includes(trimmedQuery)) {
      matched.push(row);
    }
  }

  return {
    filtered: true,
    frozenRows: clampedFrozen,
    totalDataRows: Math.max(0, lastRowToCheck - clampedFrozen),
    visibleCount: matched.length,
    matchedRows: matched,
  };
};

export const rowAtVisibleIndex = (
  model: VisibleDataRowsModel,
  visibleIndex: number,
): number | null => {
  if (visibleIndex < 0 || visibleIndex >= model.visibleCount) {
    return null;
  }
  if (model.matchedRows !== null) {
    return model.matchedRows[visibleIndex] ?? null;
  }
  return model.frozenRows + 1 + visibleIndex;
};

export const visibleIndexOfRow = (model: VisibleDataRowsModel, sheetRow: number): number => {
  if (sheetRow <= model.frozenRows) {
    return -1;
  }
  if (model.matchedRows === null) {
    const idx = sheetRow - model.frozenRows - 1;
    return idx >= 0 && idx < model.visibleCount ? idx : -1;
  }
  let lo = 0;
  let hi = model.matchedRows.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const val = model.matchedRows[mid]!;
    if (val === sheetRow) {
      return mid;
    }
    if (val < sheetRow) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return -1;
};

export interface SheetColumnWindow {
  /** 1-based column -> sticky `left` offset in px (including row header width) for frozen columns. */
  readonly frozenOffsets: Readonly<Record<number, number>>;
  /** Scrollable visible 1-based columns `[startScrollCol..endScrollCol]` inclusive (empty when start > end). */
  readonly startScrollCol: number;
  readonly endScrollCol: number;
  readonly leftSpacerWidth: number;
  readonly rightSpacerWidth: number;
  readonly totalWidth: number;
}

/**
 * Computes frozen sticky column offsets and horizontally virtualized scrollable
 * column range so wide sheets (up to 512 columns) only mount visible DOM cells.
 */
export const computeColumnWindow = (args: {
  readonly sheet: StudioSheetDefinition;
  readonly colCount: number;
  readonly frozenCols: number;
  readonly widthOverrides?: Readonly<Record<number, number>>;
  readonly scrollLeft: number;
  readonly viewportWidth: number;
  readonly overscanCols?: number;
}): SheetColumnWindow => {
  const { sheet, colCount, widthOverrides, scrollLeft, viewportWidth, overscanCols = 4 } = args;
  const clampedFrozen = Math.max(0, Math.min(colCount, args.frozenCols));

  const widths: Array<number> = Array.from({ length: colCount + 1 }, () => 0);
  const frozenOffsets: Record<number, number> = {};
  let frozenTotalWidth = 0;
  for (let c = 1; c <= colCount; c += 1) {
    const w = widthOverrides?.[c] ?? getColumnWidthPx(sheet, c);
    widths[c] = w;
    if (c <= clampedFrozen) {
      frozenOffsets[c] = sheetRowHeaderWidthPx + frozenTotalWidth;
      frozenTotalWidth += w;
    }
  }

  const scrollableStart = clampedFrozen + 1;
  if (scrollableStart > colCount) {
    return {
      frozenOffsets,
      startScrollCol: 1,
      endScrollCol: 0,
      leftSpacerWidth: 0,
      rightSpacerWidth: 0,
      totalWidth: sheetRowHeaderWidthPx + frozenTotalWidth,
    };
  }

  const visibleScrollWidth = Math.max(
    200,
    viewportWidth - sheetRowHeaderWidthPx - frozenTotalWidth,
  );
  const targetLeft = Math.max(0, scrollLeft);
  const targetRight = targetLeft + visibleScrollWidth;

  let cursor = 0;
  let firstVisible = scrollableStart;
  let lastVisible = colCount;
  let foundFirst = false;
  const prefixLeft: Array<number> = Array.from({ length: colCount + 2 }, () => 0);
  prefixLeft[scrollableStart] = 0;

  for (let c = scrollableStart; c <= colCount; c += 1) {
    const w = widths[c]!;
    const colRight = cursor + w;
    if (!foundFirst && colRight > targetLeft) {
      firstVisible = c;
      foundFirst = true;
    }
    if (cursor <= targetRight) {
      lastVisible = c;
    }
    cursor = colRight;
    prefixLeft[c + 1] = cursor;
  }

  const startScrollCol = Math.max(scrollableStart, firstVisible - overscanCols);
  const endScrollCol = Math.min(colCount, lastVisible + overscanCols);
  const leftSpacerWidth = prefixLeft[startScrollCol] ?? 0;
  const rightSpacerWidth = Math.max(0, cursor - (prefixLeft[endScrollCol + 1] ?? cursor));

  return {
    frozenOffsets,
    startScrollCol,
    endScrollCol,
    leftSpacerWidth,
    rightSpacerWidth,
    totalWidth: sheetRowHeaderWidthPx + frozenTotalWidth + cursor,
  };
};

const cellToRestorePatch = (cell: StudioSheetCell | undefined): StudioSheetCellPatch | null => {
  if (cell === undefined) {
    return null;
  }
  return {
    input: cell.input,
    numberFormat: cell.numberFormat ?? null,
    style: cell.style ?? null,
  };
};

export const buildCellPatchesUndoEntry = (
  sheet: StudioSheetDefinition,
  label: string,
  nextCells: Readonly<Record<string, StudioSheetCellPatch | null>>,
): SheetUndoEntry => {
  const undoCells: Record<string, StudioSheetCellPatch | null> = {};
  for (const addr of Object.keys(nextCells)) {
    undoCells[addr] = cellToRestorePatch(sheet.cells[addr]);
  }
  return {
    label,
    redoOps: [{ op: "set_cells", sheetId: sheet.sheetId, cells: nextCells }],
    undoOps: [{ op: "set_cells", sheetId: sheet.sheetId, cells: undoCells }],
  };
};

export const buildClearSelectionUndoEntry = (
  sheet: StudioSheetDefinition,
  sel: SheetSelectionRange,
  visibleRowSet?: ReadonlySet<number>,
): SheetUndoEntry | null => {
  const refs = expandSelectionRefs(sel, studioMaxSheetRangeExpand, visibleRowSet);
  const nextCells: Record<string, StudioSheetCellPatch | null> = {};
  let changed = false;
  for (const ref of refs) {
    const existing = sheet.cells[ref];
    if (existing !== undefined && existing.input.length > 0) {
      // Preserve formatting/style if present, clear input; if no style/format, delete cell.
      nextCells[ref] =
        existing.numberFormat !== undefined || existing.style !== undefined ? { input: "" } : null;
      changed = true;
    }
  }
  if (!changed) {
    return null;
  }
  return buildCellPatchesUndoEntry(sheet, "Clear cells", nextCells);
};

export const buildStyleOrFormatUndoEntry = (
  sheet: StudioSheetDefinition,
  sel: SheetSelectionRange,
  label: string,
  buildPatch: (existing: StudioSheetCell | undefined) => StudioSheetCellPatch,
  visibleRowSet?: ReadonlySet<number>,
): SheetUndoEntry | null => {
  const refs = expandSelectionRefs(sel, studioMaxSheetRangeExpand, visibleRowSet);
  if (refs.length === 0) {
    return null;
  }
  const nextCells: Record<string, StudioSheetCellPatch | null> = {};
  for (const ref of refs) {
    nextCells[ref] = buildPatch(sheet.cells[ref]);
  }
  return buildCellPatchesUndoEntry(sheet, label, nextCells);
};

export const buildFreezeUndoEntry = (
  sheet: StudioSheetDefinition,
  nextFrozenRows: number,
  nextFrozenCols: number,
): SheetUndoEntry => ({
  label: "Freeze panes",
  redoOps: [
    {
      op: "set_freeze",
      sheetId: sheet.sheetId,
      frozenRows: nextFrozenRows,
      frozenCols: nextFrozenCols,
    },
  ],
  undoOps: [
    {
      op: "set_freeze",
      sheetId: sheet.sheetId,
      frozenRows: sheet.frozenRows ?? 0,
      frozenCols: sheet.frozenCols ?? 0,
    },
  ],
});

export const buildColumnWidthUndoEntry = (
  sheet: StudioSheetDefinition,
  col: number,
  nextWidth: number | null,
): SheetUndoEntry => {
  const prevWidth = sheet.columnWidths?.[String(col)] ?? null;
  return {
    label: `Resize column ${colIndexToLetters(col)}`,
    redoOps: [{ op: "set_column_width", sheetId: sheet.sheetId, column: col, width: nextWidth }],
    undoOps: [{ op: "set_column_width", sheetId: sheet.sheetId, column: col, width: prevWidth }],
  };
};

export const buildChartUpsertUndoEntry = (
  workbook: StudioSheetsWorkbook,
  nextChart: StudioSheetChartBinding,
): SheetUndoEntry => {
  const existing = workbook.charts.find((c) => c.id === nextChart.id);
  return {
    label: existing !== undefined ? "Update chart" : "Add chart",
    redoOps: [{ op: "upsert_sheet_chart", chart: nextChart }],
    undoOps:
      existing !== undefined
        ? [{ op: "upsert_sheet_chart", chart: existing }]
        : [{ op: "remove_sheet_chart", chartId: nextChart.id }],
  };
};

export const buildChartRemoveUndoEntry = (
  workbook: StudioSheetsWorkbook,
  chartId: string,
): SheetUndoEntry | null => {
  const existing = workbook.charts.find((c) => c.id === chartId);
  if (existing === undefined) {
    return null;
  }
  return {
    label: "Remove chart",
    redoOps: [{ op: "remove_sheet_chart", chartId }],
    undoOps: [{ op: "upsert_sheet_chart", chart: existing }],
  };
};

export const buildSheetRenameUndoEntry = (
  sheet: StudioSheetDefinition,
  nextName: string,
): SheetUndoEntry => ({
  label: "Rename sheet",
  redoOps: [{ op: "rename_sheet", sheetId: sheet.sheetId, name: nextName }],
  undoOps: [{ op: "rename_sheet", sheetId: sheet.sheetId, name: sheet.name }],
});

export const pushUndoEntry = (
  stack: ReadonlyArray<SheetUndoEntry>,
  entry: SheetUndoEntry,
  maxEntries: number = sheetMaxUndoHistory,
): ReadonlyArray<SheetUndoEntry> => {
  const next = [...stack, entry];
  return next.length > maxEntries ? next.slice(next.length - maxEntries) : next;
};

export const generateNextSheetName = (sheets: ReadonlyArray<StudioSheetDefinition>): string => {
  const existing = new Set(sheets.map((s) => s.name.toLowerCase()));
  for (let i = sheets.length + 1; i <= 1000; i += 1) {
    const candidate = `Sheet${i}`;
    if (!existing.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return `Sheet${Date.now() % 100_000}`;
};

export const mergeCellStyle = (
  existing: StudioSheetCellStyle | undefined,
  // A key set to `undefined` clears that style.
  patch: { readonly [K in keyof StudioSheetCellStyle]?: StudioSheetCellStyle[K] | undefined },
): StudioSheetCellStyle | null => {
  const merged: {
    bold?: boolean;
    italic?: boolean;
    align?: NonNullable<StudioSheetCellStyle["align"]>;
    bgColor?: string;
    textColor?: string;
  } = { ...existing };

  if ("bold" in patch) {
    if (patch.bold) merged.bold = true;
    else delete merged.bold;
  }
  if ("italic" in patch) {
    if (patch.italic) merged.italic = true;
    else delete merged.italic;
  }
  if ("align" in patch) {
    if (patch.align !== undefined) merged.align = patch.align;
    else delete merged.align;
  }
  if ("bgColor" in patch) {
    if (patch.bgColor !== undefined) merged.bgColor = patch.bgColor;
    else delete merged.bgColor;
  }
  if ("textColor" in patch) {
    if (patch.textColor !== undefined) merged.textColor = patch.textColor;
    else delete merged.textColor;
  }
  return Object.keys(merged).length > 0 ? merged : null;
};

/**
 * Infers a reasonable initial chart binding from the active selection (e.g.
 * `A1:C5` -> categories `A2:A5`, series `B2:B5`, `C2:C5` when row 1 holds headers).
 */
export const inferChartBindingFromSelection = (
  sheet: StudioSheetDefinition,
  sel: SheetSelectionRange,
  existingCharts: ReadonlyArray<StudioSheetChartBinding>,
  kind: StudioChartKind = "column",
): StudioSheetChartBinding => {
  const norm = normalizeSelectionRange(sel);
  const existingIds = new Set(existingCharts.map((c) => c.id));
  let chartId = `chart-${existingCharts.length + 1}`;
  for (let i = 1; i <= 1000; i += 1) {
    const candidate = `chart-${i}`;
    if (!existingIds.has(candidate)) {
      chartId = candidate;
      break;
    }
  }

  const rowSpan = norm.endRow - norm.startRow + 1;
  const colSpan = norm.endCol - norm.startCol + 1;

  // Multi-column table with labels in first column and 1+ numeric columns.
  if (colSpan >= 2 && rowSpan >= 2) {
    const firstSeriesTop = sheet.cells[formatA1Ref(norm.startRow, norm.startCol + 1)];
    const hasHeaderRow =
      rowSpan >= 3 && firstSeriesTop !== undefined && !isNumericCell(firstSeriesTop);
    const dataStartRow = hasHeaderRow ? norm.startRow + 1 : norm.startRow;
    const categoriesRange = `${formatA1Ref(dataStartRow, norm.startCol)}:${formatA1Ref(norm.endRow, norm.startCol)}`;
    const seriesRanges: Array<StudioSheetChartSeriesBinding> = [];
    const maxSeries = kind === "pie" || kind === "doughnut" ? 1 : Math.min(8, colSpan - 1);
    for (let s = 0; s < maxSeries; s += 1) {
      const col = norm.startCol + 1 + s;
      const headerCell = hasHeaderRow ? sheet.cells[formatA1Ref(norm.startRow, col)] : undefined;
      const name = getCellDisplayText(headerCell).trim() || `Series ${s + 1}`;
      seriesRanges.push({
        id: `series-${s + 1}`,
        name,
        range: `${formatA1Ref(dataStartRow, col)}:${formatA1Ref(norm.endRow, col)}`,
      });
    }
    return {
      id: chartId,
      sheetId: sheet.sheetId,
      kind,
      title: `${sheet.name} Chart`,
      categoriesRange,
      seriesRanges,
      legendPosition: "bottom",
    };
  }

  // Fallback for single-cell or 1-column selection: use A2:A5 & B2:B5 defaults.
  return {
    id: chartId,
    sheetId: sheet.sheetId,
    kind,
    title: `${sheet.name} Chart`,
    categoriesRange: "A2:A5",
    seriesRanges: [{ id: "series-1", name: "Series 1", range: "B2:B5" }],
    legendPosition: "bottom",
  };
};
