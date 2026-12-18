import {
  formatA1Ref,
  type StudioSheetCellAlign,
  type StudioSheetChartBinding,
  type StudioSheetDefinition,
  type StudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";
import { useCallback, useMemo } from "react";
import type {
  SheetsGridOptions,
  SheetsSession,
  SheetsStoragePort,
  SheetsVersion,
} from "./sheetsSession.ts";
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
  type SheetUndoEntry,
  singleCellSelection,
} from "./studioSheetsGridModel.ts";

/** Said when a paste is over the grid's limits. */
const pasteTooLarge =
  "Pasted data exceeds the maximum paste limit (10,000 cells, sheet bounds, or 8,192 characters per cell) and was not applied.";

const noVersion: SheetsVersion = { versionId: null, versionNumber: null };
const allKept = () => Promise.resolve(true);
const nothing = () => undefined;

const sheetOf = (
  workbook: StudioSheetsWorkbook,
  sheetId: string | undefined,
): StudioSheetDefinition | undefined =>
  sheetId === undefined
    ? workbook.sheets[0]
    : workbook.sheets.find((sheet) => sheet.sheetId === sheetId);

/** The operations of an undo entry, recorded with it. */
const recorded = (undoEntry: SheetUndoEntry | null) =>
  undoEntry === null ? null : { ops: undoEntry.redoOps, undoEntry };

/**
 * The Sheets grid's commands over a storage `port` (`sheetsSession.ts`):
 * each builds its operations from the workbook as the port holds it when
 * they run, so Studio and a Space edit alike. `newSheetId` names an added
 * sheet: Studio's next `sheet-N`, a Space's a random id, so two people
 * adding a sheet at once never pick the same one.
 */
export function useSheetCommands(
  port: SheetsStoragePort,
  {
    activeSheetId,
    selection,
    visibleRowSet,
    visibleRowOrder,
    readOnly,
    onSelectRange,
    onSwitchSheet,
  }: SheetsGridOptions,
  newSheetId: (workbook: StudioSheetsWorkbook) => string,
): SheetsSession {
  const { enqueue, showError, forgetSheet } = port;

  /** Writes what `build` makes of the active sheet, as the port holds it when it runs. */
  const onActiveSheet = useCallback(
    (build: (sheet: StudioSheetDefinition) => SheetUndoEntry | null): Promise<boolean> => {
      if (readOnly || activeSheetId === undefined) return Promise.resolve(false);
      return enqueue({
        build: (workbook) => {
          const sheet = sheetOf(workbook, activeSheetId);
          return sheet === undefined ? null : recorded(build(sheet));
        },
      });
    },
    [activeSheetId, enqueue, readOnly],
  );

  const styleSelection = useCallback(
    (label: string, patch: Parameters<typeof buildStyleOrFormatUndoEntry>[3]) =>
      void onActiveSheet((sheet) =>
        buildStyleOrFormatUndoEntry(sheet, selection, label, patch, visibleRowSet),
      ),
    [onActiveSheet, selection, visibleRowSet],
  );

  /** Toggles a style flag over the selection, from the anchor cell's. */
  const toggleStyle = useCallback(
    (flag: "bold" | "italic") =>
      void onActiveSheet((sheet) => {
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

  const handleAddSheet = useCallback(() => {
    if (readOnly) return;
    let added: string | undefined;
    void enqueue({
      build: (workbook) => {
        added = newSheetId(workbook);
        return {
          ops: [{ op: "add_sheet", sheetId: added, name: generateNextSheetName(workbook.sheets) }],
        };
      },
      historyMode: "none",
      onCommitted: () => {
        if (added !== undefined) onSwitchSheet(added);
      },
    });
  }, [enqueue, newSheetId, onSwitchSheet, readOnly]);

  const handleDeleteSheet = useCallback(
    (sheetId: string) => {
      if (readOnly) return;
      let fallback: string | undefined;
      void enqueue({
        build: (workbook) => {
          if (workbook.sheets.length <= 1) return null;
          const index = workbook.sheets.findIndex((sheet) => sheet.sheetId === sheetId);
          if (index < 0) return null;
          fallback = workbook.sheets[index > 0 ? index - 1 : 1]?.sheetId;
          return { ops: [{ op: "delete_sheet", sheetId }] };
        },
        historyMode: "none",
        onCommitted: () => {
          forgetSheet?.(sheetId);
          if (fallback !== undefined) onSwitchSheet(fallback);
        },
      });
    },
    [enqueue, forgetSheet, onSwitchSheet, readOnly],
  );

  const pasteTsvText = useCallback(
    (rawText: string) => {
      if (readOnly || activeSheetId === undefined || rawText.length === 0) return;
      const parsed = parseTsvClipboardDetailed(rawText);
      if (parsed.rows.length === 0) return;
      const norm = normalizeSelectionRange(selection);
      const start = { row: norm.startRow, col: norm.startCol };
      const built = buildPasteCellsMap(start, parsed.rows, visibleRowOrder);
      if (parsed.truncated || built.truncated) {
        showError(pasteTooLarge);
        return;
      }
      if (built.cellCount === 0) return;
      onSelectRange(
        built.endRow === start.row && built.endCol === start.col
          ? singleCellSelection(start.row, start.col)
          : { anchor: start, focus: { row: built.endRow, col: built.endCol } },
      );
      void onActiveSheet((sheet) => buildCellPatchesUndoEntry(sheet, "Paste cells", built.cells));
    },
    [activeSheetId, onActiveSheet, onSelectRange, readOnly, selection, showError, visibleRowOrder],
  );

  const commands = useMemo(
    () => ({
      handleClearSelection: () =>
        void onActiveSheet((sheet) =>
          buildClearSelectionUndoEntry(sheet, selection, visibleRowSet),
        ),
      handleApplyNumberFormat: (format: string | null) =>
        styleSelection(format === null ? "Clear number format" : `Format ${format}`, () => ({
          numberFormat: format,
        })),
      handleToggleBold: () => toggleStyle("bold"),
      handleToggleItalic: () => toggleStyle("italic"),
      handleSetAlign: (align: StudioSheetCellAlign) =>
        styleSelection(`Align ${align}`, (cell) => ({
          style: mergeCellStyle(cell?.style, { align }),
        })),
      handleSetTextColor: (textColor: string | undefined) =>
        styleSelection(textColor === undefined ? "Clear text colour" : "Text colour", (cell) => ({
          style: mergeCellStyle(cell?.style, { textColor }),
        })),
      handleSetFillColor: (bgColor: string | undefined) =>
        styleSelection(bgColor === undefined ? "Clear fill colour" : "Fill colour", (cell) => ({
          style: mergeCellStyle(cell?.style, { bgColor }),
        })),
      handleSetFreeze: (rows: number, cols: number) =>
        void onActiveSheet((sheet) => buildFreezeUndoEntry(sheet, rows, cols)),
      handleCommitColumnWidth: (col: number, width: number) =>
        onActiveSheet((sheet) => buildColumnWidthUndoEntry(sheet, col, width)),
      handleUpsertChart: (binding: StudioSheetChartBinding) =>
        readOnly
          ? Promise.resolve(false)
          : enqueue({
              build: (workbook) => recorded(buildChartUpsertUndoEntry(workbook, binding)),
            }),
      handleRemoveChart: (chartId: string) => {
        if (readOnly) return;
        void enqueue({
          build: (workbook) => recorded(buildChartRemoveUndoEntry(workbook, chartId)),
        });
      },
      handleRenameSheet: (sheetId: string, nextName: string) => {
        if (readOnly) return;
        void enqueue({
          build: (workbook) => {
            const sheet = workbook.sheets.find((candidate) => candidate.sheetId === sheetId);
            return sheet === undefined
              ? null
              : recorded(buildSheetRenameUndoEntry(sheet, nextName));
          },
        });
      },
    }),
    [enqueue, onActiveSheet, readOnly, selection, styleSelection, toggleStyle, visibleRowSet],
  );

  const conflict = port.conflict;
  return {
    saving: port.saving,
    canUndo: port.canUndo,
    canRedo: port.canRedo,
    conflict: conflict?.conflict ?? null,
    errorMessage: port.errorMessage,
    dismissConflict: conflict?.dismissConflict ?? nothing,
    dismissError: port.dismissError,
    getVersionSnapshot: conflict?.versionSnapshot ?? (() => noVersion),
    flushPendingSaves: conflict?.flushPendingSaves ?? allKept,
    enqueueSheetOps: enqueue,
    handleUndo: port.undo,
    handleRedo: port.redo,
    ...commands,
    handleAddSheet,
    handleDeleteSheet,
    pasteTsvText,
    handleReloadLatest: conflict?.reloadLatest ?? nothing,
    handleReapplyConflict: conflict?.reapplyConflict ?? nothing,
  };
}
