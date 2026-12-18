import type {
  StudioSheetCell,
  StudioSheetCellStyle,
  StudioSheetChartBinding,
  StudioSheetNamedRange,
  StudioSheetPatchOp,
} from "@zeke/shared/studioSheets";
import type * as Y from "yjs";

/**
 * How a Space workbook is kept in a Yjs document. `workbookYjsRead.ts`
 * reads it as Studio Sheets workbook JSON and `workbookYjs.ts` writes it.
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

const sheetMapPrefix = "sheet:";
const cellsMapPrefix = "cells:";

export const workbookSheetMapName = (sheetId: string): string => `${sheetMapPrefix}${sheetId}`;
export const workbookCellsMapName = (sheetId: string): string => `${cellsMapPrefix}${sheetId}`;

/**
 * Every root type a workbook edit of `ydoc` can write: those the doc holds
 * now, and the sheet and cells maps that `pendingOps` are about to add. A
 * `Y.UndoManager` of workbook edits keeps them all in its scope, so it
 * must be given the new sheets' maps before the ops are written.
 */
export const workbookRootTypes = (
  ydoc: Y.Doc,
  pendingOps: ReadonlyArray<StudioSheetPatchOp> = [],
): Array<Y.Array<unknown> | Y.Map<unknown>> => {
  const names = new Set(ydoc.share.keys());
  names.add(workbookRootNames.sheetOrder);
  for (const op of pendingOps) {
    if (op.op === "add_sheet" && op.sheetId !== undefined) {
      names.add(workbookSheetMapName(op.sheetId));
      names.add(workbookCellsMapName(op.sheetId));
    }
  }
  return [...names].flatMap((name): Array<Y.Array<unknown> | Y.Map<unknown>> => {
    if (name === workbookRootNames.sheetOrder || name === workbookRootNames.chartOrder) {
      return [ydoc.getArray<unknown>(name)];
    }
    const isMap =
      name === workbookRootNames.meta ||
      name === workbookRootNames.charts ||
      name === workbookRootNames.namedRanges ||
      name.startsWith(sheetMapPrefix) ||
      name.startsWith(cellsMapPrefix);
    return isMap ? [ydoc.getMap<unknown>(name)] : [];
  });
};

/** The sheet map entry that marks a deleted sheet. */
export const workbookSheetDeletedKey = "deleted";

/** The cells map key of one property of the cell at `address` (canonical A1). */
export const cellKey = (address: string, property: string): string => `${address}.${property}`;

export const widthPrefix = "width.";
export const heightPrefix = "height.";

/** A cell's properties as read from its entries, before they are checked. */
export interface RawCell {
  input?: unknown;
  numberFormat?: unknown;
  style?: Record<string, unknown>;
}

/**
 * The fields of a cell patch (`StudioSheetCellPatch`). A `style` patch
 * replaces the whole style, so it sets every style property.
 */
export type CellPatchField = "input" | "numberFormat" | "style";

/** Every patch field: clearing or writing a whole cell sets them all. */
export const allCellPatchFields: ReadonlySet<CellPatchField> = new Set([
  "input",
  "numberFormat",
  "style",
]);

export interface CellProperty {
  readonly name: string;
  /** The patch field that sets this property. */
  readonly patchField: CellPatchField;
  /** The property's value in `cell`; `input` still names sheets by name. */
  readonly of: (cell: StudioSheetCell) => string | boolean | undefined;
  readonly place: (raw: RawCell, value: unknown) => void;
}

const styleProperty = (name: keyof StudioSheetCellStyle): CellProperty => ({
  name,
  patchField: "style",
  of: (cell) => cell.style?.[name],
  place: (raw, value) => {
    raw.style = { ...raw.style, [name]: value };
  },
});

/** Every cell property the layout stores, each as its own entry. */
export const cellProperties: ReadonlyArray<CellProperty> = [
  {
    name: "input",
    patchField: "input",
    of: (cell) => (cell.input.length > 0 ? cell.input : undefined),
    place: (raw, value) => {
      raw.input = value;
    },
  },
  {
    name: "numberFormat",
    patchField: "numberFormat",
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

export const cellPropertyByName: ReadonlyMap<string, CellProperty> = new Map(
  cellProperties.map((property) => [property.name, property]),
);

export const chartWithoutSpec = (chart: StudioSheetChartBinding): StudioSheetChartBinding => {
  const { spec: _calculated, ...binding } = chart;
  return binding;
};

export const namedRangeKey = (range: StudioSheetNamedRange): string =>
  `${range.scopeSheetId ?? "*"}:${range.name.toLowerCase()}`;

export const isDeletedSheet = (ydoc: Y.Doc, sheetId: string): boolean => {
  const name = workbookSheetMapName(sheetId);
  // `share.has` first, so an id nobody wrote a map for creates no type.
  return ydoc.share.has(name) && ydoc.getMap<unknown>(name).get(workbookSheetDeletedKey) === true;
};
