import { assert, describe, it } from "@effect/vitest";
import {
  applyStudioSheetPatchOps,
  colIndexToLetters,
  colLettersToIndex,
  createDefaultStudioSheetsWorkbook,
  expandA1Range,
  formatA1Ref,
  isSafeSheetId,
  isValidNamedRangeName,
  isValidSheetName,
  parseA1Range,
  parseA1Ref,
  refreshWorkbookChartSpecs,
  resolveStudioSheetChartSpec,
  studioMaxSheetFormulaLength,
  studioMaxSheetRows,
  type StudioSheetsWorkbook,
  validateStudioSheetsWorkbook,
} from "../src/studioSheets.ts";
import { studioFileKindForPath } from "../src/studioFileUrls.ts";

describe("Native Sheets pure IR, A1 coordinates, validator, and patch ops (#388)", () => {
  it("converts A1 coordinates and expands bounded ranges deterministically", () => {
    assert.strictEqual(colIndexToLetters(1), "A");
    assert.strictEqual(colIndexToLetters(26), "Z");
    assert.strictEqual(colIndexToLetters(27), "AA");
    assert.strictEqual(colIndexToLetters(52), "AZ");
    assert.strictEqual(colIndexToLetters(512), "SR");
    assert.throws(() => colIndexToLetters(0));
    assert.throws(() => colIndexToLetters(513));

    assert.strictEqual(colLettersToIndex("A"), 1);
    assert.strictEqual(colLettersToIndex("g"), 7);
    assert.strictEqual(colLettersToIndex("AA"), 27);
    assert.strictEqual(colLettersToIndex("SR"), 512);
    assert.isNull(colLettersToIndex("SS"));
    assert.isNull(colLettersToIndex("1A"));

    assert.deepStrictEqual(parseA1Ref("$g$5"), { row: 5, col: 7, canonical: "G5" });
    assert.strictEqual(formatA1Ref(5, 7), "G5");
    assert.isNull(parseA1Ref("A0"));
    assert.isNull(parseA1Ref(`A${studioMaxSheetRows + 1}`));
    assert.isNull(parseA1Ref("ZZZ1"));

    assert.deepStrictEqual(parseA1Range("C3:A1"), {
      startRow: 1,
      startCol: 1,
      endRow: 3,
      endCol: 3,
      canonical: "A1:C3",
    });
    assert.deepStrictEqual(expandA1Range("B1:D2"), ["B1", "C1", "D1", "B2", "C2", "D2"]);
    assert.isNull(expandA1Range("A1:Z500", 100));
  });

  it("validates Excel sheet names, safe sheet IDs, named ranges, and file kind classification", () => {
    assert.isTrue(isValidSheetName("Summary"));
    assert.isTrue(isValidSheetName("Cash Flow"));
    assert.isTrue(isValidSheetName("Q1-2026_Model"));
    assert.isFalse(isValidSheetName(""));
    assert.isFalse(isValidSheetName("   "));
    assert.isFalse(isValidSheetName("a".repeat(32)));
    assert.isFalse(isValidSheetName("'LeadingQuote"));
    assert.isFalse(isValidSheetName("TrailingQuote'"));
    for (const badChar of [":", "\\", "/", "?", "*", "[", "]"]) {
      assert.isFalse(isValidSheetName(`Bad${badChar}Name`), `expected "${badChar}" rejected`);
    }
    assert.isFalse(isValidSheetName("__proto__"));

    assert.isTrue(isSafeSheetId("sheet-hiring"));
    assert.isFalse(isSafeSheetId("__proto__"));
    assert.isFalse(isSafeSheetId("../escape"));

    assert.isTrue(isValidNamedRangeName("Tax_Rate"));
    assert.isFalse(isValidNamedRangeName("G5"));
    assert.isFalse(isValidNamedRangeName("1Bad"));

    assert.strictEqual(studioFileKindForPath("financial-model.sheets.json"), "spreadsheet");
    assert.strictEqual(studioFileKindForPath("board-deck.slides.json"), "presentation");
  });

  it("strictly validates workbooks and rejects prototype pollution, bad colors, duplicates, and unknown chart sheets", () => {
    const valid = validateStudioSheetsWorkbook(createDefaultStudioSheetsWorkbook("Model"));
    assert.isTrue(valid.ok);

    // Prototype pollution in JSON-parsed cells object
    const polluted: unknown = JSON.parse(
      '{"schemaVersion":1,"sheets":[{"sheetId":"s1","name":"Sheet1","index":0,"cells":{"__proto__":{"input":"1"}}}],"charts":[]}',
    );
    const pollutedRes = validateStudioSheetsWorkbook(polluted);
    assert.isFalse(pollutedRes.ok);

    // Duplicate case-insensitive sheet names
    const dupNames = validateStudioSheetsWorkbook({
      schemaVersion: 1,
      sheets: [
        { sheetId: "s1", name: "Revenue", index: 0, cells: {} },
        { sheetId: "s2", name: "revenue", index: 1, cells: {} },
      ],
      charts: [],
    });
    assert.isFalse(dupNames.ok);

    // Duplicate sheetId
    const dupIds = validateStudioSheetsWorkbook({
      schemaVersion: 1,
      sheets: [
        { sheetId: "s1", name: "A", index: 0, cells: {} },
        { sheetId: "s1", name: "B", index: 1, cells: {} },
      ],
      charts: [],
    });
    assert.isFalse(dupIds.ok);

    // Invalid hex color, formula > limit, unknown chart sheetId, invalid base64
    const badDetails = validateStudioSheetsWorkbook({
      schemaVersion: 1,
      sheets: [
        {
          sheetId: "s1",
          name: "Sheet1",
          index: 0,
          cells: {
            A1: { input: `=${"1+".repeat(studioMaxSheetFormulaLength)}1` },
            A2: { input: "1", style: { bgColor: "red" } },
          },
        },
      ],
      charts: [
        {
          id: "c1",
          sheetId: "missing-sheet",
          kind: "line",
          categoriesRange: "A1:B1",
          seriesRanges: [{ id: "s1", name: "Rev", range: "A2:B2" }],
        },
      ],
      ironCalcSnapshotBase64: "not-valid-b64!!",
    });
    assert.isFalse(badDetails.ok);
    if (!badDetails.ok) {
      assert.isTrue(badDetails.issues.some((i) => i.code === "limit_exceeded"));
      assert.isTrue(badDetails.issues.some((i) => i.path.includes("bgColor")));
      assert.isTrue(badDetails.issues.some((i) => i.path.includes("sheetId")));
      assert.isTrue(badDetails.issues.some((i) => i.path.includes("ironCalcSnapshotBase64")));
    }
  });

  it("applies targeted sheet patch ops and resolves live chart specs across sheet rename & reorder via stable sheetId", () => {
    const base: StudioSheetsWorkbook = {
      schemaVersion: 1,
      sheets: [
        {
          sheetId: "sh-summary",
          name: "Summary",
          index: 0,
          cells: {
            A1: { input: "Month", value: "Month", formatted: "Month" },
            B1: { input: "Jan", value: "Jan", formatted: "Jan" },
            C1: { input: "Feb", value: "Feb", formatted: "Feb" },
            B2: { input: "100", value: 100, formatted: "$100" },
            C2: { input: "150", value: 150, formatted: "$150" },
          },
        },
        {
          sheetId: "sh-hiring",
          name: "Hiring",
          index: 1,
          cells: { G5: { input: "0", value: 0, formatted: "0" } },
        },
      ],
      charts: [
        {
          id: "rev-chart",
          sheetId: "sh-summary",
          kind: "column",
          title: "Monthly Revenue",
          categoriesRange: "B1:C1",
          seriesRanges: [{ id: "rev", name: "Revenue", range: "B2:C2", color: "#5b6b8c" }],
        },
      ],
    };

    // Fast-path cell delta patch (no structural change)
    const cellPatch = applyStudioSheetPatchOps(base, [
      { op: "set_cells", sheetId: "sh-hiring", cells: { G5: { input: "3" } } },
    ]);
    assert.isTrue(cellPatch.ok);
    if (!cellPatch.ok) return;
    assert.isFalse(cellPatch.structuralChange);
    assert.strictEqual(cellPatch.cellDeltas.length, 1);
    assert.strictEqual(cellPatch.workbook.sheets[1]!.cells.G5!.input, "3");

    // Rename & reorder sheets — chart binding MUST remain intact via stable sheetId!
    const structural = applyStudioSheetPatchOps(base, [
      { op: "rename_sheet", sheetId: "sh-summary", name: "Exec Summary" },
      { op: "reorder_sheets", sheetIds: ["sh-hiring", "sh-summary"] },
      { op: "set_freeze", sheetId: "sh-summary", frozenRows: 1, frozenCols: 1 },
      { op: "set_column_width", sheetId: "sh-summary", column: "B", width: 140 },
    ]);
    assert.isTrue(structural.ok);
    if (!structural.ok) return;
    assert.isTrue(structural.structuralChange);
    assert.strictEqual(structural.workbook.sheets[0]!.sheetId, "sh-hiring");
    assert.strictEqual(structural.workbook.sheets[1]!.sheetId, "sh-summary");
    assert.strictEqual(structural.workbook.sheets[1]!.name, "Exec Summary");
    assert.strictEqual(structural.workbook.sheets[1]!.frozenRows, 1);
    assert.strictEqual(structural.workbook.sheets[1]!.columnWidths?.["2"], 140);

    const refreshed = refreshWorkbookChartSpecs(structural.workbook);
    const chartSpec = resolveStudioSheetChartSpec(refreshed, refreshed.charts[0]!);
    assert.isNotNull(chartSpec);
    assert.deepStrictEqual(chartSpec?.categories, ["Jan", "Feb"]);
    assert.deepStrictEqual(chartSpec?.series[0]?.values, [100, 150]);

    // Deleting last remaining sheet is refused
    const oneSheet = createDefaultStudioSheetsWorkbook();
    const deleteLast = applyStudioSheetPatchOps(oneSheet, [
      { op: "delete_sheet", sheetId: "sheet-1" },
    ]);
    assert.isFalse(deleteLast.ok);
  });
});
