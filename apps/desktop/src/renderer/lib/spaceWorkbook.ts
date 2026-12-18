import {
  applyWorkbookPatchOpsToYDoc,
  readWorkbookFromYDoc,
  workbookRootNames,
} from "@zeke/doc-format/workbookEditing";
import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import {
  resolveStudioSheetChartSpec,
  type StudioSheetCell,
  type StudioSheetPatchApplyResult,
  type StudioSheetPatchOp,
  type StudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";
import * as Y from "yjs";

/**
 * A Space workbook as the window edits it, plain TypeScript without React:
 * the window's copy of the doc (`useDocSession`'s `Y.Doc`, kept in step
 * with main's, `DocSync.ts`), the grid's sheet operations written into it
 * (`applyWorkbookPatchOpsToYDoc`), and this person's undo.
 *
 * - Undo is the standard Yjs undo (`Y.UndoManager`) and only tracks this
 *   window's own edits: another person's edits arrive with the remote
 *   origin and are never undone here, so undo is per person.
 * - Adding or deleting a sheet is never undone, as in Studio Sheets: it
 *   is written with an origin the undo does not track.
 * - Its read of the inputs (what people typed and formatted) is kept until
 *   the doc changes; calculated values are never in the doc
 *   ({@link withCalculatedValues} lays them over it).
 */

/** The origin of this window's edits that undo tracks. */
const undoableOrigin = Symbol("space workbook edit");
/** The origin of this window's edits that undo leaves alone: adding and deleting sheets. */
const lastingOrigin = Symbol("space workbook lasting edit");

export interface SpaceWorkbook {
  /** The workbook's inputs as the copy reads now (`readWorkbookFromYDoc`): no values. */
  readonly inputs: () => StudioSheetsWorkbook;
  /**
   * Writes `ops` into the copy as one step. `undoable: false` keeps the
   * step out of undo (adding and deleting sheets). Answers why it could
   * not, and then writes nothing.
   */
  readonly apply: (
    ops: ReadonlyArray<StudioSheetPatchOp>,
    options?: { readonly undoable?: boolean },
  ) => StudioSheetPatchApplyResult;
  /** Undoes this person's last edit still in the copy; `false` when there is none. */
  readonly undo: () => boolean;
  readonly redo: () => boolean;
  readonly canUndo: () => boolean;
  readonly canRedo: () => boolean;
  /** Calls `listener` after every change of the copy (anyone's) and of the undo stacks. */
  readonly subscribe: (listener: () => void) => () => void;
  readonly destroy: () => void;
}

/** Whether a root type of the doc is one a workbook edit writes (`workbookYjsLayout.ts`). */
const isMapRoot = (name: string) =>
  name === workbookRootNames.meta ||
  name === workbookRootNames.charts ||
  name === workbookRootNames.namedRanges ||
  name.startsWith("sheet:") ||
  name.startsWith("cells:");
const isArrayRoot = (name: string) =>
  name === workbookRootNames.sheetOrder || name === workbookRootNames.chartOrder;

/** The sheet ids the ops make: their maps must be in undo's scope before they are written. */
const newSheetIdsOf = (ops: ReadonlyArray<StudioSheetPatchOp>) =>
  ops.flatMap((op) => (op.op === "add_sheet" && op.sheetId !== undefined ? [op.sheetId] : []));

export function makeSpaceWorkbook(ydoc: Y.Doc): SpaceWorkbook {
  const undo = new Y.UndoManager(ydoc.getArray(workbookRootNames.sheetOrder), {
    trackedOrigins: new Set([undoableOrigin]),
    // Each grid operation is a step of its own, as in Studio Sheets.
    captureTimeout: 0,
  });
  const listeners = new Set<() => void>();
  let inputs: StudioSheetsWorkbook | null = null;

  /** Brings every workbook root the doc has, and the new sheets' ones, into undo's scope. */
  const scopeAll = (newSheetIds: ReadonlyArray<string>) => {
    const names = new Set(ydoc.share.keys());
    names.add(workbookRootNames.sheetOrder);
    for (const sheetId of newSheetIds) {
      names.add(`sheet:${sheetId}`);
      names.add(`cells:${sheetId}`);
    }
    for (const name of names) {
      if (isArrayRoot(name)) {
        undo.addToScope(ydoc.getArray(name));
      } else if (isMapRoot(name)) {
        undo.addToScope(ydoc.getMap(name));
      }
    }
  };

  const tell = () => {
    for (const listener of listeners) {
      listener();
    }
  };
  const onUpdate = () => {
    inputs = null;
    tell();
  };
  ydoc.on("update", onUpdate);
  undo.on("stack-item-added", tell);
  undo.on("stack-item-popped", tell);
  undo.on("stack-cleared", tell);

  return {
    inputs: () => {
      inputs ??= readWorkbookFromYDoc(ydoc);
      return inputs;
    },
    apply: (ops, options) => {
      scopeAll(newSheetIdsOf(ops));
      let result: StudioSheetPatchApplyResult | undefined;
      ydoc.transact(
        () => {
          result = applyWorkbookPatchOpsToYDoc(ydoc, ops);
        },
        options?.undoable === false ? lastingOrigin : undoableOrigin,
      );
      // `transact` runs its function at once.
      return result!;
    },
    undo: () => {
      scopeAll([]);
      return undo.undo() !== null;
    },
    redo: () => {
      scopeAll([]);
      return undo.redo() !== null;
    },
    canUndo: () => undo.canUndo(),
    canRedo: () => undo.canRedo(),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    destroy: () => {
      ydoc.off("update", onUpdate);
      undo.destroy();
      listeners.clear();
    },
  };
}

const sameCellInputs = (a: StudioSheetCell, b: StudioSheetCell) =>
  a.input === b.input && a.numberFormat === b.numberFormat;

/**
 * `inputs` with the values of `calculated` (the last calculation, of
 * earlier inputs) on every cell whose input and number format it
 * calculated; a cell typed in since shows what was typed until the next
 * calculation answers. With no calculation yet, the inputs as they are.
 */
export function withCalculatedValues(
  inputs: StudioSheetsWorkbook,
  calculated: StudioSheetsWorkbook | null,
): StudioSheetsWorkbook {
  if (calculated === null) {
    return inputs;
  }
  const calculatedSheets = new Map(calculated.sheets.map((sheet) => [sheet.sheetId, sheet]));
  return {
    ...inputs,
    sheets: inputs.sheets.map((sheet) => {
      const known = calculatedSheets.get(sheet.sheetId);
      if (known === undefined) {
        return sheet;
      }
      const cells: Record<string, StudioSheetCell> = {};
      for (const [address, cell] of Object.entries(sheet.cells)) {
        const done = known.cells[address];
        cells[address] =
          done === undefined || !sameCellInputs(cell, done)
            ? cell
            : {
                ...cell,
                ...(done.value === undefined ? {} : { value: done.value }),
                ...(done.formatted === undefined ? {} : { formatted: done.formatted }),
                ...(done.error === undefined ? {} : { error: done.error }),
              };
      }
      return { ...sheet, cells };
    }),
  };
}

/** The charts a calculated workbook draws, from its bindings (`resolveStudioSheetChartSpec`). */
export function chartsOf(workbook: StudioSheetsWorkbook): ReadonlyArray<StudioChartSpec> {
  return workbook.charts.flatMap((binding) => {
    const spec = resolveStudioSheetChartSpec(workbook, binding);
    return spec === null ? [] : [spec];
  });
}
