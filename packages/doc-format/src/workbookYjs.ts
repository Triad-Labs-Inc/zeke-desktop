import { isValidStudioChartHexColor } from "@zeke/shared/studioCharts";
import {
  applyStudioSheetPatchOps,
  isPlainSheetRecord,
  type StudioSheetPatchApplyResult,
  validateChartBinding,
} from "@zeke/shared/studioSheets";
import {
  hasControlChars,
  isSafeSheetId,
  isValidNamedRangeName,
  isValidSheetName,
  parseA1Ref,
  studioMaxSheetCols,
  studioMaxSheetColumnWidth,
  studioMaxSheetFormulaLength,
  studioMaxSheetFrozenCols,
  studioMaxSheetFrozenRows,
  studioMaxSheetNumberFormatLength,
  studioMaxSheetRowHeight,
  studioMaxSheetRows,
  studioMinSheetColumnWidth,
  studioMinSheetRowHeight,
  type StudioSheetCell,
  type StudioSheetCellAlign,
  studioSheetCellAligns,
  type StudioSheetCellStyle,
  type StudioSheetChartBinding,
  type StudioSheetDefinition,
  type StudioSheetNamedRange,
  studioSheetsSchemaVersion,
  type StudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";
import * as Y from "yjs";
import {
  idRefsToSheetNames,
  isWorkbookFormulaInput,
  sheetNamesToIdRefs,
  type WorkbookSheetName,
} from "./workbookFormulas.ts";

/**
 * How a Space workbook is kept in a Yjs document, and the pure conversion
 * both ways between it and the Studio Sheets workbook JSON.
 *
 * Root types (root types never conflict, so two people who touch the same
 * sheet for the first time at once both keep their edits):
 *
 * - `sheetOrder` (Y.Array): sheet ids in tab order. Duplicates from
 *   concurrent reorders are read once, at their first place.
 * - `sheet:<id>` (Y.Map): `name`, `frozenRows`, `frozenCols`,
 *   `width.<column number>` and `height.<row number>`.
 * - `cells:<id>` (Y.Map): one entry per cell property, keyed
 *   `<address>.<property>` (`B3.input`, `B3.bold`), so two people editing
 *   different properties of one cell both keep theirs. A cell nobody typed
 *   in or formatted has no entries; there are no null placeholders.
 * - `charts` (Y.Map): chart id to its binding, one value each, and
 *   `chartOrder` (Y.Array) for their order.
 * - `namedRanges` (Y.Map): `<scope sheet id or *>:<lowercase name>` to the
 *   named range.
 * - `workbook` (Y.Map): `formatVersion`, written only by a format newer
 *   than the first ({@link inspectWorkbookUpdateFormat}).
 *
 * Only what people type and format is shared: values, formatted text,
 * errors, chart specs, the IronCalc snapshot and the evaluation summary are
 * worked out on each client and never stored. Formulas name sheets by id
 * (`workbookFormulas.ts`). Every cell is keyed by its address and nothing
 * moves cells, so inserting or deleting rows and columns cannot be
 * expressed.
 */

export const workbookRootNames = {
  meta: "workbook",
  sheetOrder: "sheetOrder",
  charts: "charts",
  chartOrder: "chartOrder",
  namedRanges: "namedRanges",
} as const;

/** The meta entry a newer format sets to its version. */
export const workbookFormatVersionKey = "formatVersion";

export const workbookSheetMapName = (sheetId: string): string => `sheet:${sheetId}`;
export const workbookCellsMapName = (sheetId: string): string => `cells:${sheetId}`;

export const workbookCellProperties = [
  "input",
  "numberFormat",
  "bold",
  "italic",
  "align",
  "bgColor",
  "textColor",
] as const;

export type WorkbookCellProperty = (typeof workbookCellProperties)[number];

/** The cells map key of one property of the cell at `address` (canonical A1). */
export const workbookCellKey = (address: string, property: WorkbookCellProperty): string =>
  `${address}.${property}`;

const widthPrefix = "width.";
const heightPrefix = "height.";

type EntryValue = string | number | boolean | object;

const sameValue = (a: unknown, b: unknown): boolean =>
  a === b ||
  (typeof a === "object" &&
    a !== null &&
    typeof b === "object" &&
    b !== null &&
    JSON.stringify(a) === JSON.stringify(b));

/** Makes `map` hold exactly `target`, touching only the entries that differ. */
const writeEntries = (map: Y.Map<unknown>, target: ReadonlyMap<string, EntryValue>) => {
  // Deleting inside a transaction keeps the entry Yjs iterates over.
  for (const key of map.keys()) {
    if (!target.has(key)) {
      map.delete(key);
    }
  }
  for (const [key, value] of target) {
    if (!sameValue(map.get(key), value)) {
      map.set(key, value);
    }
  }
};

/**
 * Makes `array` hold exactly `target`. Removals and appends are written as
 * such, so two people adding a sheet at once both keep theirs; any other
 * change rewrites the array.
 */
const writeOrder = (array: Y.Array<unknown>, target: ReadonlyArray<string>) => {
  const current = array.toArray();
  const targetIds = new Set(target);
  const kept = current.filter(
    (value): value is string => typeof value === "string" && targetIds.has(value),
  );
  const keptIsPrefix =
    new Set(kept).size === kept.length && kept.every((id, index) => target[index] === id);
  if (!keptIsPrefix) {
    array.delete(0, current.length);
    array.insert(0, [...target]);
    return;
  }
  for (let index = current.length - 1; index >= 0; index -= 1) {
    const value = current[index];
    if (typeof value !== "string" || !targetIds.has(value)) {
      array.delete(index, 1);
    }
  }
  if (kept.length < target.length) {
    array.push(target.slice(kept.length));
  }
};

const sheetEntries = (sheet: StudioSheetDefinition): Map<string, EntryValue> => {
  const entries = new Map<string, EntryValue>([["name", sheet.name]]);
  if (sheet.frozenRows !== undefined) {
    entries.set("frozenRows", sheet.frozenRows);
  }
  if (sheet.frozenCols !== undefined) {
    entries.set("frozenCols", sheet.frozenCols);
  }
  for (const [column, width] of Object.entries(sheet.columnWidths ?? {})) {
    entries.set(`${widthPrefix}${column}`, width);
  }
  for (const [row, height] of Object.entries(sheet.rowHeights ?? {})) {
    entries.set(`${heightPrefix}${row}`, height);
  }
  return entries;
};

const cellEntries = (
  sheet: StudioSheetDefinition,
  names: ReadonlyArray<WorkbookSheetName>,
): Map<string, EntryValue> => {
  const entries = new Map<string, EntryValue>();
  for (const [address, cell] of Object.entries(sheet.cells)) {
    if (cell.input.length > 0) {
      const input = isWorkbookFormulaInput(cell.input)
        ? sheetNamesToIdRefs(cell.input, names)
        : cell.input;
      entries.set(workbookCellKey(address, "input"), input);
    }
    if (cell.numberFormat !== undefined) {
      entries.set(workbookCellKey(address, "numberFormat"), cell.numberFormat);
    }
    const style = cell.style ?? {};
    for (const property of ["bold", "italic", "align", "bgColor", "textColor"] as const) {
      const value = style[property];
      if (value !== undefined) {
        entries.set(workbookCellKey(address, property), value);
      }
    }
  }
  return entries;
};

const chartWithoutSpec = (chart: StudioSheetChartBinding): StudioSheetChartBinding => {
  const { spec: _calculated, ...binding } = chart;
  return binding;
};

const namedRangeKey = (range: StudioSheetNamedRange): string =>
  `${range.scopeSheetId ?? "*"}:${range.name.toLowerCase()}`;

/** The sheet ids `ydoc` lists, each once, in order. */
const readSheetIds = (ydoc: Y.Doc): ReadonlyArray<string> => {
  const ids: Array<string> = [];
  for (const value of ydoc.getArray<unknown>(workbookRootNames.sheetOrder).toArray()) {
    if (isSafeSheetId(value) && !ids.includes(value)) {
      ids.push(value);
    }
  }
  return ids;
};

/**
 * Makes `ydoc` hold `workbook`, in one transaction, writing only the
 * entries that differ from what it holds: a cell, a property, a name.
 * `workbook` should be valid (`validateStudioSheetsWorkbook`).
 */
export const writeWorkbookToYDoc = (ydoc: Y.Doc, workbook: StudioSheetsWorkbook): void => {
  const names = workbook.sheets.map(({ sheetId, name }) => ({ sheetId, name }));
  const targetIds = new Set(names.map((sheet) => sheet.sheetId));
  ydoc.transact(() => {
    for (const gone of readSheetIds(ydoc)) {
      if (!targetIds.has(gone)) {
        writeEntries(ydoc.getMap(workbookSheetMapName(gone)), new Map());
        writeEntries(ydoc.getMap(workbookCellsMapName(gone)), new Map());
      }
    }
    writeOrder(
      ydoc.getArray(workbookRootNames.sheetOrder),
      names.map((sheet) => sheet.sheetId),
    );
    for (const sheet of workbook.sheets) {
      writeEntries(ydoc.getMap(workbookSheetMapName(sheet.sheetId)), sheetEntries(sheet));
      writeEntries(ydoc.getMap(workbookCellsMapName(sheet.sheetId)), cellEntries(sheet, names));
    }
    writeEntries(
      ydoc.getMap(workbookRootNames.charts),
      new Map(workbook.charts.map((chart) => [chart.id, chartWithoutSpec(chart)])),
    );
    writeOrder(
      ydoc.getArray(workbookRootNames.chartOrder),
      workbook.charts.map((chart) => chart.id),
    );
    writeEntries(
      ydoc.getMap(workbookRootNames.namedRanges),
      new Map(
        (workbook.namedRanges ?? []).map((range) => [
          namedRangeKey(range),
          { ...range, formula: sheetNamesToIdRefs(range.formula, names) },
        ]),
      ),
    );
  });
};

const isIntegerIn = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

const isNumberIn = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;

const isCleanString = (value: unknown, maxLength: number): value is string =>
  typeof value === "string" &&
  value.length <= maxLength &&
  value.isWellFormed() &&
  !hasControlChars(value);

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

interface CellParts {
  input?: string;
  numberFormat?: string;
  bold?: boolean;
  italic?: boolean;
  align?: StudioSheetCellAlign;
  bgColor?: string;
  textColor?: string;
}

/** Sets `property` on `parts` when `value` is a valid value for it. */
const readCellProperty = (parts: CellParts, property: string, value: unknown) => {
  switch (property) {
    case "input":
      // Checked for control characters once its id refs are names again.
      if (typeof value === "string") parts.input = value;
      return;
    case "numberFormat":
      if (isCleanString(value, studioMaxSheetNumberFormatLength) && value.length > 0) {
        parts.numberFormat = value;
      }
      return;
    case "bold":
    case "italic":
      if (typeof value === "boolean") parts[property] = value;
      return;
    case "align": {
      const align = studioSheetCellAligns.find((known) => known === value);
      if (align !== undefined) parts.align = align;
      return;
    }
    case "bgColor":
    case "textColor":
      if (isValidStudioChartHexColor(value)) parts[property] = value;
      return;
  }
};

const readCells = (
  map: Y.Map<unknown>,
  names: ReadonlyArray<WorkbookSheetName>,
): Record<string, StudioSheetCell> => {
  const byAddress = new Map<string, CellParts>();
  for (const [key, value] of map.entries()) {
    const dot = key.lastIndexOf(".");
    const address = key.slice(0, dot);
    if (dot < 0 || parseA1Ref(address)?.canonical !== address) {
      continue;
    }
    const parts = byAddress.get(address) ?? {};
    readCellProperty(parts, key.slice(dot + 1), value);
    byAddress.set(address, parts);
  }
  const cells: Record<string, StudioSheetCell> = {};
  for (const [address, parts] of byAddress) {
    const read = parts.input === undefined ? "" : idRefsToSheetNames(parts.input, names).formula;
    const input = isCleanString(read, studioMaxSheetFormulaLength) ? read : "";
    const style: StudioSheetCellStyle = {
      ...(parts.bold !== undefined ? { bold: parts.bold } : {}),
      ...(parts.italic !== undefined ? { italic: parts.italic } : {}),
      ...(parts.align !== undefined ? { align: parts.align } : {}),
      ...(parts.bgColor !== undefined ? { bgColor: parts.bgColor } : {}),
      ...(parts.textColor !== undefined ? { textColor: parts.textColor } : {}),
    };
    const hasStyle = Object.keys(style).length > 0;
    if (input.length === 0 && parts.numberFormat === undefined && !hasStyle) {
      continue;
    }
    cells[address] = {
      input,
      ...(parts.numberFormat !== undefined ? { numberFormat: parts.numberFormat } : {}),
      ...(hasStyle ? { style } : {}),
    };
  }
  return cells;
};

const readSheet = (
  ydoc: Y.Doc,
  sheet: WorkbookSheetName,
  index: number,
  names: ReadonlyArray<WorkbookSheetName>,
): StudioSheetDefinition => {
  const props = ydoc.getMap<unknown>(workbookSheetMapName(sheet.sheetId));
  const frozenRows = props.get("frozenRows");
  const frozenCols = props.get("frozenCols");
  const columnWidths: Record<string, number> = {};
  const rowHeights: Record<string, number> = {};
  for (const [key, value] of props.entries()) {
    if (key.startsWith(widthPrefix)) {
      const column = key.slice(widthPrefix.length);
      if (
        /^[1-9][0-9]{0,3}$/.test(column) &&
        isIntegerIn(Number(column), 1, studioMaxSheetCols) &&
        isNumberIn(value, studioMinSheetColumnWidth, studioMaxSheetColumnWidth)
      ) {
        columnWidths[column] = value;
      }
    } else if (key.startsWith(heightPrefix)) {
      const row = key.slice(heightPrefix.length);
      if (
        /^[1-9][0-9]{0,5}$/.test(row) &&
        isIntegerIn(Number(row), 1, studioMaxSheetRows) &&
        isNumberIn(value, studioMinSheetRowHeight, studioMaxSheetRowHeight)
      ) {
        rowHeights[row] = value;
      }
    }
  }
  return {
    sheetId: sheet.sheetId,
    name: sheet.name,
    index,
    ...(isIntegerIn(frozenRows, 0, studioMaxSheetFrozenRows) ? { frozenRows } : {}),
    ...(isIntegerIn(frozenCols, 0, studioMaxSheetFrozenCols) ? { frozenCols } : {}),
    ...(Object.keys(columnWidths).length > 0 ? { columnWidths } : {}),
    ...(Object.keys(rowHeights).length > 0 ? { rowHeights } : {}),
    cells: readCells(ydoc.getMap(workbookCellsMapName(sheet.sheetId)), names),
  };
};

/** Ids in `order` that `present` holds, each once, then the rest of `present` sorted. */
const orderedIds = (order: ReadonlyArray<unknown>, present: ReadonlySet<string>) => {
  const ids: Array<string> = [];
  for (const value of order) {
    if (typeof value === "string" && present.has(value) && !ids.includes(value)) {
      ids.push(value);
    }
  }
  return [...ids, ...[...present].filter((id) => !ids.includes(id)).toSorted()];
};

const readCharts = (ydoc: Y.Doc, sheetIds: ReadonlySet<string>): Array<StudioSheetChartBinding> => {
  const map = ydoc.getMap<unknown>(workbookRootNames.charts);
  const order = ydoc.getArray<unknown>(workbookRootNames.chartOrder).toArray();
  const charts: Array<StudioSheetChartBinding> = [];
  for (const id of orderedIds(order, new Set(map.keys()))) {
    const binding = validateChartBinding(map.get(id), "charts", sheetIds, () => {});
    if (binding !== null && binding.id === id) {
      charts.push(chartWithoutSpec(binding));
    }
  }
  return charts;
};

const readNamedRanges = (
  ydoc: Y.Doc,
  names: ReadonlyArray<WorkbookSheetName>,
): Array<StudioSheetNamedRange> => {
  const sheetIds = new Set(names.map((sheet) => sheet.sheetId));
  const ranges: Array<StudioSheetNamedRange> = [];
  const map = ydoc.getMap<unknown>(workbookRootNames.namedRanges);
  for (const key of [...map.keys()].toSorted()) {
    const raw = map.get(key);
    if (!isPlainSheetRecord(raw)) {
      continue;
    }
    const { name, formula, scopeSheetId } = raw;
    if (
      !isValidNamedRangeName(name) ||
      typeof formula !== "string" ||
      (scopeSheetId !== undefined &&
        (typeof scopeSheetId !== "string" || !sheetIds.has(scopeSheetId)))
    ) {
      continue;
    }
    const range: StudioSheetNamedRange = {
      name,
      formula,
      ...(scopeSheetId !== undefined ? { scopeSheetId } : {}),
    };
    const read = idRefsToSheetNames(formula, names);
    // A named range over a deleted sheet is dropped, as Studio Sheets does.
    if (
      key === namedRangeKey(range) &&
      !read.refersToGoneSheet &&
      isCleanString(read.formula, studioMaxSheetFormulaLength) &&
      read.formula.trim().length > 0
    ) {
      ranges.push({ ...range, formula: read.formula });
    }
  }
  return ranges;
};

/**
 * The workbook `ydoc` holds, without writing to it. Never throws: entries
 * that are not of the layout are skipped. A document nobody has written yet
 * holds no sheets.
 */
export const readWorkbookFromYDoc = (ydoc: Y.Doc): StudioSheetsWorkbook => {
  const names = readSheetNames(ydoc, readSheetIds(ydoc));
  const namedRanges = readNamedRanges(ydoc, names);
  return {
    schemaVersion: studioSheetsSchemaVersion,
    sheets: names.map((sheet, index) => readSheet(ydoc, sheet, index, names)),
    ...(namedRanges.length > 0 ? { namedRanges } : {}),
    charts: readCharts(ydoc, new Set(names.map((sheet) => sheet.sheetId))),
  };
};

/** The whole Yjs state of a new document holding `workbook`. */
export const workbookToYjsUpdate = (workbook: StudioSheetsWorkbook): Uint8Array => {
  const ydoc = new Y.Doc();
  try {
    writeWorkbookToYDoc(ydoc, workbook);
    return Y.encodeStateAsUpdate(ydoc);
  } finally {
    ydoc.destroy();
  }
};

/** The workbook a whole Yjs state holds. Throws on bytes Yjs cannot apply. */
export const workbookFromYjsUpdate = (update: Uint8Array): StudioSheetsWorkbook => {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, update);
    return readWorkbookFromYDoc(ydoc);
  } finally {
    ydoc.destroy();
  }
};

/**
 * Applies Studio Sheets patch ops to the workbook `ydoc` holds and writes
 * only what changed back to `ydoc`; on a refused op `ydoc` is unchanged.
 * Ops are Studio's: none moves rows or columns. A new sheet should carry a
 * random `sheetId`, since Studio's own `sheet-<n>` is the same for two
 * people who add a sheet at once.
 */
export const applyWorkbookPatchOpsToYDoc = (
  ydoc: Y.Doc,
  ops: unknown,
): StudioSheetPatchApplyResult => {
  const result = applyStudioSheetPatchOps(readWorkbookFromYDoc(ydoc), ops);
  if (result.ok) {
    writeWorkbookToYDoc(ydoc, result.workbook);
  }
  return result;
};
