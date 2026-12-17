import type { StudioSheetDefinition, StudioSheetsWorkbook } from "@zeke/shared/studioSheets";
import { describe, expect, it } from "vitest";
import {
  buildCellPatchesUndoEntry,
  buildChartRemoveUndoEntry,
  buildChartUpsertUndoEntry,
  buildClearSelectionUndoEntry,
  buildColumnWidthUndoEntry,
  buildFreezeUndoEntry,
  buildPasteCellsMap,
  buildSheetRenameUndoEntry,
  computeColumnWindow,
  computeSelectionStats,
  computeVisibleDataRows,
  inferChartBindingFromSelection,
  mergeCellStyle,
  normalizeSelectionRange,
  parseTsvClipboard,
  rowAtVisibleIndex,
  selectionToA1,
  serializeRangeToTsv,
  singleCellSelection,
  visibleIndexOfRow,
} from "../src/renderer/lib/studioSheetsGridModel.ts";

const sampleSheet: StudioSheetDefinition = {
  sheetId: "sheet-1",
  name: "Revenue",
  index: 0,
  frozenRows: 1,
  frozenCols: 1,
  columnWidths: { "1": 140, "2": 120 },
  cells: {
    A1: { input: "Quarter", value: "Quarter", formatted: "Quarter", style: { bold: true } },
    B1: { input: "Amount", value: "Amount", formatted: "Amount", style: { bold: true } },
    A2: { input: "Q1", value: "Q1", formatted: "Q1" },
    B2: { input: "100", value: 100, formatted: "$100", numberFormat: "$#,##0" },
    A3: { input: "Q2", value: "Q2", formatted: "Q2" },
    B3: { input: "250", value: 250, formatted: "$250", numberFormat: "$#,##0" },
    A4: { input: "Q3", value: "Q3", formatted: "Q3" },
    B4: { input: "=B2+B3", value: 350, formatted: "$350", numberFormat: "$#,##0" },
  },
};

const sampleWorkbook: StudioSheetsWorkbook = {
  schemaVersion: 1,
  sheets: [sampleSheet],
  charts: [
    {
      id: "chart-1",
      sheetId: "sheet-1",
      kind: "column",
      title: "Revenue",
      categoriesRange: "A2:A4",
      seriesRanges: [{ id: "s1", name: "Amount", range: "B2:B4" }],
    },
  ],
};

describe("studioSheetsGridModel", () => {
  it("normalizes inverted rectangular selections and computes stats", () => {
    const inverted = { anchor: { row: 4, col: 2 }, focus: { row: 2, col: 1 } };
    expect(normalizeSelectionRange(inverted)).toEqual({
      startRow: 2,
      endRow: 4,
      startCol: 1,
      endCol: 2,
    });
    expect(selectionToA1(inverted)).toBe("A2:B4");
    expect(selectionToA1(singleCellSelection(3, 2))).toBe("B3");

    const stats = computeSelectionStats(sampleSheet, inverted);
    expect(stats.count).toBe(6);
    expect(stats.numericCount).toBe(3);
    expect(stats.sum).toBe(700);
    expect(stats.average).toBeCloseTo(700 / 3, 6);
  });

  it("serializes and parses RFC-4180 TSV ranges including CRLF and quoted cells", () => {
    const tsv = serializeRangeToTsv(
      sampleSheet,
      { anchor: { row: 2, col: 1 }, focus: { row: 4, col: 2 } },
      "input",
    );
    expect(tsv).toBe("Q1\t100\nQ2\t250\nQ3\t=B2+B3");

    const parsed = parseTsvClipboard('Alpha\t"Has\ttab"\r\n"Line1\nLine2"\t"Quoted ""ok"""\r\n');
    expect(parsed).toEqual([
      ["Alpha", "Has\ttab"],
      ["Line1\nLine2", 'Quoted "ok"'],
    ]);

    const paste = buildPasteCellsMap({ row: 2, col: 2 }, parsed);
    expect(paste.truncated).toBe(false);
    expect(paste.cellCount).toBe(4);
    expect(paste.endRow).toBe(3);
    expect(paste.endCol).toBe(3);
    expect(paste.cells).toEqual({
      B2: { input: "Alpha" },
      C2: { input: "Has\ttab" },
      B3: { input: "Line1\nLine2" },
      C3: { input: 'Quoted "ok"' },
    });
  });

  it("filters data rows below frozenRows while preserving true 1-based A1 row numbers", () => {
    const unfiltered = computeVisibleDataRows(sampleSheet, 50, 1, 4, null);
    expect(unfiltered.filtered).toBe(false);
    expect(unfiltered.visibleCount).toBe(49);
    expect(rowAtVisibleIndex(unfiltered, 0)).toBe(2);
    expect(visibleIndexOfRow(unfiltered, 4)).toBe(2);

    const filtered = computeVisibleDataRows(sampleSheet, 50, 1, 4, { col: 1, query: "q3" });
    expect(filtered.filtered).toBe(true);
    expect(filtered.totalDataRows).toBe(3);
    expect(filtered.visibleCount).toBe(1);
    expect(filtered.matchedRows).toEqual([4]);
    expect(rowAtVisibleIndex(filtered, 0)).toBe(4);
    expect(visibleIndexOfRow(filtered, 4)).toBe(0);
    expect(visibleIndexOfRow(filtered, 2)).toBe(-1);
  });

  it("windows wide sheets horizontally with frozen column offsets and spacers", () => {
    const windowAtStart = computeColumnWindow({
      sheet: sampleSheet,
      colCount: 200,
      frozenCols: 1,
      scrollLeft: 0,
      viewportWidth: 640,
      overscanCols: 2,
    });
    expect(windowAtStart.frozenOffsets[1]).toBe(52);
    expect(windowAtStart.startScrollCol).toBe(2);
    expect(windowAtStart.endScrollCol).toBeLessThan(20);
    expect(windowAtStart.leftSpacerWidth).toBe(0);
    expect(windowAtStart.rightSpacerWidth).toBeGreaterThan(10_000);

    const windowScrolled = computeColumnWindow({
      sheet: sampleSheet,
      colCount: 200,
      frozenCols: 1,
      scrollLeft: 5_000,
      viewportWidth: 640,
      overscanCols: 2,
    });
    expect(windowScrolled.startScrollCol).toBeGreaterThan(30);
    expect(windowScrolled.leftSpacerWidth).toBeGreaterThan(3_000);
    expect(windowScrolled.endScrollCol - windowScrolled.startScrollCol).toBeLessThan(20);
  });

  it("builds exact inverse undo/redo operations for cells, freeze, widths, charts, and sheet rename", () => {
    const cellEntry = buildCellPatchesUndoEntry(sampleSheet, "Edit B2 and C2", {
      B2: { input: "999" },
      C2: { input: "New" },
    });
    expect(cellEntry.undoOps).toEqual([
      {
        op: "set_cells",
        sheetId: "sheet-1",
        cells: {
          B2: { input: "100", numberFormat: "$#,##0", style: null },
          C2: null,
        },
      },
    ]);

    const clearEntry = buildClearSelectionUndoEntry(sampleSheet, singleCellSelection(2, 2));
    expect(clearEntry?.redoOps).toEqual([
      { op: "set_cells", sheetId: "sheet-1", cells: { B2: { input: "" } } },
    ]);

    const freezeEntry = buildFreezeUndoEntry(sampleSheet, 2, 0);
    expect(freezeEntry.undoOps).toEqual([
      { op: "set_freeze", sheetId: "sheet-1", frozenRows: 1, frozenCols: 1 },
    ]);

    const widthEntry = buildColumnWidthUndoEntry(sampleSheet, 2, 180);
    expect(widthEntry.undoOps).toEqual([
      { op: "set_column_width", sheetId: "sheet-1", column: 2, width: 120 },
    ]);

    const chartAdd = buildChartUpsertUndoEntry(sampleWorkbook, {
      id: "chart-2",
      sheetId: "sheet-1",
      kind: "line",
      categoriesRange: "A2:A4",
      seriesRanges: [{ id: "s1", name: "Amount", range: "B2:B4" }],
    });
    expect(chartAdd.undoOps).toEqual([{ op: "remove_sheet_chart", chartId: "chart-2" }]);

    const chartDel = buildChartRemoveUndoEntry(sampleWorkbook, "chart-1");
    expect(chartDel?.undoOps).toEqual([
      { op: "upsert_sheet_chart", chart: sampleWorkbook.charts[0] },
    ]);

    const renameEntry = buildSheetRenameUndoEntry(sampleSheet, "Sales");
    expect(renameEntry.undoOps).toEqual([
      { op: "rename_sheet", sheetId: "sheet-1", name: "Revenue" },
    ]);
  });

  it("merges cell styles cleanly and infers chart bindings from multi-column selections", () => {
    expect(mergeCellStyle({ bold: true }, { bold: false })).toBeNull();
    expect(mergeCellStyle({ bold: true }, { italic: true, align: "right" })).toEqual({
      bold: true,
      italic: true,
      align: "right",
    });

    const inferred = inferChartBindingFromSelection(
      sampleSheet,
      { anchor: { row: 1, col: 1 }, focus: { row: 4, col: 2 } },
      sampleWorkbook.charts,
    );
    expect(inferred.id).toBe("chart-2");
    expect(inferred.categoriesRange).toBe("A2:A4");
    expect(inferred.seriesRanges).toEqual([{ id: "series-1", name: "Amount", range: "B2:B4" }]);
  });
});
