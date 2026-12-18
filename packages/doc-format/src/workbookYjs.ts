import {
  applyStudioSheetPatchOps,
  formatA1Ref,
  hasControlChars,
  isPlainSheetRecord,
  isSafeSheetId,
  isValidNamedRangeName,
  isValidSheetName,
  normalizeColumnWidthKey,
  parseA1Ref,
  type StudioSheetCell,
  type StudioSheetCellStyle,
  type StudioSheetChartBinding,
  type StudioSheetDefinition,
  type StudioSheetNamedRange,
  type StudioSheetPatchApplyResult,
  type StudioSheetPatchOp,
  studioMaxSheetCells,
  studioMaxSheetCharts,
  studioMaxSheetColumnWidth,
  studioMaxSheetFormulaLength,
  studioMaxSheetFrozenCols,
  studioMaxSheetFrozenRows,
  studioMaxSheetNamedRanges,
  studioMaxSheetRowHeight,
  studioMaxSheetRows,
  studioMaxSheets,
  studioMinSheetColumnWidth,
  studioMinSheetRowHeight,
  studioSheetsSchemaVersion,
  type StudioSheetsWorkbook,
  validateChartBinding,
  validateSheetCell,
} from "@zeke/shared/studioSheets";
import { isFormulaInput } from "@zeke/shared/studioSheetsPatch";
import * as Y from "yjs";
import {
  idRefsToSheetNames,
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
 *   `width.<column number>` and `height.<row number>`. A deleted sheet's
 *   map holds only `deleted: true`, so a reorder sent at the same time,
 *   which lists the sheet again, cannot bring it back.
 * - `cells:<id>` (Y.Map): one entry per cell property, keyed
 *   `<address>.<property>` (`B3.input`, `B3.bold`), so two people editing
 *   different properties of one cell both keep theirs. A cell nobody typed
 *   in or formatted has no entries; there are no null placeholders. An
 *   entry of a property this code does not know is kept as it is.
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

/** The sheet map entry that marks a deleted sheet. */
export const workbookSheetDeletedKey = "deleted";

/** The cells map key of one property of the cell at `address` (canonical A1). */
export const workbookCellKey = (address: string, property: string): string =>
  `${address}.${property}`;

const widthPrefix = "width.";
const heightPrefix = "height.";

/** A cell's properties as read from its entries, before they are checked. */
interface RawCell {
  input?: unknown;
  numberFormat?: unknown;
  style?: Record<string, unknown>;
}

interface CellProperty {
  readonly name: string;
  /** The property's value in `cell`; `input` still names sheets by name. */
  readonly of: (cell: StudioSheetCell) => string | boolean | undefined;
  readonly place: (raw: RawCell, value: unknown) => void;
}

const styleProperty = (name: keyof StudioSheetCellStyle): CellProperty => ({
  name,
  of: (cell) => cell.style?.[name],
  place: (raw, value) => {
    raw.style = { ...raw.style, [name]: value };
  },
});

/** Every cell property the layout stores, each as its own entry. */
const cellProperties: ReadonlyArray<CellProperty> = [
  {
    name: "input",
    of: (cell) => (cell.input.length > 0 ? cell.input : undefined),
    place: (raw, value) => {
      raw.input = value;
    },
  },
  {
    name: "numberFormat",
    of: (cell) => cell.numberFormat,
    place: (raw, value) => {
      raw.numberFormat = value;
    },
  },
  styleProperty("bold"),
  styleProperty("italic"),
  styleProperty("align"),
  styleProperty("bgColor"),
  styleProperty("textColor"),
];

const cellPropertyByName: ReadonlyMap<string, CellProperty> = new Map(
  cellProperties.map((property) => [property.name, property]),
);

type EntryValue = string | number | boolean | object;

/** Structural equality of stored values, regardless of key order. */
const sameValue = (a: unknown, b: unknown): boolean => {
  if (a === b) {
    return true;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((value, index) => sameValue(value, b[index]))
    );
  }
  if (!isPlainSheetRecord(a) || !isPlainSheetRecord(b)) {
    return false;
  }
  const keys = Object.keys(a).filter((key) => a[key] !== undefined);
  return (
    keys.length === Object.keys(b).filter((key) => b[key] !== undefined).length &&
    keys.every((key) => Object.hasOwn(b, key) && sameValue(a[key], b[key]))
  );
};

/** Sets `key` to `value`, or deletes it when `value` is undefined, only when that changes it. */
const setEntry = (map: Y.Map<unknown>, key: string, value: EntryValue | undefined) => {
  if (value === undefined) {
    if (map.has(key)) {
      map.delete(key);
    }
  } else if (!sameValue(map.get(key), value)) {
    map.set(key, value);
  }
};

const clearMap = (map: Y.Map<unknown>) => {
  // Deleting inside a transaction keeps the entry Yjs iterates over.
  for (const key of map.keys()) {
    map.delete(key);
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

const chartWithoutSpec = (chart: StudioSheetChartBinding): StudioSheetChartBinding => {
  const { spec: _calculated, ...binding } = chart;
  return binding;
};

const namedRangeKey = (range: StudioSheetNamedRange): string =>
  `${range.scopeSheetId ?? "*"}:${range.name.toLowerCase()}`;

const sheetNamesOf = (workbook: StudioSheetsWorkbook): Array<WorkbookSheetName> =>
  workbook.sheets.map(({ sheetId, name }) => ({ sheetId, name }));

/** Writes the entries of the cell at `address` that differ between `before` and `after`. */
const writeCellChange = (
  cells: Y.Map<unknown>,
  address: string,
  before: StudioSheetCell | undefined,
  after: StudioSheetCell | undefined,
  names: ReadonlyArray<WorkbookSheetName>,
) => {
  for (const property of cellProperties) {
    const next = after === undefined ? undefined : property.of(after);
    // A cleared cell loses every entry it has, even one this reader skipped.
    if (after !== undefined && before !== undefined && property.of(before) === next) {
      continue;
    }
    setEntry(
      cells,
      workbookCellKey(address, property.name),
      property.name === "input" && typeof next === "string" && isFormulaInput(next)
        ? sheetNamesToIdRefs(next, names)
        : next,
    );
  }
};

/** Writes the `<prefix><key>` entries of a sheet's sizes that differ between `before` and `after`. */
const writeSizesChange = (
  props: Y.Map<unknown>,
  prefix: string,
  before: Readonly<Record<string, number>> | undefined,
  after: Readonly<Record<string, number>> | undefined,
) => {
  for (const key of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
    if (before?.[key] !== after?.[key]) {
      setEntry(props, `${prefix}${key}`, after?.[key]);
    }
  }
};

/** Writes what differs in one sheet's own entries (not its cells) between `before` and `after`. */
const writeSheetPropsChange = (
  props: Y.Map<unknown>,
  before: StudioSheetDefinition,
  after: StudioSheetDefinition,
) => {
  // A name the reader made up for a missing or taken one is never written back unless changed.
  if (before.name !== after.name) setEntry(props, "name", after.name);
  if (before.frozenRows !== after.frozenRows) setEntry(props, "frozenRows", after.frozenRows);
  if (before.frozenCols !== after.frozenCols) setEntry(props, "frozenCols", after.frozenCols);
  writeSizesChange(props, widthPrefix, before.columnWidths, after.columnWidths);
  writeSizesChange(props, heightPrefix, before.rowHeights, after.rowHeights);
};

const emptySheet = (sheet: StudioSheetDefinition): StudioSheetDefinition => ({
  sheetId: sheet.sheetId,
  name: "",
  index: sheet.index,
  cells: {},
});

/**
 * Writes to `ydoc`, in one transaction, only what differs between
 * `before` (what `ydoc` reads as) and `after`. When `touchedCells` is
 * given, only those cells (by sheet id) and the charts can differ, and
 * nothing else is compared.
 */
const writeWorkbookChange = (
  ydoc: Y.Doc,
  before: StudioSheetsWorkbook,
  after: StudioSheetsWorkbook,
  touchedCells?: ReadonlyMap<string, ReadonlySet<string>>,
) => {
  const names = sheetNamesOf(after);
  const beforeById = new Map(before.sheets.map((sheet) => [sheet.sheetId, sheet]));
  ydoc.transact(() => {
    if (touchedCells !== undefined) {
      for (const sheet of after.sheets) {
        const addresses = touchedCells.get(sheet.sheetId);
        const previous = beforeById.get(sheet.sheetId);
        if (addresses === undefined || previous === undefined) continue;
        const cells = ydoc.getMap<unknown>(workbookCellsMapName(sheet.sheetId));
        for (const address of addresses) {
          writeCellChange(cells, address, previous.cells[address], sheet.cells[address], names);
        }
      }
    } else {
      writeSheetsChange(ydoc, before, after, names);
      writeNamedRangesChange(ydoc, before, after, names);
    }
    writeChartsChange(ydoc, before, after);
  });
};

const writeSheetsChange = (
  ydoc: Y.Doc,
  before: StudioSheetsWorkbook,
  after: StudioSheetsWorkbook,
  names: ReadonlyArray<WorkbookSheetName>,
) => {
  const beforeById = new Map(before.sheets.map((sheet) => [sheet.sheetId, sheet]));
  const afterIds = new Set(after.sheets.map((sheet) => sheet.sheetId));
  for (const gone of before.sheets) {
    if (!afterIds.has(gone.sheetId)) {
      const props = ydoc.getMap<unknown>(workbookSheetMapName(gone.sheetId));
      clearMap(props);
      clearMap(ydoc.getMap<unknown>(workbookCellsMapName(gone.sheetId)));
      props.set(workbookSheetDeletedKey, true);
    }
  }
  const beforeOrder = before.sheets.map((sheet) => sheet.sheetId);
  const afterOrder = after.sheets.map((sheet) => sheet.sheetId);
  if (!sameValue(beforeOrder, afterOrder)) {
    writeOrder(ydoc.getArray(workbookRootNames.sheetOrder), afterOrder);
  }
  for (const sheet of after.sheets) {
    const props = ydoc.getMap<unknown>(workbookSheetMapName(sheet.sheetId));
    const cells = ydoc.getMap<unknown>(workbookCellsMapName(sheet.sheetId));
    let previous = beforeById.get(sheet.sheetId);
    if (previous === undefined) {
      // A new sheet starts from empty maps, without a tombstone of an old one.
      clearMap(props);
      clearMap(cells);
      previous = emptySheet(sheet);
    }
    writeSheetPropsChange(props, previous, sheet);
    for (const address of new Set([...Object.keys(previous.cells), ...Object.keys(sheet.cells)])) {
      writeCellChange(cells, address, previous.cells[address], sheet.cells[address], names);
    }
  }
};

const writeNamedRangesChange = (
  ydoc: Y.Doc,
  before: StudioSheetsWorkbook,
  after: StudioSheetsWorkbook,
  names: ReadonlyArray<WorkbookSheetName>,
) => {
  const map = ydoc.getMap<unknown>(workbookRootNames.namedRanges);
  const beforeByKey = new Map(
    (before.namedRanges ?? []).map((range) => [namedRangeKey(range), range]),
  );
  const afterByKey = new Map(
    (after.namedRanges ?? []).map((range) => [namedRangeKey(range), range]),
  );
  for (const key of beforeByKey.keys()) {
    if (!afterByKey.has(key)) map.delete(key);
  }
  for (const [key, range] of afterByKey) {
    if (!sameValue(beforeByKey.get(key), range)) {
      setEntry(map, key, { ...range, formula: sheetNamesToIdRefs(range.formula, names) });
    }
  }
};

const writeChartsChange = (
  ydoc: Y.Doc,
  before: StudioSheetsWorkbook,
  after: StudioSheetsWorkbook,
) => {
  const map = ydoc.getMap<unknown>(workbookRootNames.charts);
  const beforeById = new Map(before.charts.map((chart) => [chart.id, chart]));
  const afterIds = new Set(after.charts.map((chart) => chart.id));
  for (const chart of before.charts) {
    if (!afterIds.has(chart.id)) map.delete(chart.id);
  }
  for (const chart of after.charts) {
    const binding = chartWithoutSpec(chart);
    if (!sameValue(beforeById.get(chart.id), binding)) setEntry(map, chart.id, binding);
  }
  const afterOrder = after.charts.map((chart) => chart.id);
  if (
    !sameValue(
      before.charts.map((chart) => chart.id),
      afterOrder,
    )
  ) {
    writeOrder(ydoc.getArray(workbookRootNames.chartOrder), afterOrder);
  }
};

/**
 * Makes `ydoc` read as `workbook`, in one transaction, writing only the
 * entries that differ from what it reads as now: a cell, a property, a
 * name. Use it to write a whole workbook, such as a new document's first
 * state; edits go through {@link applyWorkbookPatchOpsToYDoc}. `workbook`
 * should be valid (`validateStudioSheetsWorkbook`).
 */
export const writeWorkbookToYDoc = (ydoc: Y.Doc, workbook: StudioSheetsWorkbook): void => {
  writeWorkbookChange(ydoc, readWorkbookFromYDoc(ydoc), workbook);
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

/** Rounded as Studio Sheets rounds a width or height. */
const roundSize = (value: number): number => Math.round(value * 100) / 100;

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

const isDeletedSheet = (ydoc: Y.Doc, sheetId: string): boolean => {
  const name = workbookSheetMapName(sheetId);
  // `share.has` first, so an id nobody wrote a map for creates no type.
  return ydoc.share.has(name) && ydoc.getMap<unknown>(name).get(workbookSheetDeletedKey) === true;
};

/** The live sheet ids `ydoc` lists, each once, in order, at most `studioMaxSheets`. */
const readSheetIds = (ydoc: Y.Doc): ReadonlyArray<string> =>
  readOrderedIds(
    ydoc.getArray<unknown>(workbookRootNames.sheetOrder).toArray(),
    (id) => isSafeSheetId(id) && !isDeletedSheet(ydoc, id),
    studioMaxSheets,
  );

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

/** What is left to read over the whole workbook, as Studio Sheets bounds it. */
interface ReadBudget {
  cells: number;
  rowHeights: number;
}

const ignoreIssue = () => {};

/** The cell `raw` describes, checked as Studio Sheets checks one; `null` when it holds nothing. */
const readCell = (
  raw: RawCell,
  names: ReadonlyArray<WorkbookSheetName>,
): StudioSheetCell | null => {
  const input = typeof raw.input === "string" ? idRefsToSheetNames(raw.input, names).formula : "";
  // A cell whose text does not read keeps its formats.
  const cell =
    validateSheetCell({ ...raw, input }, "", ignoreIssue) ??
    validateSheetCell({ ...raw, input: "" }, "", ignoreIssue);
  if (
    cell === null ||
    (cell.input.length === 0 && cell.numberFormat === undefined && cell.style === undefined)
  ) {
    return null;
  }
  return cell;
};

const readCells = (
  map: Y.Map<unknown>,
  names: ReadonlyArray<WorkbookSheetName>,
  budget: ReadBudget,
): Record<string, StudioSheetCell> => {
  const byAddress = new Map<string, RawCell>();
  for (const [key, value] of map.entries()) {
    const dot = key.lastIndexOf(".");
    const property = dot < 0 ? undefined : cellPropertyByName.get(key.slice(dot + 1));
    const address = key.slice(0, dot);
    if (property === undefined || parseA1Ref(address)?.canonical !== address) {
      continue;
    }
    const raw = byAddress.get(address) ?? {};
    property.place(raw, value);
    byAddress.set(address, raw);
  }
  const cells: Record<string, StudioSheetCell> = {};
  for (const [address, raw] of byAddress) {
    if (budget.cells <= 0) break;
    const cell = readCell(raw, names);
    if (cell !== null) {
      cells[address] = cell;
      budget.cells -= 1;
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
  const frozenRows = props.get("frozenRows");
  const frozenCols = props.get("frozenCols");
  const columnWidths: Record<string, number> = {};
  const rowHeights: Record<string, number> = {};
  for (const [key, value] of props.entries()) {
    if (key.startsWith(widthPrefix)) {
      const column = key.slice(widthPrefix.length);
      if (
        normalizeColumnWidthKey(column) === column &&
        isNumberIn(value, studioMinSheetColumnWidth, studioMaxSheetColumnWidth)
      ) {
        columnWidths[column] = roundSize(value);
      }
    } else if (key.startsWith(heightPrefix)) {
      const row = key.slice(heightPrefix.length);
      if (
        budget.rowHeights > 0 &&
        /^[1-9][0-9]{0,5}$/.test(row) &&
        isIntegerIn(Number(row), 1, studioMaxSheetRows) &&
        isNumberIn(value, studioMinSheetRowHeight, studioMaxSheetRowHeight)
      ) {
        rowHeights[row] = roundSize(value);
        budget.rowHeights -= 1;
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
    cells: readCells(ydoc.getMap(workbookCellsMapName(sheet.sheetId)), names, budget),
  };
};

/** The charts in `chartOrder`'s order, then the unlisted ones by id, at most `studioMaxSheetCharts`. */
const readCharts = (ydoc: Y.Doc, sheetIds: ReadonlySet<string>): Array<StudioSheetChartBinding> => {
  const map = ydoc.getMap<unknown>(workbookRootNames.charts);
  const listed = readOrderedIds(
    ydoc.getArray<unknown>(workbookRootNames.chartOrder).toArray(),
    (id) => map.has(id),
    map.size,
  );
  const listedIds = new Set(listed);
  const unlisted = [...map.keys()].filter((id) => !listedIds.has(id)).toSorted();
  const charts: Array<StudioSheetChartBinding> = [];
  for (const id of [...listed, ...unlisted]) {
    if (charts.length >= studioMaxSheetCharts) break;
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
): Array<StudioSheetNamedRange> => {
  const sheetIds = new Set(names.map((sheet) => sheet.sheetId));
  const ranges: Array<StudioSheetNamedRange> = [];
  const map = ydoc.getMap<unknown>(workbookRootNames.namedRanges);
  for (const key of [...map.keys()].toSorted()) {
    if (ranges.length >= studioMaxSheetNamedRanges) break;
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
 * that are not of the layout are skipped, and what is past Studio Sheets'
 * limits (sheets, cells, row heights, charts, named ranges) is not read,
 * so the result is always a valid workbook. A document nobody has written
 * yet holds no sheets.
 */
export const readWorkbookFromYDoc = (ydoc: Y.Doc): StudioSheetsWorkbook => {
  const names = readSheetNames(ydoc, readSheetIds(ydoc));
  const namedRanges = readNamedRanges(ydoc, names);
  const budget: ReadBudget = { cells: studioMaxSheetCells, rowHeights: studioMaxSheetCells };
  return {
    schemaVersion: studioSheetsSchemaVersion,
    sheets: names.map((sheet, index) => readSheet(ydoc, sheet, index, names, budget)),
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
 * `ops` with a random id on each new sheet that has none: Studio's own
 * `sheet-<n>` is the same for two people who add a sheet at once.
 */
const withRandomSheetIds = (ops: unknown): unknown =>
  Array.isArray(ops)
    ? ops.map((op: unknown) =>
        isPlainSheetRecord(op) && op.op === "add_sheet" && op.sheetId === undefined
          ? { ...op, sheetId: crypto.randomUUID() }
          : op,
      )
    : ops;

/** The cells each sheet's deltas name, by sheet id. */
const touchedCellsOf = (
  workbook: StudioSheetsWorkbook,
  deltas: Extract<StudioSheetPatchApplyResult, { ok: true }>["cellDeltas"],
): Map<string, Set<string>> => {
  const touched = new Map<string, Set<string>>();
  for (const delta of deltas) {
    const sheet = workbook.sheets[delta.sheetIndex];
    if (sheet === undefined) continue;
    const addresses = touched.get(sheet.sheetId) ?? new Set<string>();
    addresses.add(formatA1Ref(delta.row, delta.col));
    touched.set(sheet.sheetId, addresses);
  }
  return touched;
};

/**
 * Applies Studio Sheets patch ops that are not known to be well formed (a
 * message, a model's output) to the workbook `ydoc` holds, and writes only
 * what they changed; on a refused op `ydoc` is unchanged. An edit of cells
 * alone writes only those cells' changed entries; any other edit compares
 * the workbook before and after and writes what differs. Ops are Studio's:
 * none moves rows or columns. A new sheet without a `sheetId` gets a
 * random one.
 */
export const applyUntrustedWorkbookPatchOpsToYDoc = (
  ydoc: Y.Doc,
  ops: unknown,
): StudioSheetPatchApplyResult => {
  const before = readWorkbookFromYDoc(ydoc);
  const result = applyStudioSheetPatchOps(before, withRandomSheetIds(ops));
  if (result.ok) {
    writeWorkbookChange(
      ydoc,
      before,
      result.workbook,
      result.structuralChange ? undefined : touchedCellsOf(result.workbook, result.cellDeltas),
    );
  }
  return result;
};

/** {@link applyUntrustedWorkbookPatchOpsToYDoc} for ops this code built. */
export const applyWorkbookPatchOpsToYDoc = (
  ydoc: Y.Doc,
  ops: ReadonlyArray<StudioSheetPatchOp>,
): StudioSheetPatchApplyResult => applyUntrustedWorkbookPatchOpsToYDoc(ydoc, ops);
