import { docKindFormatVersions } from "@zeke/shared/docRules";
import { parseA1Ref, type StudioSheetsWorkbook } from "@zeke/shared/studioSheets";
import { isFormulaInput } from "@zeke/shared/studioSheetsPatch";
import type { ExtractedDocBlock } from "./docReading.ts";
import { inspectFormatMarkedYjsUpdate, type YjsUpdateFormat } from "./yjsUpdateFormat.ts";
import { workbookRootNames } from "./workbookYjsLayout.ts";

/**
 * The most characters of a workbook's readable copy kept for search, over
 * all its sheets together, names included: a workbook can hold far more
 * text than anyone searches for, and every character is a `doc_blocks`
 * row to rewrite.
 */
export const workbookSearchTextMaxLength = 100_000;

const rowAndColumnOf = (address: string) => {
  const parsed = parseA1Ref(address);
  return parsed === null ? { row: 0, col: 0 } : parsed;
};

/** A sheet's typed text, one line per row with its cells separated by tabs, formulas left out. */
const sheetText = (cells: StudioSheetsWorkbook["sheets"][number]["cells"]): string => {
  const rows = new Map<number, Array<{ col: number; text: string }>>();
  for (const [address, cell] of Object.entries(cells)) {
    const text = cell.input.trim();
    if (text.length === 0 || isFormulaInput(text)) {
      continue;
    }
    const { row, col } = rowAndColumnOf(address);
    const line = rows.get(row) ?? [];
    line.push({ col, text });
    rows.set(row, line);
  }
  return [...rows.entries()]
    .toSorted(([a], [b]) => a - b)
    .map(([, line]) =>
      line
        .toSorted((a, b) => a.col - b.col)
        .map((cell) => cell.text)
        .join("\t"),
    )
    .join("\n");
};

/** `text` cut to at most `length` code units, never between the two halves of a surrogate pair. */
const cutAt = (text: string, length: number): string => {
  if (text.length <= length) {
    return text;
  }
  const code = text.charCodeAt(length - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? length - 1 : length);
};

/**
 * The readable copy of `workbook` for search: one `table` block per sheet,
 * keyed by its sheet id, holding the sheet's name and then its typed text
 * row by row. Formulas are left out: their text is not what anyone
 * searches for, and their results are never stored. Text past
 * {@link workbookSearchTextMaxLength} characters is cut, so a sheet that
 * starts past it has an empty block.
 */
export const extractWorkbookBlocks = (
  workbook: StudioSheetsWorkbook,
): ReadonlyArray<ExtractedDocBlock> => {
  let budget = workbookSearchTextMaxLength;
  return workbook.sheets.map((sheet, position) => {
    let text = "";
    if (budget > 0) {
      const body = sheetText(sheet.cells);
      text = cutAt(body.length > 0 ? `${sheet.name}\n${body}` : sheet.name, budget);
      budget -= text.length;
    }
    return { blockId: sheet.sheetId, kind: "table", position, text };
  });
};

/**
 * Inspects a raw Yjs update of a workbook ({@link inspectFormatMarkedYjsUpdate}):
 * a workbook format newer than the first sets the `workbook` map's
 * `formatVersion.<n>` (`workbookFormatVersionKey`).
 */
export const inspectWorkbookUpdateFormat = (update: Uint8Array): YjsUpdateFormat | null =>
  inspectFormatMarkedYjsUpdate(update, workbookRootNames.meta, docKindFormatVersions.sheets);
