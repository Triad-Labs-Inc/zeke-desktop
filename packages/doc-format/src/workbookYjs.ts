import {
  applyStudioSheetPatchOps,
  hasControlChars,
  isPlainSheetRecord,
  isSafeSheetId,
  isValidSheetName,
  parseA1Ref,
  type StudioSheetCell,
  type StudioSheetCellPatch,
  type StudioSheetCellStyle,
  type StudioSheetChartBinding,
  type StudioSheetDefinition,
  type StudioSheetNamedRange,
  type StudioSheetPatchApplyResult,
  type StudioSheetPatchOp,
  studioMaxSheetCells,
  studioMaxSheetCharts,
  studioMaxSheetFormulaLength,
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
  shortestFormulaLength,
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

/** The names of the cell properties an edit sets, as the layout stores them. */
type CellPropertyNames = ReadonlySet<string>;

const allCellProperties: CellPropertyNames = new Set(cellProperties.map(({ name }) => name));

/** A `style` patch replaces the whole style, so it sets every style property. */
const styleProperties: CellPropertyNames = new Set(
  cellProperties
    .map(({ name }) => name)
    .filter((name) => name !== "input" && name !== "numberFormat"),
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
 * Writes, for each cell in `changes`, the entries of the properties it
 * names that differ between `before` and `after`. Only those: a property
 * Studio rewrote on its own, such as a formula over a deleted sheet, is
 * never written. A cell that `after` lacks was cleared: every entry of it
 * goes, even one of a property this code does not know. An edited cell
 * keeps those.
 */
const writeCellsChange = (
  cells: Y.Map<unknown>,
  changes: Iterable<readonly [address: string, properties: CellPropertyNames]>,
  before: Readonly<Record<string, StudioSheetCell>>,
  after: Readonly<Record<string, StudioSheetCell>>,
  names: ReadonlyArray<WorkbookSheetName>,
) => {
  const cleared = new Set<string>();
  for (const [address, properties] of changes) {
    const next = after[address];
    if (next === undefined) {
      cleared.add(address);
      continue;
    }
    const previous = before[address];
    for (const property of cellProperties) {
      if (!properties.has(property.name)) continue;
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
    writeCellsChange(cells, everyProperty(Object.keys(sheet.cells)), {}, sheet.cells, names);
  }
};

const everyProperty = (addresses: Iterable<string>): Array<readonly [string, CellPropertyNames]> =>
  Array.from(addresses, (address) => [address, allCellProperties] as const);

/** Writes the cell properties of kept sheets that `changesOf` names for each sheet. */
const writeKeptCellsChange = (
  ydoc: Y.Doc,
  before: StudioSheetsWorkbook,
  after: StudioSheetsWorkbook,
  names: ReadonlyArray<WorkbookSheetName>,
  changesOf: (
    previous: StudioSheetDefinition,
    sheet: StudioSheetDefinition,
  ) => Iterable<readonly [string, CellPropertyNames]>,
) => {
  const beforeById = new Map(before.sheets.map((sheet) => [sheet.sheetId, sheet]));
  for (const sheet of after.sheets) {
    const previous = beforeById.get(sheet.sheetId);
    if (previous === undefined) continue;
    writeCellsChange(
      ydoc.getMap<unknown>(workbookCellsMapName(sheet.sheetId)),
      changesOf(previous, sheet),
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
    writeKeptCellsChange(ydoc, before, workbook, names, (previous, sheet) =>
      everyProperty(new Set([...Object.keys(previous.cells), ...Object.keys(sheet.cells)])),
    );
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

/** The live sheet ids `ydoc` lists, each once, in order, at most `max`. */
const readSheetIds = (ydoc: Y.Doc, max: number): ReadonlyArray<string> =>
  readOrderedIds(
    ydoc.getArray<unknown>(workbookRootNames.sheetOrder).toArray(),
    (id) => isSafeSheetId(id) && !isDeletedSheet(ydoc, id),
    max,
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
 * before sheets are named ({@link shortestFormulaLength}): a sheet renamed
 * to a longer name while someone typed a formula near Studio's limit over
 * it makes the formula read longer than the limit, and it still reads.
 */
const readFormulaText = (
  stored: unknown,
  names: ReadonlyArray<WorkbookSheetName>,
): ReturnType<typeof idRefsToSheetNames> | null => {
  if (
    typeof stored !== "string" ||
    !stored.isWellFormed() ||
    (stored.length > studioMaxSheetFormulaLength &&
      shortestFormulaLength(stored, studioMaxSheetFormulaLength) > studioMaxSheetFormulaLength)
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
  const input = readFormulaText(raw.input, names)?.formula ?? "";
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
  const ordered = [...byAddress.values()].toSorted((a, b) => a.order - b.order);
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
    for (const { row, height } of heights.toSorted((a, b) => a.at - b.at)) {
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
  const unlisted = [...map.keys()].filter((id) => !listedIds.has(id)).toSorted();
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
  for (const key of [...map.keys()].toSorted()) {
    if (ranges.length >= max) break;
    const raw = map.get(key);
    if (!isPlainSheetRecord(raw)) continue;
    const read = readFormulaText(raw.formula, names);
    // A named range over a deleted sheet is dropped, as Studio Sheets does.
    if (read === null || read.refersToGoneSheet) continue;
    // Only the known fields. The formula was checked by readFormulaText, whose
    // length rule allows a rename's growth, so the rest is checked over a stand-in.
    const range = validateNamedRange(
      {
        name: raw.name,
        formula: read.formula.trim().length > 0 ? "0" : "",
        ...(raw.scopeSheetId !== undefined ? { scopeSheetId: raw.scopeSheetId } : {}),
      },
      "",
      sheetIds,
      ignoreIssue,
    );
    if (range !== null && key === namedRangeKey(range)) {
      ranges.push({ ...range, formula: read.formula });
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
  /** The properties set of each cell set, by sheet id, then by address. */
  readonly cells: Map<string, Map<string, Set<string>>>;
  readonly sheets: boolean;
  /** The named ranges set, by {@link namedRangeKey}. */
  readonly namedRanges: Set<string>;
  readonly namedRangesRemoved: boolean;
  readonly charts: boolean;
}

/** The reach of `ops`, which applied without error, so each is well formed. */
const reachOf = (ops: ReadonlyArray<StudioSheetPatchOp>): OpsReach => {
  const reach = {
    cells: new Map<string, Map<string, Set<string>>>(),
    sheets: false,
    namedRanges: new Set<string>(),
    namedRangesRemoved: false,
    charts: false,
  };
  /**
   * Records the properties `patch` sets on a cell. A `null` patch or input
   * clears the whole cell, so it sets them all: a later op of the batch can
   * make a new cell there.
   */
  const touch = (sheetId: string, address: string, patch: StudioSheetCellPatch | null) => {
    const at = parseA1Ref(address);
    if (at === null) return;
    const addresses = reach.cells.get(sheetId) ?? new Map<string, Set<string>>();
    reach.cells.set(sheetId, addresses);
    const properties = addresses.get(at.canonical) ?? new Set<string>();
    addresses.set(at.canonical, properties);
    const set = (names: Iterable<string>) => {
      for (const name of names) properties.add(name);
    };
    if (patch === null || patch.input === null) {
      set(allCellProperties);
      return;
    }
    if (patch.input !== undefined) set(["input"]);
    if (patch.numberFormat !== undefined) set(["numberFormat"]);
    if (patch.style !== undefined) set(styleProperties);
  };
  for (const op of ops) {
    switch (op.op) {
      case "set_cell":
        touch(op.sheetId, op.cell, op);
        break;
      case "set_cells":
        for (const [address, patch] of Object.entries(op.cells)) touch(op.sheetId, address, patch);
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
 * The index of the first `add_sheet` in `ops` that names the id of a sheet
 * deleted before, in `ydoc` or earlier in `ops`; -1 when none does. A
 * sheet id is never used again, so a stored reference to a deleted sheet
 * can never come to name another one.
 */
const reusedSheetIdAt = (ydoc: Y.Doc, ops: ReadonlyArray<StudioSheetPatchOp>): number => {
  const deleted = new Set<string>();
  return ops.findIndex((op) => {
    if (op.op === "delete_sheet") deleted.add(op.sheetId);
    return (
      op.op === "add_sheet" &&
      op.sheetId !== undefined &&
      (deleted.has(op.sheetId) || isDeletedSheet(ydoc, op.sheetId))
    );
  });
};

/**
 * Applies Studio Sheets patch ops that are not known to be well formed (a
 * message, a model's output) to the workbook `ydoc` holds, and writes only
 * what they changed; on a refused op `ydoc` is unchanged. Which parts of
 * the workbook are compared and written follows from the kinds of op: a
 * cell edit writes only the cell properties it sets, and no op writes a
 * property it does not set, so a formula Studio rewrote for a renamed or
 * deleted sheet is never written. Ops are Studio's: none moves rows or
 * columns. A new sheet without a `sheetId` gets a random one, and one
 * that names the id of a deleted sheet is refused.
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
  const validOps = applied as ReadonlyArray<StudioSheetPatchOp>;
  const reused = reusedSheetIdAt(ydoc, validOps);
  if (reused >= 0) {
    return {
      ok: false,
      code: "invalid_payload",
      message: `sheetOps[${reused}].sheetId belonged to a deleted sheet; a sheet id is never used again.`,
    };
  }
  const reach = reachOf(validOps);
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
        (_previous, sheet) => reach.cells.get(sheet.sheetId) ?? new Map(),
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
