import {
  formatA1Ref,
  type StudioSheetCellAlign,
  type StudioSheetChartBinding,
  type StudioSheetDefinition,
  type StudioSheetPatchOp,
  type StudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import type { SheetsSession, SheetsSessionOptions, UseSheetsSession } from "./sheetsSession.ts";
import type { SpaceWorkbook } from "./spaceWorkbook.ts";
import {
  buildCellPatchesUndoEntry,
  buildChartRemoveUndoEntry,
  buildChartUpsertUndoEntry,
  buildClearSelectionUndoEntry,
  buildColumnWidthUndoEntry,
  buildFreezeUndoEntry,
  buildPasteCellsMap,
  buildSheetRenameUndoEntry,
  buildStyleOrFormatUndoEntry,
  generateNextSheetName,
  mergeCellStyle,
  normalizeSelectionRange,
  parseTsvClipboardDetailed,
  singleCellSelection,
} from "./studioSheetsGridModel.ts";

/** Said when the grid built an edit the workbook refused; nothing was written. */
export const spaceSheetEditRefused = "That change could not be made to this sheet.";

/** Said when a paste is over the grid's limits, as Studio Sheets says it. */
const pasteTooLarge =
  "Pasted data exceeds the maximum paste limit (10,000 cells, sheet bounds, or 8,192 characters per cell) and was not applied.";

const noVersion = { versionId: null, versionNumber: null } as const;

const sheetOf = (workbook: StudioSheetsWorkbook, sheetId: string | undefined) =>
  sheetId === undefined
    ? workbook.sheets[0]
    : workbook.sheets.find((sheet: StudioSheetDefinition) => sheet.sheetId === sheetId);

/**
 * The Sheets grid's session for a Space workbook (`sheetsSession.ts`):
 * each operation the grid builds, the same ones as in Studio, is written
 * at once into the window's Yjs copy (`spaceWorkbook.ts`), which sends it
 * on. There is nothing to save or reload and never a conflict: offline
 * edits wait in main's queue (`DocSync.ts`). Undo and redo are the copy's
 * Yjs undo, this person's edits only. The workbook the operations are
 * built on is the copy's inputs as they are when each runs.
 *
 * A hook of its own for each workbook, so the grid gets one hook for its
 * whole life: make it with `useMemo` and key the grid by the workbook.
 */
export const makeUseSpaceSheetsSession =
  (workbook: SpaceWorkbook): UseSheetsSession =>
  (options) =>
    useSpaceSheetsSession(workbook, options);

function useSpaceSheetsSession(
  workbook: SpaceWorkbook,
  {
    activeSheetId,
    selection,
    visibleRowSet,
    visibleRowOrder,
    readOnly,
    onSelectRange,
    onSwitchSheet,
  }: SheetsSessionOptions,
): SheetsSession {
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const canUndo = useSyncExternalStore(workbook.subscribe, workbook.canUndo);
  const canRedo = useSyncExternalStore(workbook.subscribe, workbook.canRedo);

  const write = useCallback(
    (ops: ReadonlyArray<StudioSheetPatchOp>, undoable = true): boolean => {
      if (readOnly || ops.length === 0) {
        return false;
      }
      const result = workbook.apply(ops, { undoable });
      if (!result.ok) {
        setErrorMessage(spaceSheetEditRefused);
      }
      return result.ok;
    },
    [readOnly, workbook],
  );

  /** Writes what `build` makes of the active sheet, as it reads now. */
  const onActiveSheet = useCallback(
    (
      build: (
        sheet: StudioSheetDefinition,
      ) => { readonly redoOps: ReadonlyArray<StudioSheetPatchOp> } | null,
    ): boolean => {
      if (readOnly || activeSheetId === undefined) {
        return false;
      }
      const sheet = sheetOf(workbook.inputs(), activeSheetId);
      const entry = sheet === undefined ? null : build(sheet);
      return entry === null ? false : write(entry.redoOps);
    },
    [activeSheetId, readOnly, workbook, write],
  );

  const styleSelection = useCallback(
    (label: string, patch: Parameters<typeof buildStyleOrFormatUndoEntry>[3]) =>
      onActiveSheet((sheet) =>
        buildStyleOrFormatUndoEntry(sheet, selection, label, patch, visibleRowSet),
      ),
    [onActiveSheet, selection, visibleRowSet],
  );

  /** Toggles a style flag over the selection, from the anchor cell's. */
  const toggleStyle = useCallback(
    (flag: "bold" | "italic") =>
      onActiveSheet((sheet) => {
        const anchor = sheet.cells[formatA1Ref(selection.anchor.row, selection.anchor.col)];
        const on = anchor?.style?.[flag] === true;
        return buildStyleOrFormatUndoEntry(
          sheet,
          selection,
          flag === "bold" ? "Toggle bold" : "Toggle italic",
          (cell) => ({ style: mergeCellStyle(cell?.style, { [flag]: !on }) }),
          visibleRowSet,
        );
      }),
    [onActiveSheet, selection, visibleRowSet],
  );

  return useMemo<SheetsSession>(
    () => ({
      saving: false,
      canUndo: !readOnly && canUndo,
      canRedo: !readOnly && canRedo,
      conflict: null,
      errorMessage,
      dismissConflict: () => undefined,
      dismissError: () => setErrorMessage(null),
      getVersionSnapshot: () => noVersion,
      // Every edit is in the copy already; sending it is main's (`DocSync.ts`).
      flushPendingSaves: () => Promise.resolve(true),
      enqueueSheetOps: (options) => {
        const ops =
          options.build === undefined
            ? (options.ops ?? [])
            : (options.build(workbook.inputs())?.ops ?? []);
        return Promise.resolve(write(ops, options.historyMode !== "none"));
      },
      handleUndo: () => {
        if (!readOnly) workbook.undo();
      },
      handleRedo: () => {
        if (!readOnly) workbook.redo();
      },
      handleClearSelection: () => {
        onActiveSheet((sheet) => buildClearSelectionUndoEntry(sheet, selection, visibleRowSet));
      },
      handleApplyNumberFormat: (format: string | null) => {
        styleSelection(format === null ? "Clear number format" : `Format ${format}`, () => ({
          numberFormat: format,
        }));
      },
      handleToggleBold: () => {
        toggleStyle("bold");
      },
      handleToggleItalic: () => {
        toggleStyle("italic");
      },
      handleSetAlign: (align: StudioSheetCellAlign) => {
        styleSelection(`Align ${align}`, (cell) => ({
          style: mergeCellStyle(cell?.style, { align }),
        }));
      },
      handleSetFreeze: (rows: number, cols: number) => {
        onActiveSheet((sheet) => buildFreezeUndoEntry(sheet, rows, cols));
      },
      handleCommitColumnWidth: (col: number, width: number) =>
        Promise.resolve(onActiveSheet((sheet) => buildColumnWidthUndoEntry(sheet, col, width))),
      handleUpsertChart: (binding: StudioSheetChartBinding) =>
        Promise.resolve(
          !readOnly && write(buildChartUpsertUndoEntry(workbook.inputs(), binding).redoOps),
        ),
      handleRemoveChart: (chartId: string) => {
        const entry = readOnly ? null : buildChartRemoveUndoEntry(workbook.inputs(), chartId);
        if (entry !== null) write(entry.redoOps);
      },
      handleAddSheet: () => {
        if (readOnly) return;
        // A random id: two people adding a sheet at once never pick the same one.
        const sheetId = crypto.randomUUID();
        const name = generateNextSheetName(workbook.inputs().sheets);
        if (write([{ op: "add_sheet", sheetId, name }], false)) {
          onSwitchSheet(sheetId);
        }
      },
      handleRenameSheet: (sheetId: string, nextName: string) => {
        const sheet = readOnly ? undefined : sheetOf(workbook.inputs(), sheetId);
        if (sheet !== undefined) write(buildSheetRenameUndoEntry(sheet, nextName).redoOps);
      },
      handleDeleteSheet: (sheetId: string) => {
        const sheets = workbook.inputs().sheets;
        const index = sheets.findIndex((sheet) => sheet.sheetId === sheetId);
        if (readOnly || sheets.length <= 1 || index < 0) return;
        const fallback = sheets[index > 0 ? index - 1 : 1]?.sheetId;
        if (write([{ op: "delete_sheet", sheetId }], false) && fallback !== undefined) {
          onSwitchSheet(fallback);
        }
      },
      pasteTsvText: (rawText: string) => {
        if (readOnly || activeSheetId === undefined || rawText.length === 0) return;
        const parsed = parseTsvClipboardDetailed(rawText);
        if (parsed.rows.length === 0) return;
        const norm = normalizeSelectionRange(selection);
        const start = { row: norm.startRow, col: norm.startCol };
        const built = buildPasteCellsMap(start, parsed.rows, visibleRowOrder);
        if (parsed.truncated || built.truncated) {
          setErrorMessage(pasteTooLarge);
          return;
        }
        if (built.cellCount === 0) return;
        onSelectRange(
          built.endRow === start.row && built.endCol === start.col
            ? singleCellSelection(start.row, start.col)
            : { anchor: start, focus: { row: built.endRow, col: built.endCol } },
        );
        onActiveSheet((sheet) => buildCellPatchesUndoEntry(sheet, "Paste cells", built.cells));
      },
      // A Space workbook is always the latest: nothing to reload or reapply.
      handleReloadLatest: () => undefined,
      handleReapplyConflict: () => undefined,
    }),
    [
      activeSheetId,
      canRedo,
      canUndo,
      errorMessage,
      onActiveSheet,
      onSelectRange,
      onSwitchSheet,
      readOnly,
      selection,
      styleSelection,
      toggleStyle,
      visibleRowOrder,
      visibleRowSet,
      workbook,
      write,
    ],
  );
}
