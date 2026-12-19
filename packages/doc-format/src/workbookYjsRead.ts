import {
  hasControlChars,
  isPlainSheetRecord,
  isSafeSheetId,
  isValidSheetName,
  parseA1Ref,
  type StudioSheetCell,
  type StudioSheetChartBinding,
  type StudioSheetDefinition,
  type StudioSheetNamedRange,
  type StudioSheetsFormulaPlace,
  studioMaxSheetCells,
  studioMaxSheetCharts,
  studioMaxSheetNamedRanges,
  studioMaxSheets,
  studioSheetsSchemaVersion,
  type StudioSheetsWorkbook,
  validateChartBinding,
  validateColumnWidthEntry,
  validateFrozen,
  validateNamedRange,
  validateRowHeightEntry,
  validateSheetCell,
} from "@zeke/shared/studioSheets";
import type * as Y from "yjs";
import {
  idRefsToSheetNames,
  storedFormulaFits,
  type WorkbookSheetName,
} from "./workbookFormulas.ts";
import {
  cellPropertyByName,
  chartWithoutSpec,
  heightPrefix,
  isDeletedSheet,
  namedRangeKey,
  type RawCell,
  widthPrefix,
  workbookCellsMapName,
  workbookRootNames,
  workbookSheetMapName,
} from "./workbookYjsLayout.ts";
import { isWellFormedText } from "@zeke/shared/wellFormedText";

/** Reading a Space workbook from its Yjs layout (`workbookYjsLayout.ts`). */

/**
 * The strings in `order` that `accept` takes, each once at its first
 * place, at most `max` of them.
 */
const readOrderedIds = (
  order: ReadonlyArray<unknown>,
  accept: (id: string) => boolean,
  max: number,
): Array<string> => {
  const ids: Array<string> = [];
  const seen = new Set<string>();
  for (const value of order) {
    if (ids.length >= max) break;
    if (typeof value !== "string" || seen.has(value)) continue;
    seen.add(value);
    if (accept(value)) ids.push(value);
  }
  return ids;
};

/** The live sheet ids `ydoc` lists, each once, in order, at most `max`. */
const readSheetIds = (ydoc: Y.Doc, max: number): ReadonlyArray<string> =>
  readOrderedIds(
    ydoc.getArray<unknown>(workbookRootNames.sheetOrder).toArray(),
    (id) => isSafeSheetId(id) && !isDeletedSheet(ydoc, id),
    max,
  );

/**
 * The sheets a reader of `ydoc` shows, by id, in order: what
 * {@link readWorkbookFromYDoc} reads. Reads `ydoc`, never writes it.
 */
export const readLiveSheetIds = (ydoc: Y.Doc): ReadonlyArray<string> =>
  ydoc.share.has(workbookRootNames.sheetOrder) ? readSheetIds(ydoc, studioMaxSheets) : [];

/**
 * Each sheet's name: its own when valid and not taken earlier (names
 * compare without case), else the first free `Sheet<n>`. Two people can
 * rename two sheets to one name at once; both stay readable.
 */
const readSheetNames = (ydoc: Y.Doc, ids: ReadonlyArray<string>): Array<WorkbookSheetName> => {
  const taken = new Set<string>();
  const own = ids.map((sheetId) => {
    const name = ydoc.getMap<unknown>(workbookSheetMapName(sheetId)).get("name");
    if (isValidSheetName(name) && !taken.has(name.toLowerCase())) {
      taken.add(name.toLowerCase());
      return name;
    }
    return null;
  });
  let next = 1;
  return ids.map((sheetId, index) => {
    let name = own[index] ?? null;
    while (name === null) {
      const candidate = `Sheet${next}`;
      next += 1;
      if (!taken.has(candidate.toLowerCase())) {
        taken.add(candidate.toLowerCase());
        name = candidate;
      }
    }
    return { sheetId, name };
  });
};

/** How much of a document is read, at most, over the whole workbook. */
export interface WorkbookReadLimits {
  readonly sheets: number;
  readonly cells: number;
  readonly rowHeights: number;
  readonly charts: number;
  readonly namedRanges: number;
}

/** Studio Sheets' own limits, which {@link readWorkbookFromYDoc} reads within. */
export const workbookReadLimits: WorkbookReadLimits = {
  sheets: studioMaxSheets,
  cells: studioMaxSheetCells,
  rowHeights: studioMaxSheetCells,
  charts: studioMaxSheetCharts,
  namedRanges: studioMaxSheetNamedRanges,
};

/** What is left to read over the whole workbook. */
interface ReadBudget {
  cells: number;
  rowHeights: number;
}

const ignoreIssue = () => {};

/**
 * A stored formula or text with sheets by their current names, or `null`
 * when it is not text a person could have typed. Its length is checked
 * before sheets are named ({@link storedFormulaFits}): a sheet renamed to
 * a longer name, or deleted, while someone typed a formula near Studio's
 * limit over it makes the formula read longer than the limit, and it
 * still reads.
 */
const readFormulaText = (
  stored: unknown,
  names: ReadonlyArray<WorkbookSheetName>,
  place: StudioSheetsFormulaPlace,
): ReturnType<typeof idRefsToSheetNames> | null => {
  if (
    typeof stored !== "string" ||
    !isWellFormedText(stored) ||
    !storedFormulaFits(stored, place)
  ) {
    return null;
  }
  const read = idRefsToSheetNames(stored, names);
  return hasControlChars(read.formula) ? null : read;
};

/** The cell `raw` describes, checked as Studio Sheets checks one; `null` when it holds nothing. */
const readCell = (
  raw: RawCell,
  names: ReadonlyArray<WorkbookSheetName>,
): StudioSheetCell | null => {
  const input = readFormulaText(raw.input, names, "cellInput")?.formula ?? "";
  // Most cells hold text alone.
  if (raw.numberFormat === undefined && raw.style === undefined) {
    return input.length > 0 ? { input } : null;
  }
  // The text is checked on its own, so a cell whose text does not read keeps its formats.
  const formats = validateSheetCell({ ...raw, input: "" }, "", ignoreIssue);
  if (formats === null) return null;
  if (input.length === 0 && formats.numberFormat === undefined && formats.style === undefined) {
    return null;
  }
  return { ...formats, input };
};

/** Column numbers stay below this, so `row * columnSpan + column` orders cells row by row. */
const columnSpan = 1 << 15;

const readCells = (
  map: Y.Map<unknown>,
  names: ReadonlyArray<WorkbookSheetName>,
  budget: ReadBudget,
): Record<string, StudioSheetCell> => {
  const byAddress = new Map<string, { address: string; raw: RawCell; order: number }>();
  for (const [key, value] of map.entries()) {
    const dot = key.lastIndexOf(".");
    const property = dot < 0 ? undefined : cellPropertyByName.get(key.slice(dot + 1));
    if (property === undefined) continue;
    const address = key.slice(0, dot);
    let found = byAddress.get(address);
    if (found === undefined) {
      // Each address is parsed once, for its first property.
      const at = parseA1Ref(address);
      if (at === null || at.canonical !== address) continue;
      found = { address, raw: {}, order: at.row * columnSpan + at.col };
      byAddress.set(address, found);
    }
    property.place(found.raw, value);
  }
  const cells: Record<string, StudioSheetCell> = {};
  if (budget.cells <= 0) return cells;
  // Row by row, so every client past the limit reads the same cells.
  const ordered = [...byAddress.values()].sort((a, b) => a.order - b.order);
  for (const { address, raw } of ordered) {
    const cell = readCell(raw, names);
    if (cell !== null) {
      cells[address] = cell;
      budget.cells -= 1;
      if (budget.cells <= 0) break;
    }
  }
  return cells;
};

const readSheet = (
  ydoc: Y.Doc,
  sheet: WorkbookSheetName,
  index: number,
  names: ReadonlyArray<WorkbookSheetName>,
  budget: ReadBudget,
): StudioSheetDefinition => {
  const props = ydoc.getMap<unknown>(workbookSheetMapName(sheet.sheetId));
  const rawFrozenRows = props.get("frozenRows");
  const rawFrozenCols = props.get("frozenCols");
  const columnWidths: Record<string, number> = {};
  const heights: Array<{ readonly row: string; readonly height: number; readonly at: number }> = [];
  for (const [key, value] of props.entries()) {
    if (key.startsWith(widthPrefix)) {
      const column = key.slice(widthPrefix.length);
      const entry = validateColumnWidthEntry(column, value, "", ignoreIssue);
      // `A` and `1` name one column; only the stored form `1` is read.
      if (entry !== null && entry.column === column) {
        columnWidths[column] = entry.width;
      }
    } else if (key.startsWith(heightPrefix)) {
      const entry = validateRowHeightEntry(key.slice(heightPrefix.length), value, "", ignoreIssue);
      if (entry !== null) heights.push({ ...entry, at: Number(entry.row) });
    }
  }
  const rowHeights: Record<string, number> = {};
  // Top to bottom, so every client past the limit reads the same heights.
  if (budget.rowHeights > 0) {
    for (const { row, height } of [...heights].sort((a, b) => a.at - b.at)) {
      rowHeights[row] = height;
      budget.rowHeights -= 1;
      if (budget.rowHeights <= 0) break;
    }
  }
  const frozenRows =
    rawFrozenRows === undefined
      ? null
      : validateFrozen(rawFrozenRows, "frozenRows", "", ignoreIssue);
  const frozenCols =
    rawFrozenCols === undefined
      ? null
      : validateFrozen(rawFrozenCols, "frozenCols", "", ignoreIssue);
  return {
    sheetId: sheet.sheetId,
    name: sheet.name,
    index,
    ...(frozenRows !== null ? { frozenRows } : {}),
    ...(frozenCols !== null ? { frozenCols } : {}),
    ...(Object.keys(columnWidths).length > 0 ? { columnWidths } : {}),
    ...(Object.keys(rowHeights).length > 0 ? { rowHeights } : {}),
    cells: readCells(ydoc.getMap(workbookCellsMapName(sheet.sheetId)), names, budget),
  };
};

/** The charts in `chartOrder`'s order, then the unlisted ones by id, at most `max`. */
const readCharts = (
  ydoc: Y.Doc,
  sheetIds: ReadonlySet<string>,
  max: number,
): Array<StudioSheetChartBinding> => {
  const map = ydoc.getMap<unknown>(workbookRootNames.charts);
  const listed = readOrderedIds(
    ydoc.getArray<unknown>(workbookRootNames.chartOrder).toArray(),
    (id) => map.has(id),
    map.size,
  );
  const listedIds = new Set(listed);
  const unlisted = [...map.keys()].filter((id) => !listedIds.has(id)).sort();
  const charts: Array<StudioSheetChartBinding> = [];
  for (const id of [...listed, ...unlisted]) {
    if (charts.length >= max) break;
    const binding = validateChartBinding(map.get(id), "charts", sheetIds, ignoreIssue);
    if (binding !== null && binding.id === id) {
      charts.push(chartWithoutSpec(binding));
    }
  }
  return charts;
};

const readNamedRanges = (
  ydoc: Y.Doc,
  names: ReadonlyArray<WorkbookSheetName>,
  max: number,
): Array<StudioSheetNamedRange> => {
  const sheetIds = new Set(names.map((sheet) => sheet.sheetId));
  const ranges: Array<StudioSheetNamedRange> = [];
  const map = ydoc.getMap<unknown>(workbookRootNames.namedRanges);
  for (const key of [...map.keys()].sort()) {
    if (ranges.length >= max) break;
    const raw = map.get(key);
    if (!isPlainSheetRecord(raw)) continue;
    const read = readFormulaText(raw.formula, names, "namedRange");
    // A named range over a deleted sheet is dropped, as Studio Sheets does.
    if (read === null || read.refersToGoneSheet) continue;
    // Only the known fields.
    const range = validateNamedRange(
      {
        name: raw.name,
        formula: read.formula,
        ...(raw.scopeSheetId !== undefined ? { scopeSheetId: raw.scopeSheetId } : {}),
      },
      "",
      sheetIds,
      ignoreIssue,
      // Already checked by storedFormulaFits (in readFormulaText), allowing a rename's growth.
      () => true,
    );
    if (range !== null && key === namedRangeKey(range)) {
      ranges.push(range);
    }
  }
  return ranges;
};

/**
 * The workbook `ydoc` holds, without writing to it. Never throws: entries
 * that are not of the layout are skipped, and what is past Studio Sheets'
 * limits (sheets, cells, row heights, charts, named ranges) is not read,
 * the same part on every client. A document nobody has written yet holds
 * no sheets, and so can one whose last sheets two people deleted at once:
 * `sheets` can be empty, which `validateStudioSheetsWorkbook` refuses,
 * and a formula or named range can read longer than Studio's formula
 * limit when a sheet it names was renamed to a longer name while it was
 * typed ({@link readFormulaText}). Otherwise the result is a valid
 * workbook.
 */
export const readWorkbookFromYDoc = (ydoc: Y.Doc): StudioSheetsWorkbook =>
  readWorkbookFromYDocWithin(ydoc, workbookReadLimits);

/** {@link readWorkbookFromYDoc} within `limits`; tests use small ones. */
export const readWorkbookFromYDocWithin = (
  ydoc: Y.Doc,
  limits: WorkbookReadLimits,
): StudioSheetsWorkbook => {
  const names = readSheetNames(ydoc, readSheetIds(ydoc, limits.sheets));
  const namedRanges = readNamedRanges(ydoc, names, limits.namedRanges);
  const budget: ReadBudget = { cells: limits.cells, rowHeights: limits.rowHeights };
  return {
    schemaVersion: studioSheetsSchemaVersion,
    sheets: names.map((sheet, index) => readSheet(ydoc, sheet, index, names, budget)),
    ...(namedRanges.length > 0 ? { namedRanges } : {}),
    charts: readCharts(ydoc, new Set(names.map((sheet) => sheet.sheetId)), limits.charts),
  };
};
