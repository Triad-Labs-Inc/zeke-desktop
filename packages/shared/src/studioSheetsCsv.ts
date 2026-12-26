import { studioMaxDocumentBytes } from "./studioDocumentContracts.ts";
import {
  formatA1Ref,
  isValidSheetName,
  parseA1Ref,
  studioMaxSheetCells,
  studioMaxSheetCols,
  studioMaxSheetFormulaLength,
  studioMaxSheetNameLength,
  studioMaxSheetRows,
  studioSheetsSchemaVersion,
  type StudioSheetCell,
  type StudioSheetDefinition,
  type StudioSheetsWorkbook,
} from "./studioSheetsTypes.ts";

/**
 * Pure, Effect-free RFC-4180 CSV parser, importer, and serializer for Native
 * Sheets (`.sheets.json`).
 *
 * Security & fidelity invariants:
 * - Never executes imported CSV formulas silently: any cell beginning with `=`
 *   is stored as a literal string (`'=...`) so IronCalc displays the exact text
 *   without executing untrusted formula expressions, and emits an explicit
 *   import disclosure warning.
 * - Preserves leading-zero identifiers (e.g. `"00123"`) as literal text (`'00123`)
 *   while allowing standard finite numbers to import as numeric values.
 * - Always emits explicit single-sheet & feature-limitation disclosures on CSV
 *   export so multi-sheet workbooks, formulas, styles, named ranges, and charts
 *   are never silently dropped.
 */

export interface ParseCsvOptions {
  /** What stands between two fields; a comma by default. */
  readonly delimiter?: "," | ";" | "\t" | "|";
  readonly maxRows?: number;
  readonly maxCols?: number;
  readonly maxCells?: number;
  readonly maxCellLength?: number;
}

export type ParsedCsvResult =
  | {
      readonly ok: true;
      readonly rows: ReadonlyArray<ReadonlyArray<string>>;
      readonly rowCount: number;
      readonly colCount: number;
      readonly cellCount: number;
    }
  | {
      readonly ok: false;
      readonly code: "invalid_payload" | "limit_exceeded";
      readonly message: string;
    };

/** What a CSV cell becomes: its input, and how that is shown when the input does not say. */
export type CsvCellInput = string | Pick<StudioSheetCell, "input" | "numberFormat">;

export type CsvImportResult =
  | {
      readonly ok: true;
      readonly workbook: StudioSheetsWorkbook;
      readonly warnings: ReadonlyArray<string>;
    }
  | {
      readonly ok: false;
      readonly code: "invalid_payload" | "limit_exceeded";
      readonly message: string;
    };

export type CsvExportResult =
  | {
      readonly ok: true;
      readonly sheet: StudioSheetDefinition;
      readonly csv: string;
      readonly warnings: ReadonlyArray<string>;
    }
  | {
      readonly ok: false;
      readonly code: "not_found" | "invalid_payload" | "limit_exceeded";
      readonly message: string;
    };

export const studioMaxCsvExportBytes = studioMaxDocumentBytes;

const leadingZeroDigitsPattern = /^0[0-9]+$/;
const plainSignedNumberPattern =
  /^[+-](?:(?:0|[1-9][0-9]*)(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;
const formattedSignedNumberPattern =
  /^[+-]\s*[$€£¥₹]?\s*(?:[0-9][0-9,]*(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?%?$/;

const isPlainSignedFiniteNumber = (trimmed: string): boolean =>
  plainSignedNumberPattern.test(trimmed) && Number.isFinite(Number(trimmed));

/**
 * Detects CSV cell strings that IronCalc (or Excel/Calc) would interpret as a
 * formula expression rather than plain text or a plain signed finite number.
 */
const isFormulaLikeCsvText = (valueText: string): boolean => {
  const trimmed = valueText.trim();
  if (valueText.length === 0 || trimmed.length === 0) {
    return false;
  }
  const first = valueText[0]!;
  const firstTrim = trimmed[0]!;
  if (first === "=" || firstTrim === "=" || first === "@" || firstTrim === "@") {
    return true;
  }
  if (first === "+" || first === "-" || firstTrim === "+" || firstTrim === "-") {
    return !isPlainSignedFiniteNumber(trimmed);
  }
  return false;
};

/**
 * Detects exported CSV values that external spreadsheet apps (Excel / LibreOffice
 * Calc) could execute as formulas (CWE-1236).
 *
 * Never exempts `=`, `@`, `\t`, or `\r` prefixes regardless of cell value type
 * (protecting against malicious custom `numberFormat` strings on numeric cells).
 * For `+`/`-`, exempts only genuine formatted signed numbers / currencies / percents.
 */
const isCsvExportFormulaRisk = (text: string, isNumericValue: boolean): boolean => {
  if (text.length === 0) {
    return false;
  }
  const first = text[0]!;
  const trimmed = text.trim();
  const firstTrim = trimmed[0] ?? "";
  if (
    first === "\t" ||
    first === "\r" ||
    first === "=" ||
    firstTrim === "=" ||
    first === "@" ||
    firstTrim === "@"
  ) {
    return true;
  }
  if (first === "+" || first === "-" || firstTrim === "+" || firstTrim === "-") {
    if (isPlainSignedFiniteNumber(trimmed)) {
      return false;
    }
    if (isNumericValue && formattedSignedNumberPattern.test(trimmed)) {
      return false;
    }
    return true;
  }
  return false;
};

const stripDisallowedControlChars = (
  value: string,
): { readonly text: string; readonly stripped: boolean } => {
  let out = "";
  let stripped = false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      stripped = true;
      continue;
    }
    out += value[i]!;
  }
  return { text: stripped ? out : value, stripped };
};

export const sanitizeCsvSheetName = (rawName: string | undefined): string => {
  if (rawName === undefined) {
    return "Sheet1";
  }
  const withoutControls = Array.from(rawName.trim(), (ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? " " : ch;
  }).join("");
  const cleaned = withoutControls
    .replaceAll(/[:\\/?*[\]]+/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim()
    .replace(/^'+|'+$/g, "")
    .slice(0, studioMaxSheetNameLength)
    .trim()
    .replace(/^'+|'+$/g, "");
  return isValidSheetName(cleaned) ? cleaned : "Sheet1";
};

/**
 * Parses RFC-4180 UTF-8 CSV text (stripping optional UTF-8 BOM, supporting
 * CRLF/LF/CR, quoted fields with embedded commas/newlines, escaped `""`, and
 * ragged rows) under strict Studio grid bounds.
 */
export const parseCsvText = (text: string, options?: ParseCsvOptions): ParsedCsvResult => {
  const maxRows = Math.max(1, Math.min(studioMaxSheetRows, options?.maxRows ?? studioMaxSheetRows));
  const maxCols = Math.max(1, Math.min(studioMaxSheetCols, options?.maxCols ?? studioMaxSheetCols));
  const maxCells = Math.max(
    1,
    Math.min(studioMaxSheetCells, options?.maxCells ?? studioMaxSheetCells),
  );
  const maxCellLength = Math.max(
    1,
    Math.min(studioMaxSheetFormulaLength, options?.maxCellLength ?? studioMaxSheetFormulaLength),
  );

  const delimiter = options?.delimiter ?? ",";
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (source.length === 0) {
    return { ok: true, rows: [], rowCount: 0, colCount: 0, cellCount: 0 };
  }

  const rows: Array<Array<string>> = [];
  let currentRow: Array<string> = [];
  let field = "";
  let inQuotes = false;
  let fieldStarted = false;
  let maxColObserved = 0;
  let nonEmptyCells = 0;

  const pushField = ():
    { readonly ok: true } | { readonly ok: false; readonly message: string } => {
    if (field.length > maxCellLength) {
      return {
        ok: false,
        message: `CSV cell exceeds maximum length of ${maxCellLength} characters.`,
      };
    }
    if (currentRow.length + 1 > maxCols) {
      return {
        ok: false,
        message: `CSV exceeds maximum of ${maxCols} columns.`,
      };
    }
    if (field.length > 0) {
      nonEmptyCells += 1;
      if (nonEmptyCells > maxCells) {
        return {
          ok: false,
          message: `CSV exceeds maximum of ${maxCells.toLocaleString()} populated cells.`,
        };
      }
    }
    currentRow.push(field);
    if (currentRow.length > maxColObserved) {
      maxColObserved = currentRow.length;
    }
    field = "";
    fieldStarted = false;
    return { ok: true };
  };

  const pushRow = (): { readonly ok: true } | { readonly ok: false; readonly message: string } => {
    const pushed = pushField();
    if (!pushed.ok) {
      return pushed;
    }
    if (rows.length + 1 > maxRows) {
      return {
        ok: false,
        message: `CSV exceeds maximum of ${maxRows.toLocaleString()} rows.`,
      };
    }
    rows.push(currentRow);
    currentRow = [];
    return { ok: true };
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          if (field.length >= maxCellLength) {
            return {
              ok: false,
              code: "limit_exceeded",
              message: `CSV cell exceeds maximum length of ${maxCellLength} characters.`,
            };
          }
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (field.length >= maxCellLength) {
          return {
            ok: false,
            code: "limit_exceeded",
            message: `CSV cell exceeds maximum length of ${maxCellLength} characters.`,
          };
        }
        field += ch;
      }
      continue;
    }

    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
    } else if (ch === delimiter) {
      const res = pushField();
      if (!res.ok) {
        return { ok: false, code: "limit_exceeded", message: res.message };
      }
    } else if (ch === "\r") {
      if (source[i + 1] === "\n") {
        i += 1;
      }
      const res = pushRow();
      if (!res.ok) {
        return { ok: false, code: "limit_exceeded", message: res.message };
      }
    } else if (ch === "\n") {
      const res = pushRow();
      if (!res.ok) {
        return { ok: false, code: "limit_exceeded", message: res.message };
      }
    } else {
      fieldStarted = true;
      if (field.length >= maxCellLength) {
        return {
          ok: false,
          code: "limit_exceeded",
          message: `CSV cell exceeds maximum length of ${maxCellLength} characters.`,
        };
      }
      field += ch;
    }
  }

  if (inQuotes) {
    return {
      ok: false,
      code: "invalid_payload",
      message: "CSV contains an unclosed quoted field.",
    };
  }

  // Emit trailing row if there was content after the last newline (or a trailing comma).
  if (currentRow.length > 0 || fieldStarted) {
    const res = pushRow();
    if (!res.ok) {
      return { ok: false, code: "limit_exceeded", message: res.message };
    }
  }

  return {
    ok: true,
    rows,
    rowCount: rows.length,
    colCount: maxColObserved,
    cellCount: nonEmptyCells,
  };
};

/**
 * Converts RFC-4180 CSV text into an editable single-sheet `StudioSheetsWorkbook`
 * ready for IronCalc evaluation, neutralizing formula-like strings (`=...`) as
 * literal text and returning explicit fidelity disclosures.
 */
export const csvToStudioSheetsWorkbook = (
  csvText: string,
  options?: {
    readonly sheetName?: string;
    readonly parseOptions?: ParseCsvOptions;
    /** A cell's input for its text and column (from 0), by a caller who knows more of the file; `null` for the usual one. */
    readonly inputOf?: (text: string, column: number) => CsvCellInput | null;
  },
): CsvImportResult => {
  const parsed = parseCsvText(csvText, options?.parseOptions);
  if (!parsed.ok) {
    return parsed;
  }

  const cells: Record<string, StudioSheetCell> = {};
  const escapedFormulaSamples: Array<string> = [];
  let escapedFormulaCount = 0;
  let strippedControlCount = 0;

  for (let r = 0; r < parsed.rows.length; r += 1) {
    const row = parsed.rows[r]!;
    for (let c = 0; c < row.length; c += 1) {
      const raw = row[c] ?? "";
      if (raw.length === 0) {
        continue;
      }
      const sanitized = stripDisallowedControlChars(raw);
      if (sanitized.stripped) {
        strippedControlCount += 1;
      }
      const valueText = sanitized.text;
      if (valueText.length === 0) {
        continue;
      }

      const ref = formatA1Ref(r + 1, c + 1);
      let input = valueText;
      const trimmed = valueText.trim();
      const known = options?.inputOf?.(valueText, c) ?? null;
      const numberFormat = typeof known === "string" ? undefined : known?.numberFormat;
      if (known !== null) {
        input = typeof known === "string" ? known : known.input;
      } else if (isFormulaLikeCsvText(valueText)) {
        // Prefix with a leading apostrophe so IronCalc stores and renders the
        // exact literal text without executing untrusted CSV formula expressions
        // (including `=`, `+`, `-`, and `@` formula prefixes).
        input = `'${valueText}`;
        escapedFormulaCount += 1;
        if (escapedFormulaSamples.length < 5) {
          escapedFormulaSamples.push(ref);
        }
      } else if (valueText.startsWith("'")) {
        // Double-prefix literal leading apostrophe so IronCalc preserves it verbatim.
        input = `'${valueText}`;
      } else if (leadingZeroDigitsPattern.test(trimmed)) {
        input = `'${valueText}`;
      }

      if (input.length > studioMaxSheetFormulaLength) {
        return {
          ok: false,
          code: "limit_exceeded",
          message: `CSV cell ${ref} exceeds maximum length of ${studioMaxSheetFormulaLength} characters.`,
        };
      }

      cells[ref] = { input, ...(numberFormat === undefined ? {} : { numberFormat }) };
    }
  }

  const warnings: Array<string> = [
    "CSV imports data values into a single worksheet without formulas, number formats, or styles. The original .csv file is preserved untouched.",
  ];
  if (escapedFormulaCount > 0) {
    const sampleText =
      escapedFormulaSamples.length > 0 ? ` (${escapedFormulaSamples.join(", ")})` : "";
    warnings.push(
      `Imported ${escapedFormulaCount} ${escapedFormulaCount === 1 ? "cell" : "cells"} with a formula prefix as literal text to prevent unintended formula execution${sampleText}.`,
    );
  }
  if (strippedControlCount > 0) {
    warnings.push(
      `Removed unsupported control characters from ${strippedControlCount} ${strippedControlCount === 1 ? "cell" : "cells"} during CSV import.`,
    );
  }

  const sheetName = sanitizeCsvSheetName(options?.sheetName);
  return {
    ok: true,
    workbook: {
      schemaVersion: studioSheetsSchemaVersion,
      sheets: [
        {
          sheetId: "sheet-1",
          name: sheetName,
          index: 0,
          cells,
        },
      ],
      charts: [],
    },
    warnings,
  };
};

const escapeCsvField = (value: string): string => {
  if (value.includes(",") || value.includes('"') || value.includes("\r") || value.includes("\n")) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
};

const formatCellForCsv = (
  cell: StudioSheetCell | undefined,
): { readonly text: string; readonly neutralized: boolean } => {
  if (cell === undefined) {
    return { text: "", neutralized: false };
  }
  let rawText: string;
  let isNumericValue = false;
  if (typeof cell.error === "string" && cell.error.length > 0) {
    rawText = cell.error;
  } else if (cell.formatted !== undefined) {
    rawText = cell.formatted;
    isNumericValue = typeof cell.value === "number";
  } else if (cell.value !== undefined && cell.value !== null) {
    if (typeof cell.value === "boolean") {
      rawText = cell.value ? "TRUE" : "FALSE";
    } else {
      rawText = String(cell.value);
      isNumericValue = typeof cell.value === "number";
    }
  } else {
    rawText = cell.input.startsWith("'") ? cell.input.slice(1) : cell.input;
  }

  if (isCsvExportFormulaRisk(rawText, isNumericValue)) {
    return { text: `'${rawText}`, neutralized: true };
  }
  return { text: rawText, neutralized: false };
};

const utf8Encoder = new TextEncoder();

/**
 * Serializes a single worksheet of a `StudioSheetsWorkbook` to RFC-4180 UTF-8
 * CSV (CRLF line endings) using evaluated cell values, and returns explicit
 * disclosures covering single-sheet scope and unpreserved spreadsheet features.
 */
export const serializeStudioSheetToCsv = (
  workbook: StudioSheetsWorkbook,
  options?: {
    readonly sheetId?: string;
    readonly extraChartCount?: number;
    readonly maxBytes?: number;
  },
): CsvExportResult => {
  if (workbook.sheets.length === 0) {
    return {
      ok: false,
      code: "invalid_payload",
      message: "Workbook contains no worksheets to export as CSV.",
    };
  }

  const sheet =
    options?.sheetId !== undefined
      ? workbook.sheets.find((s) => s.sheetId === options.sheetId)
      : workbook.sheets[0];
  if (sheet === undefined) {
    return {
      ok: false,
      code: "not_found",
      message: `Worksheet "${options?.sheetId}" was not found in workbook.`,
    };
  }

  const maxBytes = Math.max(1_024, options?.maxBytes ?? studioMaxCsvExportBytes);
  let maxRow = 0;
  let maxCol = 0;
  let formulaCellCount = 0;
  const rowsByNumber = new Map<number, Map<number, StudioSheetCell>>();

  for (const [addr, cell] of Object.entries(sheet.cells)) {
    const parsed = parseA1Ref(addr);
    if (parsed === null) {
      continue;
    }
    if (cell.input.startsWith("=")) {
      formulaCellCount += 1;
    }
    let rowMap = rowsByNumber.get(parsed.row);
    if (rowMap === undefined) {
      rowMap = new Map<number, StudioSheetCell>();
      rowsByNumber.set(parsed.row, rowMap);
    }
    rowMap.set(parsed.col, cell);
    if (parsed.row > maxRow) {
      maxRow = parsed.row;
    }
    if (parsed.col > maxCol) {
      maxCol = parsed.col;
    }
  }

  // Fast-fail sparse sheets whose empty separator grid alone exceeds the CSV byte cap.
  const emptyRowLength = maxCol > 1 ? maxCol - 1 : 0;
  const minGridBytes = maxRow > 0 ? maxRow * emptyRowLength + (maxRow - 1) * 2 : 0;
  if (minGridBytes > maxBytes) {
    return {
      ok: false,
      code: "limit_exceeded",
      message: `CSV export exceeds maximum size of ${Math.floor(maxBytes / (1024 * 1024))} MiB due to sparse grid span (${maxRow.toLocaleString()} rows × ${maxCol} columns).`,
    };
  }

  const emptyRow = emptyRowLength > 0 ? ",".repeat(emptyRowLength) : "";
  const lines: Array<string> = [];
  let totalBytes = 0;
  let neutralizedExportCount = 0;

  for (let r = 1; r <= maxRow; r += 1) {
    const rowMap = rowsByNumber.get(r);
    let line: string;
    if (rowMap === undefined) {
      line = emptyRow;
    } else {
      const cols: Array<string> = Array.from<string>({ length: maxCol });
      for (let c = 1; c <= maxCol; c += 1) {
        const cell = rowMap.get(c);
        if (cell === undefined) {
          cols[c - 1] = "";
        } else {
          const formatted = formatCellForCsv(cell);
          if (formatted.neutralized) {
            neutralizedExportCount += 1;
          }
          cols[c - 1] = escapeCsvField(formatted.text);
        }
      }
      line = cols.join(",");
    }
    const lineBytes = rowMap === undefined ? emptyRowLength : utf8Encoder.encode(line).byteLength;
    totalBytes += lineBytes + (r > 1 ? 2 : 0);
    if (totalBytes > maxBytes) {
      return {
        ok: false,
        code: "limit_exceeded",
        message: `CSV export exceeds maximum size of ${Math.floor(maxBytes / (1024 * 1024))} MiB.`,
      };
    }
    lines.push(line);
  }
  const csv = lines.join("\r\n");

  const warnings: Array<string> = [];
  if (workbook.sheets.length > 1) {
    const omitted = workbook.sheets.length - 1;
    warnings.push(
      `CSV supports only a single worksheet. Exported "${sheet.name}" only; ${omitted} other ${omitted === 1 ? "sheet was" : "sheets were"} not included.`,
    );
  } else {
    warnings.push(`Exported single worksheet "${sheet.name}" as UTF-8 CSV.`);
  }

  const unpreserved: Array<string> = [];
  if (formulaCellCount > 0) {
    unpreserved.push(
      `${formulaCellCount} ${formulaCellCount === 1 ? "formula" : "formulas"} (exported as evaluated values)`,
    );
  }
  const namedRangeCount = workbook.namedRanges?.length ?? 0;
  if (namedRangeCount > 0) {
    unpreserved.push(`${namedRangeCount} named ${namedRangeCount === 1 ? "range" : "ranges"}`);
  }
  const chartCount = Math.max(workbook.charts.length, options?.extraChartCount ?? 0);
  if (chartCount > 0) {
    unpreserved.push(`${chartCount} ${chartCount === 1 ? "chart" : "charts"}`);
  }
  if (unpreserved.length > 0) {
    warnings.push(
      `CSV exports evaluated values only and does not preserve formatting, frozen panes, or ${unpreserved.join(", ")}.`,
    );
  } else {
    warnings.push(
      "CSV exports evaluated values only; formulas, formatting, frozen panes, named ranges, and charts are not preserved in CSV.",
    );
  }
  if (neutralizedExportCount > 0) {
    warnings.push(
      `Prefixed ${neutralizedExportCount} text ${neutralizedExportCount === 1 ? "cell" : "cells"} with a leading apostrophe to prevent formula execution in external spreadsheet apps.`,
    );
  }

  return { ok: true, sheet, csv, warnings };
};
