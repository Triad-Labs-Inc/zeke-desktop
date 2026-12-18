import {
  applyStudioSheetPatchOps,
  isPlainSheetRecord,
  parseA1Ref,
  type StudioSheetCell,
  type StudioSheetCellPatch,
  type StudioSheetDefinition,
  type StudioSheetPatchApplyResult,
  type StudioSheetPatchOp,
  type StudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";
import { isFormulaInput } from "@zeke/shared/studioSheetsPatch";
import * as Y from "yjs";
import { sheetNamesToIdRefs, type WorkbookSheetName } from "./workbookFormulas.ts";
import {
  allCellPatchFields,
  type CellPatchField,
  cellKey,
  cellProperties,
  chartWithoutSpec,
  heightPrefix,
  isDeletedSheet,
  namedRangeKey,
  widthPrefix,
  workbookCellsMapName,
  workbookRootNames,
  workbookSheetDeletedKey,
  workbookSheetMapName,
} from "./workbookYjsLayout.ts";
import { readWorkbookFromYDoc } from "./workbookYjsRead.ts";

/**
 * Writing a Space workbook to its Yjs layout (`workbookYjsLayout.ts`):
 * whole workbooks, and patch ops written by the parts they change.
 */

type EntryValue = string | number | boolean | object;

/** Structural equality of stored values, regardless of key order. */
export const sameValue = (a: unknown, b: unknown): boolean => {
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

const sheetNamesOf = (workbook: StudioSheetsWorkbook): Array<WorkbookSheetName> =>
  workbook.sheets.map(({ sheetId, name }) => ({ sheetId, name }));

/**
 * Writes, for each cell in `changes`, the entries of the properties its
 * patch fields set that differ between `before` and `after`. Only those: a property
 * Studio rewrote on its own, such as a formula over a deleted sheet, is
 * never written. A cell that `after` lacks was cleared: every entry of it
 * goes, even one of a property this code does not know. An edited cell
 * keeps those.
 */
const writeCellsChange = (
  cells: Y.Map<unknown>,
  changes: Iterable<readonly [address: string, fields: ReadonlySet<CellPatchField>]>,
  before: Readonly<Record<string, StudioSheetCell>>,
  after: Readonly<Record<string, StudioSheetCell>>,
  names: ReadonlyArray<WorkbookSheetName>,
) => {
  const cleared = new Set<string>();
  for (const [address, fields] of changes) {
    const next = after[address];
    if (next === undefined) {
      cleared.add(address);
      continue;
    }
    const previous = before[address];
    for (const property of cellProperties) {
      if (!fields.has(property.patchField)) continue;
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
    writeCellsChange(cells, everyField(Object.keys(sheet.cells)), {}, sheet.cells, names);
  }
};

const everyField = (
  addresses: Iterable<string>,
): Array<readonly [string, ReadonlySet<CellPatchField>]> =>
  Array.from(addresses, (address) => [address, allCellPatchFields] as const);

/** Writes the cell properties of kept sheets that `changesOf` names for each sheet. */
const writeKeptCellsChange = (
  ydoc: Y.Doc,
  before: StudioSheetsWorkbook,
  after: StudioSheetsWorkbook,
  names: ReadonlyArray<WorkbookSheetName>,
  changesOf: (
    previous: StudioSheetDefinition,
    sheet: StudioSheetDefinition,
  ) => Iterable<readonly [string, ReadonlySet<CellPatchField>]>,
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
      everyField(new Set([...Object.keys(previous.cells), ...Object.keys(sheet.cells)])),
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
  /** The patch fields set on each cell, by sheet id, then by address. */
  readonly cells: Map<string, Map<string, Set<CellPatchField>>>;
  readonly sheets: boolean;
  /** The named ranges set, by {@link namedRangeKey}. */
  readonly namedRanges: Set<string>;
  readonly namedRangesRemoved: boolean;
  readonly charts: boolean;
}

/** The reach of `ops`, which applied without error, so each is well formed. */
const reachOf = (ops: ReadonlyArray<StudioSheetPatchOp>): OpsReach => {
  const reach = {
    cells: new Map<string, Map<string, Set<CellPatchField>>>(),
    sheets: false,
    namedRanges: new Set<string>(),
    namedRangesRemoved: false,
    charts: false,
  };
  /**
   * Records the fields `patch` sets on a cell. A `null` patch or input
   * clears the whole cell, so it sets them all: a later op of the batch can
   * make a new cell there.
   */
  const touch = (sheetId: string, address: string, patch: StudioSheetCellPatch | null) => {
    const at = parseA1Ref(address);
    if (at === null) return;
    const addresses = reach.cells.get(sheetId) ?? new Map<string, Set<CellPatchField>>();
    reach.cells.set(sheetId, addresses);
    const fields = addresses.get(at.canonical) ?? new Set<CellPatchField>();
    addresses.set(at.canonical, fields);
    if (patch === null || patch.input === null) {
      for (const field of allCellPatchFields) fields.add(field);
      return;
    }
    if (patch.input !== undefined) fields.add("input");
    if (patch.numberFormat !== undefined) fields.add("numberFormat");
    if (patch.style !== undefined) fields.add("style");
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
