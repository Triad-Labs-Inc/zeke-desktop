import type {
  StudioChartKind,
  StudioChartLegendPosition,
  StudioChartSpec,
  StudioChartValueAxis,
} from "./studioCharts.ts";

/**
 * Pure, Effect-free Native Sheets IR types, bounded limits, A1 coordinate
 * helpers, sheet name/ID validators, and default workbook builder.
 *
 * Lowercase filename so Electron Main, IronCalc Worker, Runner, and Renderer
 * can share exact types and A1 coordinate logic without bundling Effect.
 */

export const studioSheetsSchemaVersion = 1 as const;

export const studioMaxSheets = 64;
export const studioMaxSheetCells = 100_000;
export const studioMaxSheetRows = 50_000;
export const studioMaxSheetCols = 512;
export const studioMaxSheetFormulaLength = 8_192;
export const studioMaxSheetRangeExpand = 10_000;
export const studioMaxSheetCharts = 64;
export const studioMaxSheetNamedRanges = 256;
export const studioMaxSheetNameLength = 31;
export const studioMaxSheetIdLength = 128;
/**
 * The longest a formula typed within {@link studioMaxSheetFormulaLength}
 * can read once the sheets it names are renamed: each typed character at
 * most a reference to a one-character name, which can become a quoted
 * 31-character name with every character a doubled quote.
 */
export const studioMaxRenamedFormulaLength =
  studioMaxSheetFormulaLength * (2 * studioMaxSheetNameLength + 2);
/**
 * The most characters one workbook's formulas past
 * {@link studioMaxSheetFormulaLength} may hold together: measuring that
 * many takes a fraction of a second however many formulas share them.
 */
export const studioMaxLongFormulaTotalLength = studioMaxRenamedFormulaLength;
export const studioMaxSheetNumberFormatLength = 128;
export const studioMaxSheetFrozenRows = 200;
export const studioMaxSheetFrozenCols = 50;
export const studioMinSheetColumnWidth = 10;
export const studioMaxSheetColumnWidth = 2_000;
export const studioMinSheetRowHeight = 8;
export const studioMaxSheetRowHeight = 1_000;
export const studioMaxSheetPatchOps = 200;
export const studioMaxIronCalcSnapshotBase64Length = 6 * 1024 * 1024;

export const studioSheetCellAligns = ["left", "center", "right"] as const;
export type StudioSheetCellAlign = (typeof studioSheetCellAligns)[number];

export type StudioSheetScalarValue = string | number | boolean | null;

export interface StudioSheetCellStyle {
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly align?: StudioSheetCellAlign;
  readonly bgColor?: string;
  readonly textColor?: string;
}

export interface StudioSheetCell {
  readonly input: string;
  readonly value?: StudioSheetScalarValue;
  readonly formatted?: string;
  readonly error?: string | null;
  readonly numberFormat?: string;
  readonly style?: StudioSheetCellStyle;
}

export interface StudioSheetCellPatch {
  readonly input?: string | null;
  readonly numberFormat?: string | null;
  readonly style?: StudioSheetCellStyle | null;
}

export interface StudioSheetDefinition {
  readonly sheetId: string;
  readonly name: string;
  readonly index: number;
  readonly frozenRows?: number;
  readonly frozenCols?: number;
  readonly columnWidths?: Readonly<Record<string, number>>;
  readonly rowHeights?: Readonly<Record<string, number>>;
  readonly cells: Readonly<Record<string, StudioSheetCell>>;
}

export interface StudioSheetNamedRange {
  readonly name: string;
  readonly formula: string;
  readonly scopeSheetId?: string;
}

export interface StudioSheetChartSeriesBinding {
  readonly id: string;
  readonly name: string;
  readonly range: string;
  readonly color?: string;
}

export interface StudioSheetChartBinding {
  readonly id: string;
  readonly sheetId: string;
  readonly kind: StudioChartKind;
  readonly title?: string;
  readonly subtitle?: string;
  readonly categoriesRange: string;
  readonly seriesRanges: ReadonlyArray<StudioSheetChartSeriesBinding>;
  readonly xValuesRange?: string;
  readonly valueAxis?: StudioChartValueAxis;
  readonly legendPosition?: StudioChartLegendPosition;
  readonly showDataLabels?: boolean;
  readonly showGridlines?: boolean;
  readonly stacked?: boolean;
  readonly palette?: ReadonlyArray<string>;
  readonly spec?: StudioChartSpec;
}

export interface StudioSheetsEvaluationSummary {
  readonly evaluatedAt: string;
  readonly formulaErrorCount: number;
  readonly cellCount: number;
  readonly sheetCount: number;
}

export interface StudioSheetsWorkbook {
  readonly schemaVersion: typeof studioSheetsSchemaVersion;
  readonly sheets: ReadonlyArray<StudioSheetDefinition>;
  readonly namedRanges?: ReadonlyArray<StudioSheetNamedRange>;
  readonly charts: ReadonlyArray<StudioSheetChartBinding>;
  readonly ironCalcSnapshotBase64?: string;
  readonly evaluationSummary?: StudioSheetsEvaluationSummary;
}

export type StudioSheetPatchOp =
  | {
      readonly op: "set_cell";
      readonly sheetId: string;
      readonly cell: string;
      readonly input?: string | null;
      readonly numberFormat?: string | null;
      readonly style?: StudioSheetCellStyle | null;
    }
  | {
      readonly op: "set_cells";
      readonly sheetId: string;
      readonly cells: Readonly<Record<string, StudioSheetCellPatch | null>>;
    }
  | {
      readonly op: "add_sheet";
      readonly sheetId?: string;
      readonly name: string;
      readonly index?: number;
      readonly frozenRows?: number;
      readonly frozenCols?: number;
      readonly cells?: Readonly<Record<string, StudioSheetCell>>;
    }
  | {
      readonly op: "rename_sheet";
      readonly sheetId: string;
      readonly name: string;
    }
  | {
      readonly op: "delete_sheet";
      readonly sheetId: string;
    }
  | {
      readonly op: "reorder_sheets";
      readonly sheetIds: ReadonlyArray<string>;
    }
  | {
      readonly op: "set_freeze";
      readonly sheetId: string;
      readonly frozenRows?: number;
      readonly frozenCols?: number;
    }
  | {
      readonly op: "set_column_width";
      readonly sheetId: string;
      readonly column: string | number;
      readonly width: number | null;
    }
  | {
      readonly op: "set_row_height";
      readonly sheetId: string;
      readonly row: number;
      readonly height: number | null;
    }
  | {
      readonly op: "set_named_range";
      readonly name: string;
      readonly formula: string;
      readonly scopeSheetId?: string;
    }
  | {
      readonly op: "remove_named_range";
      readonly name: string;
      readonly scopeSheetId?: string;
    }
  | {
      readonly op: "upsert_sheet_chart";
      readonly chart: StudioSheetChartBinding;
    }
  | {
      readonly op: "remove_sheet_chart";
      readonly chartId: string;
    };

export interface StudioSheetPatchPayload {
  readonly sheetOps: ReadonlyArray<StudioSheetPatchOp>;
}

export type StudioSheetsValidationIssueCode = "invalid_payload" | "limit_exceeded";

export interface StudioSheetsValidationIssue {
  readonly path: string;
  readonly code: StudioSheetsValidationIssueCode;
  readonly message: string;
}

export type StudioSheetsValidationResult =
  | { readonly ok: true; readonly value: StudioSheetsWorkbook }
  | { readonly ok: false; readonly issues: ReadonlyArray<StudioSheetsValidationIssue> };

export interface ParsedA1Ref {
  readonly row: number;
  readonly col: number;
  readonly canonical: string;
}

export interface ParsedA1Range {
  readonly startRow: number;
  readonly startCol: number;
  readonly endRow: number;
  readonly endCol: number;
  readonly canonical: string;
}

const prototypePollutingKeys: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const safeSheetIdPattern = /^[A-Za-z0-9_.:-]{1,128}$/;
const forbiddenSheetNameChars = /[:\\/?*[\]]/;
const a1RefPattern = /^\$?([A-Za-z]{1,4})\$?([1-9][0-9]{0,6})$/;
const colLettersPattern = /^[A-Za-z]{1,4}$/;
const namedRangeNamePattern = /^[A-Za-z_][A-Za-z0-9_.]{0,127}$/;

export const isPrototypePollutingKey = (key: string): boolean => prototypePollutingKeys.has(key);

export const hasControlChars = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      return true;
    }
    if (code === 0x7f) {
      return true;
    }
  }
  return false;
};

/** Validates a stable sheet identifier (safe segment, non-polluting, 1–128 chars). */
export const isSafeSheetId = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length >= 1 &&
  value.length <= studioMaxSheetIdLength &&
  !prototypePollutingKeys.has(value) &&
  value.isWellFormed() &&
  safeSheetIdPattern.test(value);

/**
 * Validates an Excel-compatible worksheet name:
 * 1–31 chars, non-empty after trim, no `: \ / ? * [ ]`, no leading or
 * trailing single quote, no control characters, and non-polluting.
 */
export const isValidSheetName = (value: unknown): value is string => {
  if (typeof value !== "string" || !value.isWellFormed()) {
    return false;
  }
  if (value.length < 1 || value.length > studioMaxSheetNameLength) {
    return false;
  }
  if (value.trim().length === 0) {
    return false;
  }
  if (prototypePollutingKeys.has(value)) {
    return false;
  }
  if (forbiddenSheetNameChars.test(value)) {
    return false;
  }
  if (value.startsWith("'") || value.endsWith("'")) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return true;
};

/** Validates an Excel-compatible defined/named range identifier. */
export const isValidNamedRangeName = (value: unknown): value is string =>
  typeof value === "string" &&
  value.isWellFormed() &&
  !prototypePollutingKeys.has(value) &&
  namedRangeNamePattern.test(value) &&
  parseA1Ref(value) === null;

/** Converts a 1-based column index (`1` -> `"A"`, `27` -> `"AA"`) into column letters. */
export const colIndexToLetters = (col: number): string => {
  if (!Number.isInteger(col) || col < 1 || col > studioMaxSheetCols) {
    throw new RangeError(`Column index ${col} is out of bounds (1..${studioMaxSheetCols}).`);
  }
  let n = col;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
};

/** Converts column letters (`"A"` -> `1`, `"AA"` -> `27`) into a 1-based column index, or `null` if invalid/out of bounds. */
export const colLettersToIndex = (letters: string): number | null => {
  if (!colLettersPattern.test(letters)) {
    return null;
  }
  const upper = letters.toUpperCase();
  let col = 0;
  for (let i = 0; i < upper.length; i += 1) {
    col = col * 26 + (upper.charCodeAt(i) - 64);
    if (col > studioMaxSheetCols) {
      return null;
    }
  }
  return col >= 1 && col <= studioMaxSheetCols ? col : null;
};

/** Formats 1-based `(row, col)` into canonical A1 notation (e.g. `(5, 7)` -> `"G5"`). */
export const formatA1Ref = (row: number, col: number): string => {
  if (!Number.isInteger(row) || row < 1 || row > studioMaxSheetRows) {
    throw new RangeError(`Row index ${row} is out of bounds (1..${studioMaxSheetRows}).`);
  }
  return `${colIndexToLetters(col)}${row}`;
};

/** Parses an A1 cell reference (`"A1"`, `"$G$5"`, `"g5"`) within bounded sheet dimensions. */
export const parseA1Ref = (ref: string): ParsedA1Ref | null => {
  if (typeof ref !== "string" || ref.length < 2 || ref.length > 16) {
    return null;
  }
  const match = a1RefPattern.exec(ref.trim());
  if (match === null) {
    return null;
  }
  const col = colLettersToIndex(match[1]!);
  const row = Number.parseInt(match[2]!, 10);
  if (col === null || !Number.isInteger(row) || row < 1 || row > studioMaxSheetRows) {
    return null;
  }
  return { row, col, canonical: `${colIndexToLetters(col)}${row}` };
};

/** Parses a single-cell or rectangular A1 range (`"B2"` or `"B2:Y2"`), normalized so start <= end. */
export const parseA1Range = (range: string): ParsedA1Range | null => {
  if (typeof range !== "string") {
    return null;
  }
  const trimmed = range.trim();
  if (trimmed.length === 0 || trimmed.length > 36) {
    return null;
  }
  const parts = trimmed.split(":");
  if (parts.length === 1) {
    const single = parseA1Ref(parts[0]!);
    if (single === null) {
      return null;
    }
    return {
      startRow: single.row,
      startCol: single.col,
      endRow: single.row,
      endCol: single.col,
      canonical: single.canonical,
    };
  }
  if (parts.length !== 2) {
    return null;
  }
  const a = parseA1Ref(parts[0]!);
  const b = parseA1Ref(parts[1]!);
  if (a === null || b === null) {
    return null;
  }
  const startRow = Math.min(a.row, b.row);
  const endRow = Math.max(a.row, b.row);
  const startCol = Math.min(a.col, b.col);
  const endCol = Math.max(a.col, b.col);
  const canonical =
    startRow === endRow && startCol === endCol
      ? formatA1Ref(startRow, startCol)
      : `${formatA1Ref(startRow, startCol)}:${formatA1Ref(endRow, endCol)}`;
  return { startRow, startCol, endRow, endCol, canonical };
};

/**
 * Expands an A1 range in row-major order into canonical cell addresses,
 * returning `null` if invalid or if expansion exceeds `maxCells`.
 */
export const expandA1Range = (
  range: string,
  maxCells: number = studioMaxSheetRangeExpand,
): ReadonlyArray<string> | null => {
  const parsed = parseA1Range(range);
  if (parsed === null) {
    return null;
  }
  const cap = Math.min(studioMaxSheetRangeExpand, Math.max(1, Math.floor(maxCells)));
  const count = (parsed.endRow - parsed.startRow + 1) * (parsed.endCol - parsed.startCol + 1);
  if (!Number.isSafeInteger(count) || count > cap) {
    return null;
  }
  const refs: Array<string> = [];
  for (let r = parsed.startRow; r <= parsed.endRow; r += 1) {
    for (let c = parsed.startCol; c <= parsed.endCol; c += 1) {
      refs.push(formatA1Ref(r, c));
    }
  }
  return refs;
};

/** Synthesizes a clean valid 1-sheet workbook when `doc.body?.workbook` is omitted on create. */
export const createDefaultStudioSheetsWorkbook = (_title?: string): StudioSheetsWorkbook => ({
  schemaVersion: studioSheetsSchemaVersion,
  sheets: [
    {
      sheetId: "sheet-1",
      name: "Sheet1",
      index: 0,
      cells: {},
    },
  ],
  charts: [],
});
