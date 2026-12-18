import {
  applyStudioSheetPatchOps,
  isPlainSheetRecord,
  isSafeSheetId,
  isValidSheetName,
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
 *   entry of a property this code does not know is kept through edits of
 *   the cell, and removed with the rest when the cell is cleared.
 * - `charts` (Y.Map): chart id to its binding, one value each, and
 *   `chartOrder` (Y.Array) for their order.
 * - `namedRanges` (Y.Map): `<scope sheet id or *>:<lowercase name>` to the
 *   named range.
 * - `workbook` (Y.Map): `formatVersion.<n>: true`, written only by a
 *   format `<n>` newer than the first ({@link workbookFormatVersionKey}).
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

/**
 * The meta entry a format `version` newer than the first sets to `true`.
 * Each version has its own key and none is ever overwritten: a raw update
 * that overwrites an entry does not name the entry's key
 * (`inspectWorkbookUpdateFormat` reads updates raw).
 */
export const workbookFormatVersionKey = (version: number): string => `formatVersion.${version}`;

export const workbookSheetMapName = (sheetId: string): string => `sheet:${sheetId}`;
export const workbookCellsMapName = (sheetId: string): string => `cells:${sheetId}`;

/** The sheet map entry that marks a deleted sheet. */
const sheetDeletedKey = "deleted";

/** The cells map key of one property of the cell at `address` (canonical A1). */
const cellKey = (address: string, property: string): string => `${address}.${property}`;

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

/**
 * Writes the entries of the cells at `addresses` that differ between
 * `before` and `after`. A cell that `after` lacks was cleared: every entry
 * of it goes, even one of a property this code does not know. An edited
 * cell keeps those.
 */
const writeCellsChange = (
  cells: Y.Map<unknown>,
  addresses: Iterable<string>,
  before: Readonly<Record<string, StudioSheetCell>>,
  after: Readonly<Record<string, StudioSheetCell>>,
  names: ReadonlyArray<WorkbookSheetName>,
) => {
  const cleared = new Set<string>();
  for (const address of addresses) {
    const next = after[address];
    if (next === undefined) {
      cleared.add(address);
      continue;
    }
    const previous = before[address];
    for (const property of cellProperties) {
      const value = property.of(next);
      if (previous !== undefined && property.of(previous) === value) {
        continue;
      }
      setEntry(
        cells,
        cellKey(address, property.name),
        property.name === "input" && typeof value === "string" && isFormulaInput(value)
          ? sheetNamesToIdRefs(value, names)
          : value,
      );
    }
  }
  if (cleared.size > 0) {
    // Addresses hold no dot, so a key's address ends at its first one.
    for (const key of cells.keys()) {
      const dot = key.indexOf(".");
      if (dot > 0 && cleared.has(key.slice(0, dot))) cells.delete(key);
    }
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
 * Writes what differs in the sheets themselves: deleted sheets become
 * tombstones, the order, new sheets whole (cells included), and each kept
 * sheet's own entries. Kept sheets' cells are left alone: deleting a sheet
 * makes Studio rewrite every reference to it as `#REF!`, which the shared
 * id ref already reads as, and writing it would undo a formula someone
 * else typed in that cell at the same time.
 */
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
      props.set(sheetDeletedKey, true);
    }
  }
  const beforeOrder = before.sheets.map((sheet) => sheet.sheetId);
  const afterOrder = after.sheets.map((sheet) => sheet.sheetId);
  if (!sameValue(beforeOrder, afterOrder)) {
    writeOrder(ydoc.getArray(workbookRootNames.sheetOrder), afterOrder);
  }
  for (const sheet of after.sheets) {
    const props = ydoc.getMap<unknown>(workbookSheetMapName(sheet.sheetId));
    const previous = beforeById.get(sheet.sheetId);
    if (previous !== undefined) {
      writeSheetPropsChange(props, previous, sheet);
      continue;
    }
    // A new sheet starts from empty maps, without a tombstone of an old one.
    const cells = ydoc.getMap<unknown>(workbookCellsMapName(sheet.sheetId));
    clearMap(props);
    clearMap(cells);
    writeSheetPropsChange(props, emptySheet(sheet), sheet);
    writeCellsChange(cells, Object.keys(sheet.cells), {}, sheet.cells, names);
  }
};

/** Writes the cells of kept sheets that `cellsOf` names for each sheet id. */
const writeKeptCellsChange = (
  ydoc: Y.Doc,
  before: StudioSheetsWorkbook,
  after: StudioSheetsWorkbook,
  names: ReadonlyArray<WorkbookSheetName>,
  cellsOf: (previous: StudioSheetDefinition, sheet: StudioSheetDefinition) => Iterable<string>,
) => {
  const beforeById = new Map(before.sheets.map((sheet) => [sheet.sheetId, sheet]));
  for (const sheet of after.sheets) {
    const previous = beforeById.get(sheet.sheetId);
    if (previous === undefined) continue;
    const addresses = cellsOf(previous, sheet);
    writeCellsChange(
      ydoc.getMap<unknown>(workbookCellsMapName(sheet.sheetId)),
      addresses,
      previous.cells,
      sheet.cells,
      names,
    );
  }
};

/**
 * Removes the named ranges `after` lacks, and writes those of `keys` that
 * differ. A range Studio rewrote only because a sheet it names was deleted
 * is left alone: the reader drops it the same way.
 */
const writeNamedRangesChange = (
  ydoc: Y.Doc,
  before: StudioSheetsWorkbook,
  after: StudioSheetsWorkbook,
  names: ReadonlyArray<WorkbookSheetName>,
  keys: Iterable<string>,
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
  for (const key of keys) {
    const range = afterByKey.get(key);
    if (range !== undefined && !sameValue(beforeByKey.get(key), range)) {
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
  const before = readWorkbookFromYDoc(ydoc);
  const names = sheetNamesOf(workbook);
  ydoc.transact(() => {
    writeSheetsChange(ydoc, before, workbook, names);
    writeKeptCellsChange(ydoc, before, workbook, names, (previous, sheet) => [
      ...new Set([...Object.keys(previous.cells), ...Object.keys(sheet.cells)]),
    ]);
    writeNamedRangesChange(
      ydoc,
      before,
      workbook,
      names,
      (workbook.namedRanges ?? []).map(namedRangeKey),
    );
    writeChartsChange(ydoc, before, workbook);
  });
};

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
  return ydoc.share.has(name) && ydoc.getMap<unknown>(name).get(sheetDeletedKey) === true;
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
  const byAddress = new Map<string, { raw: RawCell; row: number; col: number }>();
  for (const [key, value] of map.entries()) {
    const dot = key.lastIndexOf(".");
    const property = dot < 0 ? undefined : cellPropertyByName.get(key.slice(dot + 1));
    const address = key.slice(0, dot);
    const at = property === undefined ? null : parseA1Ref(address);
    if (property === undefined || at === null || at.canonical !== address) {
      continue;
    }
    const found = byAddress.get(address) ?? { raw: {}, row: at.row, col: at.col };
    property.place(found.raw, value);
    byAddress.set(address, found);
  }
  const cells: Record<string, StudioSheetCell> = {};
  // Row by row, so every client past the limit reads the same cells.
  const ordered = [...byAddress].toSorted(([, a], [, b]) => a.row - b.row || a.col - b.col);
  for (const [address, { raw }] of ordered) {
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
  const rawFrozenRows = props.get("frozenRows");
  const rawFrozenCols = props.get("frozenCols");
  const columnWidths: Record<string, number> = {};
  const heights: Array<{ readonly row: string; readonly height: number }> = [];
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
      if (entry !== null) heights.push(entry);
    }
  }
  const rowHeights: Record<string, number> = {};
  // Top to bottom, so every client past the limit reads the same heights.
  for (const { row, height } of heights.toSorted((a, b) => Number(a.row) - Number(b.row))) {
    if (budget.rowHeights <= 0) break;
    rowHeights[row] = height;
    budget.rowHeights -= 1;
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
    if (!isPlainSheetRecord(raw) || typeof raw.formula !== "string") {
      continue;
    }
    const read = idRefsToSheetNames(raw.formula, names);
    // Only the known fields: a stored formula holds id refs, which are no typed text.
    const range = validateNamedRange(
      {
        name: raw.name,
        formula: read.formula,
        ...(raw.scopeSheetId !== undefined ? { scopeSheetId: raw.scopeSheetId } : {}),
      },
      "",
      sheetIds,
      ignoreIssue,
    );
    // A named range over a deleted sheet is dropped, as Studio Sheets does.
    if (range !== null && key === namedRangeKey(range) && !read.refersToGoneSheet) {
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
 * `sheets` can be empty, which `validateStudioSheetsWorkbook` refuses.
 * Otherwise the result is a valid workbook.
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

/** What a list of ops, applied, can have changed, by the kinds of op it holds. */
interface OpsReach {
  /** The cells set, by sheet id. */
  readonly cells: Map<string, Set<string>>;
  readonly sheets: boolean;
  /** The named ranges set, by {@link namedRangeKey}. */
  readonly namedRanges: Set<string>;
  readonly namedRangesRemoved: boolean;
  readonly charts: boolean;
}

/** The reach of `ops`, which applied without error, so each is well formed. */
const reachOf = (ops: ReadonlyArray<StudioSheetPatchOp>): OpsReach => {
  const reach = {
    cells: new Map<string, Set<string>>(),
    sheets: false,
    namedRanges: new Set<string>(),
    namedRangesRemoved: false,
    charts: false,
  };
  const touch = (sheetId: string, address: string) => {
    const at = parseA1Ref(address);
    if (at === null) return;
    const addresses = reach.cells.get(sheetId) ?? new Set<string>();
    addresses.add(at.canonical);
    reach.cells.set(sheetId, addresses);
  };
  for (const op of ops) {
    switch (op.op) {
      case "set_cell":
        touch(op.sheetId, op.cell);
        break;
      case "set_cells":
        for (const address of Object.keys(op.cells)) touch(op.sheetId, address);
        break;
      case "add_sheet":
      case "rename_sheet":
      case "reorder_sheets":
      case "set_freeze":
      case "set_column_width":
      case "set_row_height":
        reach.sheets = true;
        break;
      case "delete_sheet":
        reach.sheets = true;
        // Deleting a sheet drops its charts and the named ranges over it.
        reach.charts = true;
        reach.namedRangesRemoved = true;
        break;
      case "set_named_range":
        reach.namedRanges.add(
          namedRangeKey({
            name: op.name,
            formula: "",
            ...(op.scopeSheetId === undefined ? {} : { scopeSheetId: op.scopeSheetId }),
          }),
        );
        break;
      case "remove_named_range":
        reach.namedRangesRemoved = true;
        break;
      case "upsert_sheet_chart":
      case "remove_sheet_chart":
        reach.charts = true;
        break;
      default: {
        const unexpected: never = op;
        throw new Error(`Unhandled sheet patch op: ${String(unexpected)}`);
      }
    }
  }
  return reach;
};

/**
 * Applies Studio Sheets patch ops that are not known to be well formed (a
 * message, a model's output) to the workbook `ydoc` holds, and writes only
 * what they changed; on a refused op `ydoc` is unchanged. Which parts of
 * the workbook are compared and written follows from the kinds of op: a
 * cell edit writes only the cells it names, and no op writes a cell it
 * does not name, so a formula Studio rewrote for a renamed or deleted
 * sheet is never written. Ops are Studio's: none moves rows or columns. A
 * new sheet without a `sheetId` gets a random one.
 */
export const applyUntrustedWorkbookPatchOpsToYDoc = (
  ydoc: Y.Doc,
  ops: unknown,
): StudioSheetPatchApplyResult => {
  const before = readWorkbookFromYDoc(ydoc);
  const applied = withRandomSheetIds(ops);
  const result = applyStudioSheetPatchOps(before, applied);
  if (!result.ok || !Array.isArray(applied)) {
    return result;
  }
  const after = result.workbook;
  // applyStudioSheetPatchOps validated every element of `applied`.
  const reach = reachOf(applied as ReadonlyArray<StudioSheetPatchOp>);
  const names = sheetNamesOf(after);
  ydoc.transact(() => {
    if (reach.sheets) {
      writeSheetsChange(ydoc, before, after, names);
    }
    if (reach.cells.size > 0) {
      writeKeptCellsChange(
        ydoc,
        before,
        after,
        names,
        (_previous, sheet) => reach.cells.get(sheet.sheetId) ?? [],
      );
    }
    if (reach.namedRanges.size > 0 || reach.namedRangesRemoved) {
      writeNamedRangesChange(ydoc, before, after, names, reach.namedRanges);
    }
    if (reach.charts) {
      writeChartsChange(ydoc, before, after);
    }
  });
  return result;
};

/** {@link applyUntrustedWorkbookPatchOpsToYDoc} for ops this code built. */
export const applyWorkbookPatchOpsToYDoc = (
  ydoc: Y.Doc,
  ops: ReadonlyArray<StudioSheetPatchOp>,
): StudioSheetPatchApplyResult => applyUntrustedWorkbookPatchOpsToYDoc(ydoc, ops);
