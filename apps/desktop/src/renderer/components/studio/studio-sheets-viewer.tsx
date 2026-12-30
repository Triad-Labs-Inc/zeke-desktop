import type { DocAgentChangedSheets } from "@zeke/shared/docAgentPlaces";
import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import type { SheetsSessionSource } from "../../lib/sheetsSession.ts";
import {
  formatA1Ref,
  studioMaxSheetCols,
  studioMaxSheetRows,
  type StudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";
import {
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { copyToClipboard } from "../../lib/clipboard.ts";
import type { DocCellsCursor } from "../../../docsIpc.ts";
import type { SheetCollaborator } from "../../lib/sheetsPresence.ts";
import { useSheetsPresence } from "../../lib/useSheetsPresence.ts";
import {
  buildCellPatchesUndoEntry,
  clampCoord,
  computeColumnWindow,
  computeSelectionStats,
  computeSheetGridDimensions,
  computeVisibleDataRows,
  normalizeSelectionRange,
  selectionToA1,
  serializeRangeToTsv,
  singleCellSelection,
  type SheetColumnFilter,
  type SheetSelectionRange,
  type VisibleDataRowsModel,
} from "../../lib/studioSheetsGridModel.ts";
import { saveBeforeWorkspaceSwitch, waitForClosingSave } from "../../lib/studioWorkspaceSwitch.ts";
import { useSheetColumnResize } from "../../lib/useSheetColumnResize.ts";
import { useStudioSheetsMutations } from "../../lib/useStudioSheetsMutations.ts";
import { StudioSheetsFilterBar, StudioSheetsFormulaBar } from "./studio-sheets-bars.tsx";
import { StudioSheetsChartsPanel } from "./studio-sheets-charts-panel.tsx";
import {
  buildVisibleRowIndex,
  computeScrollOffsetsForCell,
  emptyColumnWindow,
  emptyVisibleDataRows,
  StudioSheetsGridTable,
} from "./studio-sheets-grid-table.tsx";
import { StudioSheetsTabs } from "./studio-sheets-tabs.tsx";
import {
  type SheetRevealTarget,
  type StudioSheetsCommentProps,
  useStudioSheetsComments,
} from "./studio-sheets-comments.tsx";
import { type SheetsToolbarSlot, StudioSheetsToolbar } from "./studio-sheets-toolbar.tsx";
import { StudioConflictBanner, StudioErrorBanner } from "./studio-document-banners.tsx";

const overscanCols = 4;

interface ActiveCellEdit {
  readonly sheetId: string;
  readonly row: number;
  readonly col: number;
  readonly draft: string;
  readonly source: "cell" | "formula-bar";
  readonly baseVersionId: string | null;
  readonly baseVersionNumber: number | null;
  /** The filter the edit began under, and the rows it showed then. */
  readonly filter: SheetColumnFilter;
  readonly filteredRows: VisibleDataRowsModel;
}

interface SheetsViewerOwnProps {
  readonly fileId: string;
  readonly workbook: StudioSheetsWorkbook;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly title?: string;
  readonly readOnly?: boolean;
  readonly exporting?: boolean;
  readonly onExportSheet?: (format: "xlsx" | "csv", sheetId: string) => Promise<void>;
  /** Other people's cells in a Space's workbook (board D23), and who hears this person's. */
  readonly collaborators?: ReadonlyArray<SheetCollaborator> | undefined;
  readonly onPlace?: ((place: DocCellsCursor | null) => void) | undefined;
  readonly onActiveSheetChange?: ((sheetId: string) => void) | undefined;
  /** What stands in the toolbar's place; the toolbar when left out. */
  readonly renderToolbar?: ((slot: SheetsToolbarSlot) => ReactNode) | undefined;
  /** A Space workbook's comments (board D26); none in Studio, for a viewer or a private workbook. */
  readonly comments?: StudioSheetsCommentProps | null | undefined;
  /** Cells to move to and select, once per `request` (a thread picked in the Comments panel). */
  readonly revealTarget?: SheetRevealTarget | null | undefined;
  /** What an agent changed in a Space's workbook, while someone looks at it. */
  readonly changes?: DocAgentChangedSheets | undefined;
}

/** Studio's saving, or what the grid edits through (`sheetsSession.ts`). */
export type StudioSheetsViewerProps = SheetsViewerOwnProps & SheetsSessionSource;

export const StudioSheetsViewer = memo(function StudioSheetsViewer({
  fileId,
  scope,
  versionId,
  versionNumber,
  workbook,
  charts,
  title,
  readOnly = false,
  exporting = false,
  onExportSheet,
  onPatchDocument,
  onReloadLatest,
  useSheetsSession = useStudioSheetsMutations,
  collaborators,
  onPlace,
  onActiveSheetChange,
  renderToolbar,
  comments,
  revealTarget,
  changes,
}: StudioSheetsViewerProps) {
  const [activeSheetId, setActiveSheetId] = useState<string>(
    () => workbook.sheets[0]?.sheetId ?? "",
  );
  const [selection, setSelection] = useState<SheetSelectionRange>(() => singleCellSelection(1, 1));
  const [editing, setEditing] = useState<ActiveCellEdit | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const [columnFilter, setColumnFilter] = useState<SheetColumnFilter>({ col: 1, query: "" });
  const [chartsOpen, setChartsOpen] = useState<boolean>(() => workbook.charts.length > 0);
  const [chartsRequest, setChartsRequest] = useState<number | null>(null);
  if (revealTarget?.withCharts === true && revealTarget.request !== chartsRequest) {
    setChartsRequest(revealTarget.request);
    setChartsOpen(true);
  }
  const [scrollTop, setScrollTop] = useState(0);
  const [scrollLeft, setScrollLeft] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(480);
  const [viewportWidth, setViewportWidth] = useState(640);

  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const cellEditorRef = useRef<HTMLInputElement | null>(null);
  const formulaInputRef = useRef<HTMLInputElement | null>(null);
  const editingRef = useRef<ActiveCellEdit | null>(null);
  const isComposingRef = useRef(false);
  /** What was typed before the input method's composition in progress. */
  const draftBeforeComposingRef = useRef("");
  const cancelOnBlurRef = useRef(false);
  const draggingSelectionRef = useRef(false);

  const setEditingSync = useCallback(
    (next: ActiveCellEdit | null | ((prev: ActiveCellEdit | null) => ActiveCellEdit | null)) => {
      if (typeof next === "function") {
        const computed = next(editingRef.current);
        editingRef.current = computed;
        setEditing(computed);
      } else {
        editingRef.current = next;
        setEditing(next);
      }
    },
    [],
  );

  const activeSheet = useMemo(
    () => workbook.sheets.find((s) => s.sheetId === activeSheetId) ?? workbook.sheets[0],
    [workbook.sheets, activeSheetId],
  );

  const resetScrollTop = useCallback(() => {
    setScrollTop(0);
    if (scrollerRef.current !== null) scrollerRef.current.scrollTop = 0;
  }, []);

  const switchToSheet = useCallback((nextId: string) => {
    setActiveSheetId(nextId);
    setSelection(singleCellSelection(1, 1));
    setColumnFilter({ col: 1, query: "" });
    setScrollTop(0);
    setScrollLeft(0);
    if (scrollerRef.current !== null) {
      scrollerRef.current.scrollTop = 0;
      scrollerRef.current.scrollLeft = 0;
    }
  }, []);

  useEffect(() => {
    if (activeSheet !== undefined && activeSheet.sheetId !== activeSheetId) {
      setActiveSheetId(activeSheet.sheetId);
      setSelection(singleCellSelection(1, 1));
      setEditingSync(null);
    }
  }, [activeSheet, activeSheetId, setEditingSync]);

  useEffect(() => {
    const el = scrollerRef.current;
    if (el === null) return undefined;
    const measure = () => {
      if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
      if (el.clientWidth > 0) setViewportWidth(el.clientWidth);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const endDrag = () => {
      draggingSelectionRef.current = false;
    };
    window.addEventListener("pointerup", endDrag);
    window.addEventListener("pointercancel", endDrag);
    window.addEventListener("blur", endDrag);
    return () => {
      window.removeEventListener("pointerup", endDrag);
      window.removeEventListener("pointercancel", endDrag);
      window.removeEventListener("blur", endDrag);
    };
  }, []);

  const isCellEditing = editing !== null && editing.source === "cell";
  const editingRow = editing?.row ?? null;
  const editingCol = editing?.col ?? null;
  useEffect(() => {
    if (isCellEditing && cellEditorRef.current !== null) {
      cellEditorRef.current.focus();
      const len = cellEditorRef.current.value.length;
      cellEditorRef.current.setSelectionRange?.(len, len);
    }
  }, [isCellEditing, editingRow, editingCol]);

  const dimensions = useMemo(() => {
    if (activeSheet === undefined) {
      return { maxPopulatedRow: 1, maxPopulatedCol: 1, rowCount: 50, colCount: 20 };
    }
    const norm = normalizeSelectionRange(selection);
    return computeSheetGridDimensions(activeSheet, norm.endRow + 10, norm.endCol + 4);
  }, [activeSheet, selection]);

  const frozenRows = Math.min(dimensions.rowCount, activeSheet?.frozenRows ?? 0);
  const frozenCols = Math.min(dimensions.colCount, activeSheet?.frozenCols ?? 0);
  const activeFilter: SheetColumnFilter | null =
    columnFilter.query.trim().length > 0 ? columnFilter : null;

  // A filter goes by calculated values. One that arrives during an edit could hide the
  // edited row, and its text box with it, so the rows stay as they were until it ends.
  const keptRows =
    editing !== null &&
    editing.filteredRows.filtered &&
    editing.filter === columnFilter &&
    editing.sheetId === activeSheet?.sheetId &&
    editing.filteredRows.frozenRows === frozenRows
      ? editing.filteredRows
      : null;
  const visibleDataRows = useMemo(
    () =>
      keptRows ??
      (activeSheet !== undefined
        ? computeVisibleDataRows(
            activeSheet,
            dimensions.rowCount,
            frozenRows,
            dimensions.maxPopulatedRow,
            activeFilter,
          )
        : emptyVisibleDataRows),
    [
      keptRows,
      activeSheet,
      dimensions.rowCount,
      dimensions.maxPopulatedRow,
      frozenRows,
      activeFilter,
    ],
  );

  const { visibleRowOrder, visibleRowSet } = useMemo(
    () => buildVisibleRowIndex(frozenRows, visibleDataRows),
    [frozenRows, visibleDataRows],
  );

  const mutations = useSheetsSession({
    fileId,
    scope,
    versionId,
    versionNumber,
    workbook,
    activeSheetId: activeSheet?.sheetId,
    selection,
    visibleRowSet,
    visibleRowOrder,
    readOnly,
    onPatchDocument,
    onReloadLatest,
    onSelectRange: setSelection,
    onSwitchSheet: switchToSheet,
  });

  const { colWidthOverrides, startColumnResize } = useSheetColumnResize({
    activeSheet,
    readOnly,
    onCommit: mutations.handleCommitColumnWidth,
  });

  const colWindow = useMemo(
    () =>
      activeSheet !== undefined
        ? computeColumnWindow({
            sheet: activeSheet,
            colCount: dimensions.colCount,
            frozenCols,
            widthOverrides: colWidthOverrides,
            scrollLeft,
            viewportWidth,
            overscanCols,
          })
        : emptyColumnWindow,
    [activeSheet, dimensions.colCount, frozenCols, colWidthOverrides, scrollLeft, viewportWidth],
  );

  const normSelection = useMemo(() => normalizeSelectionRange(selection), [selection]);
  const activeCoord = selection.anchor;
  const activeCellRef = formatA1Ref(activeCoord.row, activeCoord.col);
  const selectionLabel = selectionToA1(selection);
  const activeCell = activeSheet?.cells[activeCellRef];

  const selectionStats = useMemo(
    () =>
      activeSheet !== undefined
        ? computeSelectionStats(activeSheet, selection, visibleRowSet)
        : { count: 0, numericCount: 0, sum: 0, average: null },
    [activeSheet, selection, visibleRowSet],
  );

  const others = useSheetsPresence(collaborators, onPlace, {
    sheetId: activeSheet?.sheetId,
    selection: normSelection,
    editing: readOnly ? null : editing,
  });
  const shownSheetId = activeSheet?.sheetId;
  useEffect(() => {
    if (shownSheetId !== undefined) onActiveSheetChange?.(shownSheetId);
  }, [onActiveSheetChange, shownSheetId]);

  const scrollCellIntoView = useCallback(
    (targetRow: number, targetCol: number) => {
      const el = scrollerRef.current;
      if (el === null || activeSheet === undefined) return;
      const { nextScrollTop, nextScrollLeft } = computeScrollOffsetsForCell({
        sheet: activeSheet,
        targetRow,
        targetCol,
        frozenRows,
        frozenCols,
        visibleDataRows,
        colWidthOverrides,
        scrollTop: el.scrollTop,
        scrollLeft: el.scrollLeft,
        viewportHeight,
        viewportWidth,
      });
      if (nextScrollTop !== null) {
        el.scrollTop = nextScrollTop;
        setScrollTop(nextScrollTop);
      }
      if (nextScrollLeft !== null) {
        el.scrollLeft = nextScrollLeft;
        setScrollLeft(nextScrollLeft);
      }
    },
    [
      activeSheet,
      colWidthOverrides,
      frozenCols,
      frozenRows,
      viewportHeight,
      viewportWidth,
      visibleDataRows,
    ],
  );

  // When a column filter hides the currently selected row, move selection onto
  // the first visible row so keyboard/typing edits never target an unmounted cell.
  useEffect(() => {
    if (visibleRowSet === undefined || visibleRowSet.has(selection.anchor.row)) return;
    const fallbackRow = visibleDataRows.matchedRows?.[0] ?? visibleRowOrder?.[0];
    if (fallbackRow !== undefined) {
      setSelection((prev) => singleCellSelection(fallbackRow, prev.anchor.col));
    }
  }, [selection.anchor.row, visibleDataRows.matchedRows, visibleRowOrder, visibleRowSet]);

  const stepVerticalRow = useCallback(
    (currentRow: number, delta: number): number => {
      if (visibleRowOrder === undefined) {
        return clampCoord(currentRow + delta, 1, dimensions.rowCount, dimensions.colCount).row;
      }
      if (visibleRowOrder.length === 0) return currentRow;
      const idx = visibleRowOrder.indexOf(currentRow);
      if (idx < 0)
        return delta > 0 ? visibleRowOrder[0]! : visibleRowOrder[visibleRowOrder.length - 1]!;
      return visibleRowOrder[Math.max(0, Math.min(visibleRowOrder.length - 1, idx + delta))]!;
    },
    [dimensions.colCount, dimensions.rowCount, visibleRowOrder],
  );

  const commitActiveEdit = useCallback(
    (
      editToCommit: ActiveCellEdit | null,
      moveAfter?: { readonly dRow: number; readonly dCol: number },
      focusGrid = true,
    ) => {
      const active = editingRef.current ?? editToCommit;
      if (active === null || editingRef.current === null) return;
      // Clear ref synchronously before focusing the scroller so any synchronous
      // `blur` event on the cell editor or formula bar cannot double-commit.
      cancelOnBlurRef.current = true;
      isComposingRef.current = false;
      setEditingSync(null);
      if (activeSheet !== undefined && !readOnly) {
        const ref = formatA1Ref(active.row, active.col);
        const sheetId = active.sheetId;
        const nextDraft = active.draft;
        void mutations.enqueueSheetOps({
          build: (wb) => {
            const targetSheet = wb.sheets.find((s) => s.sheetId === sheetId);
            if (targetSheet === undefined) return null;
            const prevInput = targetSheet.cells[ref]?.input ?? "";
            if (nextDraft === prevInput) return null;
            // Preserve existing numberFormat/style when clearing to ""; unstyled empty
            // cells are cleaned up automatically by `applyStudioSheetPatchOps`.
            const undoEntry = buildCellPatchesUndoEntry(targetSheet, `Edit ${ref}`, {
              [ref]: { input: nextDraft },
            });
            return { ops: undoEntry.redoOps, undoEntry };
          },
          explicitBaseVersion: {
            versionId: active.baseVersionId,
            versionNumber: active.baseVersionNumber,
          },
        });
      }
      if (moveAfter !== undefined) {
        setSelection((prev) => {
          const nextRow =
            moveAfter.dRow !== 0
              ? stepVerticalRow(prev.anchor.row, moveAfter.dRow)
              : prev.anchor.row;
          const nextCol = clampCoord(
            nextRow,
            prev.anchor.col + moveAfter.dCol,
            studioMaxSheetRows,
            studioMaxSheetCols,
          ).col;
          scrollCellIntoView(nextRow, nextCol);
          return singleCellSelection(nextRow, nextCol);
        });
      }
      if (focusGrid) {
        scrollerRef.current?.focus();
      }
      queueMicrotask(() => {
        cancelOnBlurRef.current = false;
      });
    },
    [activeSheet, mutations, readOnly, scrollCellIntoView, setEditingSync, stepVerticalRow],
  );

  /**
   * Commits what is being typed and answers once every edit is saved. Of a
   * composition in progress only what was typed before it counts; with
   * nothing before it the cell stays as it was.
   */
  const saveTyped = (): Promise<boolean> => {
    if (isComposingRef.current) {
      isComposingRef.current = false;
      const draft = draftBeforeComposingRef.current;
      setEditingSync((prev) => (prev === null || draft === "" ? null : { ...prev, draft }));
    }
    if (editingRef.current !== null) commitActiveEdit(editingRef.current, undefined, false);
    return mutations.flushPendingSaves();
  };
  const latestSaveTyped = useRef(saveTyped);
  useLayoutEffect(() => {
    latestSaveTyped.current = saveTyped;
  });
  useEffect(() => saveBeforeWorkspaceSwitch(fileId, () => latestSaveTyped.current()), [fileId]);
  // A layout effect: a Space's page closes its doc in an effect's cleanup, and an edit after that is lost.
  useLayoutEffect(() => () => waitForClosingSave(fileId, latestSaveTyped.current()), [fileId]);

  const commitBeforeMove = useCallback(() => {
    if (editingRef.current !== null) commitActiveEdit(editingRef.current);
  }, [commitActiveEdit]);
  const sheetIds = useMemo(() => workbook.sheets.map((sheet) => sheet.sheetId), [workbook.sheets]);
  const clearFilter = useCallback(() => setColumnFilter((prev) => ({ ...prev, query: "" })), []);
  const sheetComments = useStudioSheetsComments({
    comments,
    revealTarget,
    activeSheet,
    sheetIds,
    selection,
    normSelection,
    scrollerRef,
    gridRowCount: dimensions.rowCount,
    gridColCount: dimensions.colCount,
    visibleRowSet,
    onBeforeMove: commitBeforeMove,
    onSelectRange: setSelection,
    onSwitchSheet: switchToSheet,
    onClearFilter: clearFilter,
    onScrollTo: scrollCellIntoView,
  });
  const onCommentKeyDown = sheetComments.onGridKeyDown;

  const cancelActiveEdit = useCallback(() => {
    cancelOnBlurRef.current = true;
    isComposingRef.current = false;
    setEditingSync(null);
    scrollerRef.current?.focus();
    queueMicrotask(() => {
      cancelOnBlurRef.current = false;
    });
  }, [setEditingSync]);

  // The person may no longer edit (their role dropped while they typed): the
  // edit goes unsaved at once, and the grid shows the lowered role's state.
  useEffect(() => {
    if (readOnly && editingRef.current !== null) cancelActiveEdit();
  }, [cancelActiveEdit, readOnly]);

  const beginEdit = useCallback(
    (row: number, col: number, source: "cell" | "formula-bar", initialDraft?: string) => {
      if (readOnly || activeSheet === undefined) return;
      if (source === "cell" && visibleRowSet !== undefined && !visibleRowSet.has(row)) return;
      scrollCellIntoView(row, col);
      const ref = formatA1Ref(row, col);
      const existingInput = activeSheet.cells[ref]?.input ?? "";
      const snap = mutations.getVersionSnapshot();
      setEditingSync({
        sheetId: activeSheet.sheetId,
        row,
        col,
        draft: initialDraft ?? existingInput,
        source,
        baseVersionId: snap.versionId,
        baseVersionNumber: snap.versionNumber,
        filter: columnFilter,
        filteredRows: visibleDataRows,
      });
    },
    [
      activeSheet,
      columnFilter,
      mutations,
      readOnly,
      scrollCellIntoView,
      setEditingSync,
      visibleDataRows,
      visibleRowSet,
    ],
  );

  const handleGridCopy = useCallback(
    (event: ClipboardEvent<HTMLDivElement>) => {
      if (editingRef.current !== null || activeSheet === undefined) return;
      const tsv = serializeRangeToTsv(activeSheet, selection, "input", visibleRowSet);
      event.preventDefault();
      event.clipboardData?.setData("text/plain", tsv);
      void copyToClipboard(tsv, "Could not copy selected spreadsheet cells.");
    },
    [activeSheet, selection, visibleRowSet],
  );

  const handleGridCut = useCallback(
    (event: ClipboardEvent<HTMLDivElement>) => {
      if (editingRef.current !== null || activeSheet === undefined) return;
      const tsv = serializeRangeToTsv(activeSheet, selection, "input", visibleRowSet);
      event.preventDefault();
      event.clipboardData?.setData("text/plain", tsv);
      void copyToClipboard(tsv, "Could not cut selected spreadsheet cells.");
      if (!readOnly) mutations.handleClearSelection();
    },
    [activeSheet, mutations, readOnly, selection, visibleRowSet],
  );

  const handleGridPaste = useCallback(
    (event: ClipboardEvent<HTMLDivElement>) => {
      if (editingRef.current !== null || readOnly) return;
      const text = event.clipboardData?.getData("text/plain") ?? "";
      if (text.length === 0) return;
      event.preventDefault();
      mutations.pasteTsvText(text);
    },
    [mutations, readOnly],
  );

  const moveSelection = useCallback(
    (dRow: number, dCol: number, extend: boolean) => {
      setSelection((prev) => {
        const base = extend ? prev.focus : prev.anchor;
        const nextRow = dRow !== 0 ? stepVerticalRow(base.row, dRow) : base.row;
        const nextCol = clampCoord(
          base.row,
          base.col + dCol,
          dimensions.rowCount,
          dimensions.colCount,
        ).col;
        scrollCellIntoView(nextRow, nextCol);
        return extend
          ? { anchor: prev.anchor, focus: { row: nextRow, col: nextCol } }
          : singleCellSelection(nextRow, nextCol);
      });
    },
    [dimensions.colCount, dimensions.rowCount, scrollCellIntoView, stepVerticalRow],
  );

  const handleGridKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (editingRef.current !== null || activeSheet === undefined) return;
      if (onCommentKeyDown(event)) return;
      const mod = event.metaKey || event.ctrlKey;
      const lowerKey = event.key.toLowerCase();

      if (mod && !event.altKey) {
        if (lowerKey === "z" && !event.shiftKey) {
          event.preventDefault();
          mutations.handleUndo();
          return;
        }
        if ((lowerKey === "z" && event.shiftKey) || lowerKey === "y") {
          event.preventDefault();
          mutations.handleRedo();
          return;
        }
        if (lowerKey === "c" && !event.shiftKey) {
          // Prevent default so native `copy` does not double-fire alongside this shortcut.
          event.preventDefault();
          void copyToClipboard(
            serializeRangeToTsv(activeSheet, selection, "input", visibleRowSet),
            "Could not copy selected spreadsheet cells.",
          );
          return;
        }
        if (lowerKey === "x" && !event.shiftKey) {
          // Prevent default so native `cut` does not double-clear cells; wait for clipboard confirmation before clearing.
          event.preventDefault();
          const tsv = serializeRangeToTsv(activeSheet, selection, "input", visibleRowSet);
          void copyToClipboard(tsv, "Could not cut selected spreadsheet cells.").then((ok) => {
            if (ok && !readOnly) mutations.handleClearSelection();
          });
          return;
        }
        if (lowerKey === "v") {
          // Let native `paste` (`handleGridPaste`) handle clipboardData directly without
          // triggering clipboard-read permissions or double-pasting via Electron editMenu.
          return;
        }
        if (event.key === "Home") {
          event.preventDefault();
          const topRow = visibleRowOrder?.[0] ?? 1;
          scrollCellIntoView(topRow, 1);
          setSelection(singleCellSelection(topRow, 1));
        }
        return;
      }

      if (event.altKey) return;

      switch (event.key) {
        case "ArrowUp":
          event.preventDefault();
          return moveSelection(-1, 0, event.shiftKey);
        case "ArrowDown":
          event.preventDefault();
          return moveSelection(1, 0, event.shiftKey);
        case "ArrowLeft":
          event.preventDefault();
          return moveSelection(0, -1, event.shiftKey);
        case "ArrowRight":
          event.preventDefault();
          return moveSelection(0, 1, event.shiftKey);
        case "Tab":
          event.preventDefault();
          return moveSelection(0, event.shiftKey ? -1 : 1, false);
        case "Home":
          event.preventDefault();
          setSelection((prev) => {
            scrollCellIntoView(event.shiftKey ? prev.focus.row : prev.anchor.row, 1);
            return event.shiftKey
              ? { anchor: prev.anchor, focus: { row: prev.focus.row, col: 1 } }
              : singleCellSelection(prev.anchor.row, 1);
          });
          return;
        case "End":
          event.preventDefault();
          setSelection((prev) => {
            const endCol = Math.max(1, dimensions.maxPopulatedCol);
            scrollCellIntoView(event.shiftKey ? prev.focus.row : prev.anchor.row, endCol);
            return event.shiftKey
              ? { anchor: prev.anchor, focus: { row: prev.focus.row, col: endCol } }
              : singleCellSelection(prev.anchor.row, endCol);
          });
          return;
        case "PageUp":
          event.preventDefault();
          return moveSelection(-15, 0, event.shiftKey);
        case "PageDown":
          event.preventDefault();
          return moveSelection(15, 0, event.shiftKey);
        case "F2":
          event.preventDefault();
          return beginEdit(activeCoord.row, activeCoord.col, "cell");
        case "Enter":
          event.preventDefault();
          return readOnly
            ? moveSelection(event.shiftKey ? -1 : 1, 0, false)
            : beginEdit(activeCoord.row, activeCoord.col, "cell");
        case "Delete":
        case "Backspace":
          if (!readOnly) {
            event.preventDefault();
            mutations.handleClearSelection();
          }
          return;
        default:
          break;
      }

      if (!readOnly && (event.key === "Process" || event.keyCode === 229)) {
        beginEdit(activeCoord.row, activeCoord.col, "cell", "");
        return;
      }

      if (
        !readOnly &&
        !event.nativeEvent.isComposing &&
        event.key.length === 1 &&
        event.key >= " "
      ) {
        event.preventDefault();
        beginEdit(activeCoord.row, activeCoord.col, "cell", event.key);
      }
    },
    [
      activeCoord.col,
      activeCoord.row,
      activeSheet,
      beginEdit,
      dimensions.maxPopulatedCol,
      moveSelection,
      mutations,
      readOnly,
      scrollCellIntoView,
      selection,
      onCommentKeyDown,
      visibleRowOrder,
      visibleRowSet,
    ],
  );

  const handleCellEditorKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      const current = editingRef.current;
      if (current === null) return;
      if (isComposingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) {
        if (event.key === "Escape") event.stopPropagation();
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        commitActiveEdit(current, { dRow: event.shiftKey ? -1 : 1, dCol: 0 });
      } else if (event.key === "Tab") {
        event.preventDefault();
        event.stopPropagation();
        commitActiveEdit(current, { dRow: 0, dCol: event.shiftKey ? -1 : 1 });
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        cancelActiveEdit();
      }
    },
    [cancelActiveEdit, commitActiveEdit],
  );

  const handleFormulaKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (isComposingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) {
        if (event.key === "Escape") event.stopPropagation();
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        if (editingRef.current !== null) commitActiveEdit(editingRef.current);
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        cancelActiveEdit();
      }
    },
    [cancelActiveEdit, commitActiveEdit],
  );

  if (activeSheet === undefined) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-detail text-muted-foreground">
        This workbook contains no worksheets.
      </div>
    );
  }

  const formulaBarValue = editing !== null ? editing.draft : (activeCell?.input ?? "");

  const toggleFilter = () => setFilterOpen((prev) => !prev);
  const toolbarElement = (
    <StudioSheetsToolbar
      readOnly={readOnly}
      saving={mutations.saving}
      activeCell={activeCell}
      frozenRows={frozenRows}
      frozenCols={frozenCols}
      activeRow={activeCoord.row}
      activeCol={activeCoord.col}
      canUndo={mutations.canUndo}
      canRedo={mutations.canRedo}
      filterOpen={filterOpen}
      filterActive={activeFilter !== null}
      chartsOpen={chartsOpen}
      chartCount={workbook.charts.length}
      formulaErrorCount={workbook.evaluationSummary?.formulaErrorCount ?? 0}
      exporting={exporting}
      onUndo={mutations.handleUndo}
      onRedo={mutations.handleRedo}
      onApplyNumberFormat={mutations.handleApplyNumberFormat}
      onToggleBold={mutations.handleToggleBold}
      onToggleItalic={mutations.handleToggleItalic}
      onSetAlign={mutations.handleSetAlign}
      onSetTextColor={mutations.handleSetTextColor}
      onSetFillColor={mutations.handleSetFillColor}
      onSetFreeze={mutations.handleSetFreeze}
      onToggleFilter={toggleFilter}
      onToggleCharts={() => setChartsOpen((prev) => !prev)}
      onDownload={onExportSheet === undefined ? undefined : (format) => exportWithFlush(format)}
    />
  );

  const exportWithFlush = (format: "xlsx" | "csv"): void => {
    if (onExportSheet === undefined) return;
    void saveTyped().then((ok) => {
      if (ok) void onExportSheet(format, activeSheet.sheetId);
    });
  };

  return (
    <div
      data-testid="studio-sheets-viewer"
      aria-label={`${title ?? activeSheet.name} spreadsheet`}
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    >
      {mutations.conflict !== null ? (
        <StudioConflictBanner
          documentNoun="sheet"
          message={mutations.conflict.message}
          latestVersionNumber={mutations.conflict.latestVersion?.versionNumber}
          onReloadLatest={() => {
            setEditingSync(null);
            mutations.handleReloadLatest();
          }}
          onReapplyEdit={mutations.conflict.canReapply ? mutations.handleReapplyConflict : null}
          onDismiss={mutations.dismissConflict}
        />
      ) : null}

      {mutations.errorMessage !== null ? (
        <StudioErrorBanner
          documentNoun="sheet"
          message={mutations.errorMessage}
          onDismiss={mutations.dismissError}
        />
      ) : null}

      {renderToolbar === undefined
        ? toolbarElement
        : renderToolbar({
            toolbar: toolbarElement,
            filterOpen,
            filterActive: activeFilter !== null,
            onToggleFilter: toggleFilter,
            comment: sheetComments.action,
          })}

      <StudioSheetsFormulaBar
        inputRef={formulaInputRef}
        selectionLabel={selectionLabel}
        value={formulaBarValue}
        readOnly={readOnly}
        onFocus={() => {
          if (!readOnly && editingRef.current === null) {
            beginEdit(activeCoord.row, activeCoord.col, "formula-bar");
          }
        }}
        onChange={(nextVal) => {
          if (readOnly) return;
          const snap = mutations.getVersionSnapshot();
          setEditingSync((prev) =>
            prev !== null
              ? { ...prev, draft: nextVal, source: "formula-bar" }
              : {
                  sheetId: activeSheet.sheetId,
                  row: activeCoord.row,
                  col: activeCoord.col,
                  draft: nextVal,
                  source: "formula-bar",
                  baseVersionId: snap.versionId,
                  baseVersionNumber: snap.versionNumber,
                  filter: columnFilter,
                  filteredRows: visibleDataRows,
                },
          );
        }}
        onCompositionStart={() => {
          isComposingRef.current = true;
          draftBeforeComposingRef.current = editingRef.current?.draft ?? "";
        }}
        onCompositionEnd={(val) => {
          isComposingRef.current = false;
          setEditingSync((prev) => (prev !== null ? { ...prev, draft: val } : null));
        }}
        onKeyDown={handleFormulaKeyDown}
        onBlur={() => {
          const current = editingRef.current;
          if (!cancelOnBlurRef.current && current !== null && current.source === "formula-bar") {
            commitActiveEdit(current, undefined, false);
          }
        }}
      />

      {filterOpen || activeFilter !== null ? (
        <StudioSheetsFilterBar
          columnFilter={columnFilter}
          filterColCount={Math.max(dimensions.maxPopulatedCol, 10)}
          filterActive={activeFilter !== null}
          visibleDataRows={visibleDataRows}
          onChangeColumn={(col) => {
            setColumnFilter((prev) => ({ ...prev, col }));
            resetScrollTop();
          }}
          onChangeQuery={(query) => {
            setColumnFilter((prev) => ({ ...prev, query }));
            resetScrollTop();
          }}
          onClearAndClose={() => {
            setColumnFilter((prev) => ({ ...prev, query: "" }));
            setFilterOpen(false);
            resetScrollTop();
          }}
          onClear={() => {
            setColumnFilter((prev) => ({ ...prev, query: "" }));
            resetScrollTop();
          }}
        />
      ) : null}

      {chartsOpen ? (
        <StudioSheetsChartsPanel
          workbook={workbook}
          activeSheet={activeSheet}
          selection={selection}
          envelopeCharts={charts}
          readOnly={readOnly}
          changedChartIds={changes?.get(activeSheet.sheetId)?.chartIds}
          onUpsertChart={mutations.handleUpsertChart}
          onRemoveChart={mutations.handleRemoveChart}
          onClose={() => setChartsOpen(false)}
        />
      ) : null}

      <StudioSheetsGridTable
        scrollerRef={scrollerRef}
        cellEditorRef={cellEditorRef}
        activeSheet={activeSheet}
        readOnly={readOnly}
        dimensions={dimensions}
        frozenRows={frozenRows}
        frozenCols={frozenCols}
        visibleDataRows={visibleDataRows}
        colWindow={colWindow}
        colWidthOverrides={colWidthOverrides}
        scrollTop={scrollTop}
        viewportHeight={viewportHeight}
        activeCoord={activeCoord}
        normSelection={normSelection}
        editing={editing}
        onScroll={(top, left) => {
          setScrollTop(top);
          setScrollLeft(left);
        }}
        onGridKeyDown={handleGridKeyDown}
        onGridCopy={handleGridCopy}
        onGridCut={handleGridCut}
        onGridPaste={handleGridPaste}
        onSelectAll={() => {
          const startRow = visibleRowOrder?.[0] ?? 1;
          const endRow = visibleRowOrder?.at(-1) ?? Math.max(1, dimensions.maxPopulatedRow);
          setSelection({
            anchor: { row: startRow, col: 1 },
            focus: { row: endRow, col: Math.max(1, dimensions.maxPopulatedCol) },
          });
          scrollerRef.current?.focus();
        }}
        onSelectColumn={(col, shiftKey) => {
          const startRow = visibleRowOrder?.[0] ?? 1;
          const endRow = visibleRowOrder?.at(-1) ?? Math.max(1, dimensions.maxPopulatedRow);
          setSelection((prev) => ({
            anchor: { row: startRow, col: shiftKey ? prev.anchor.col : col },
            focus: { row: endRow, col },
          }));
          scrollerRef.current?.focus();
        }}
        onSelectRow={(sheetRow, shiftKey) => {
          const endCol = Math.max(1, dimensions.maxPopulatedCol);
          setSelection((prev) => ({
            anchor: { row: shiftKey ? prev.anchor.row : sheetRow, col: 1 },
            focus: { row: sheetRow, col: endCol },
          }));
          scrollerRef.current?.focus();
        }}
        onStartColumnResize={startColumnResize}
        onCellPointerDown={(event, sheetRow, col, isEditingThis) => {
          if (event.button !== 0) return;
          if (editingRef.current !== null && !isEditingThis) commitActiveEdit(editingRef.current);
          if (event.shiftKey) {
            setSelection((prev) => ({ anchor: prev.anchor, focus: { row: sheetRow, col } }));
          } else {
            draggingSelectionRef.current = true;
            setSelection(singleCellSelection(sheetRow, col));
          }
          if (!isEditingThis) scrollerRef.current?.focus();
        }}
        onCellPointerEnter={(sheetRow, col) => {
          if (draggingSelectionRef.current) {
            setSelection((prev) => ({ anchor: prev.anchor, focus: { row: sheetRow, col } }));
          }
        }}
        onCellDoubleClick={(sheetRow, col) => {
          setSelection(singleCellSelection(sheetRow, col));
          beginEdit(sheetRow, col, "cell");
        }}
        onCellEditorChange={(nextDraft) =>
          setEditingSync((prev) => (prev !== null ? { ...prev, draft: nextDraft } : null))
        }
        onCellEditorCompositionStart={() => {
          isComposingRef.current = true;
          draftBeforeComposingRef.current = editingRef.current?.draft ?? "";
        }}
        onCellEditorCompositionEnd={(nextDraft) => {
          isComposingRef.current = false;
          setEditingSync((prev) => (prev !== null ? { ...prev, draft: nextDraft } : null));
        }}
        collaborators={others.onSheet}
        commentMarks={sheetComments.marks}
        onSelectComment={sheetComments.onSelectComment}
        changedCells={changes?.get(activeSheet.sheetId)?.cells}
        onCellContextMenu={sheetComments.onCellContextMenu}
        onCellEditorKeyDown={handleCellEditorKeyDown}
        onCellEditorBlur={() => {
          const current = editingRef.current;
          if (!cancelOnBlurRef.current && current !== null && current.source === "cell") {
            commitActiveEdit(current, undefined, false);
          }
        }}
      />

      <StudioSheetsTabs
        sheets={workbook.sheets}
        activeSheetId={activeSheet.sheetId}
        readOnly={readOnly}
        onSelectSheet={(nextId) => {
          if (editingRef.current !== null) commitActiveEdit(editingRef.current);
          switchToSheet(nextId);
        }}
        onAddSheet={mutations.handleAddSheet}
        onRenameSheet={mutations.handleRenameSheet}
        onDeleteSheet={mutations.handleDeleteSheet}
        presence={others.bySheet}
        changes={changes}
        selectionStats={selectionStats}
      />
      {sheetComments.menuElement}
    </div>
  );
});
