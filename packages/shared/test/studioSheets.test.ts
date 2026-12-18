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
  rewriteSheetReferencesInFormula,
  studioMaxLongFormulaTotalLength,
  studioMaxRenamedFormulaLength,
  studioMaxSheetFormulaLength,
  studioMaxSheetRows,
  type StudioSheetsFormulaPlace,
  type StudioSheetsLongFormulas,
  type StudioSheetsWorkbook,
  validateStudioSheetsWorkbook,
} from "../src/studioSheets.ts";
import { invalidateDeletedSheetReferencesInFormula } from "../src/studioSheetsPatch.ts";
import { isSheetsWorkerRequest, isSheetsWorkerResponse } from "../src/StudioSheetsProtocol.ts";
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

  it("rewrites sheet references on rename_sheet and validates worker protocol schemas", () => {
    assert.strictEqual(
      rewriteSheetReferencesInFormula("=Hiring!G5*15000", "Hiring", "Team"),
      "=Team!G5*15000",
    );
    assert.strictEqual(
      rewriteSheetReferencesInFormula('=Hiring!G5+MyHiring!G5+"Hiring!G5"', "Hiring", "Team Plan"),
      "='Team Plan'!G5+MyHiring!G5+\"Hiring!G5\"",
    );
    assert.strictEqual(
      rewriteSheetReferencesInFormula("='Q1''s Plan'!A1+SUM(Hiring:Infra!B2)", "Q1's Plan", "Q1"),
      "='Q1'!A1+SUM(Hiring:Infra!B2)",
    );
    assert.strictEqual(
      rewriteSheetReferencesInFormula("=SUM(Hiring:Infra!B2)", "Hiring", "Team Plan"),
      "=SUM('Team Plan:Infra'!B2)",
    );
    assert.strictEqual(
      rewriteSheetReferencesInFormula("=[Book.xlsx]Hiring!A1", "Hiring", "Team"),
      "=[Book.xlsx]Hiring!A1",
    );
    assert.strictEqual(
      rewriteSheetReferencesInFormula("='[Book.xlsx]Other:Hiring'!A1", "Hiring", "Team Plan"),
      "='[Book.xlsx]Other:Hiring'!A1",
    );
    assert.strictEqual(
      rewriteSheetReferencesInFormula("=[Book.xlsx]Other:Hiring!A1", "Hiring", "Team Plan"),
      "=[Book.xlsx]Other:Hiring!A1",
    );
    assert.strictEqual(
      rewriteSheetReferencesInFormula("=SUM(Hiring!A1:Hiring!B2)", "Hiring", "Team Plan"),
      "=SUM('Team Plan'!A1:'Team Plan'!B2)",
    );
    assert.strictEqual(
      rewriteSheetReferencesInFormula("=SUM(Hiring!$A$1:Hiring!$B$2)", "Hiring", "Team Plan"),
      "=SUM('Team Plan'!$A$1:'Team Plan'!$B$2)",
    );
    assert.strictEqual(
      rewriteSheetReferencesInFormula("=SUM(A1:Hiring!B2)", "Hiring", "Team Plan"),
      "=SUM(A1:'Team Plan'!B2)",
    );

    // Formula length overflow during sheet rename fails cleanly with limit_exceeded
    const longFormula = `=${"A!A1+".repeat(1638)}0`;
    const overflowWb: StudioSheetsWorkbook = {
      schemaVersion: 1,
      sheets: [
        { sheetId: "sh-a", name: "A", index: 0, cells: { A1: { input: "1" } } },
        { sheetId: "sh-b", name: "B", index: 1, cells: { A1: { input: longFormula } } },
      ],
      charts: [],
    };
    const overflowRes = applyStudioSheetPatchOps(overflowWb, [
      { op: "rename_sheet", sheetId: "sh-a", name: "Much Longer Sheet Name" },
    ]);
    assert.isFalse(overflowRes.ok);
    if (!overflowRes.ok) {
      assert.strictEqual(overflowRes.code, "limit_exceeded");
    }

    const wb: StudioSheetsWorkbook = {
      schemaVersion: 1,
      sheets: [
        { sheetId: "sh-hiring", name: "Hiring", index: 0, cells: { G5: { input: "3" } } },
        {
          sheetId: "sh-model",
          name: "Model",
          index: 1,
          cells: { A1: { input: "=Hiring!G5*15000" }, A2: { input: "Hiring!G5" } },
        },
      ],
      namedRanges: [{ name: "Headcount", formula: "=Hiring!$G$5" }],
      charts: [],
    };
    const renamed = applyStudioSheetPatchOps(wb, [
      { op: "rename_sheet", sheetId: "sh-hiring", name: "Team Plan" },
    ]);
    assert.isTrue(renamed.ok);
    if (!renamed.ok) return;
    assert.strictEqual(renamed.workbook.sheets[1]!.cells.A1!.input, "='Team Plan'!G5*15000");
    assert.strictEqual(renamed.workbook.sheets[1]!.cells.A2!.input, "Hiring!G5");
    assert.strictEqual(renamed.workbook.namedRanges?.[0]?.formula, "='Team Plan'!$G$5");

    // Effect Schema worker wire protocol checks
    assert.isTrue(isSheetsWorkerRequest({ id: 1, op: "ping" }));
    assert.isTrue(isSheetsWorkerRequest({ id: 2, op: "evaluate_workbook", workbook: wb }));
    assert.isFalse(isSheetsWorkerRequest({ id: -1, op: "ping" }));
    assert.isFalse(isSheetsWorkerRequest({ id: 2, op: "evaluate_workbook", workbook: null }));
    assert.isTrue(isSheetsWorkerResponse({ id: 1, ok: true, op: "ping", wasmReady: true }));
    assert.isTrue(
      isSheetsWorkerResponse({ id: 2, ok: false, code: "evaluation_failed", message: "boom" }),
    );
    assert.isFalse(
      isSheetsWorkerResponse({ id: 2, ok: false, code: "unknown_code", message: "boom" }),
    );
  });
});

const sheetWith = (index: number, cells: Record<string, { input: string }> = {}) => ({
  sheetId: `s-${index}`,
  name: `Sheet${index}`,
  index,
  cells,
});
const workbookWith = (
  sheets: ReadonlyArray<ReturnType<typeof sheetWith>>,
  namedRanges?: ReadonlyArray<{ name: string; formula: string }>,
) => ({
  schemaVersion: 1,
  sheets,
  ...(namedRanges !== undefined ? { namedRanges } : {}),
  charts: [],
});
const long = `=${"1+".repeat(studioMaxSheetFormulaLength)}1`;
const asking = () => {
  const asked: Array<{
    text: string;
    sheetNames: ReadonlyArray<string>;
    place: StudioSheetsFormulaPlace;
  }> = [];
  const longFormulas: StudioSheetsLongFormulas = {
    fits: (text, sheetNames, place) => {
      asked.push({ text, sheetNames, place });
      return true;
    },
  };
  return { asked, longFormulas };
};

describe("A workbook's formulas past the length limit (longFormulas)", () => {
  it("lets through only what the caller allows, given the sheet names and where it sits", () => {
    const workbook = workbookWith(
      [sheetWith(0, { A1: { input: long } }), sheetWith(1)],
      [{ name: "Long", formula: long.slice(1) }],
    );
    assert.isFalse(validateStudioSheetsWorkbook(workbook).ok);
    const { asked, longFormulas } = asking();
    const valid = validateStudioSheetsWorkbook(workbook, { longFormulas });
    assert.isTrue(valid.ok);
    if (valid.ok) assert.strictEqual(valid.value.sheets[0]?.cells["A1"]?.input, long);
    assert.deepStrictEqual(
      asked.map(({ sheetNames, place }) => ({ sheetNames, place })),
      [
        { sheetNames: ["Sheet0", "Sheet1"], place: "cellInput" },
        { sheetNames: ["Sheet0", "Sheet1"], place: "namedRange" },
      ],
    );
  });

  it("never asks about a workbook past the sheet limit, and refuses it at once", () => {
    const { asked, longFormulas } = asking();
    const sheets = Array.from({ length: 5_000 }, (_, index) =>
      sheetWith(index, { A1: { input: long } }),
    );
    assert.isFalse(validateStudioSheetsWorkbook(workbookWith(sheets), { longFormulas }).ok);
    assert.strictEqual(asked.length, 0);
  });

  it("never asks about text longer than any rename makes, or past the workbook's total", () => {
    const { asked, longFormulas } = asking();
    const tooLong = `=${"1".repeat(studioMaxRenamedFormulaLength)}`;
    assert.isFalse(
      validateStudioSheetsWorkbook(workbookWith([sheetWith(0, { A1: { input: tooLong } })]), {
        longFormulas,
      }).ok,
    );
    assert.strictEqual(asked.length, 0);

    const longest = `=${"1".repeat(studioMaxRenamedFormulaLength - 1)}`;
    const fitting = Math.floor(studioMaxLongFormulaTotalLength / longest.length);
    const cells = Object.fromEntries(
      Array.from({ length: fitting + 1 }, (_, row) => [`A${row + 1}`, { input: longest }]),
    );
    assert.isFalse(
      validateStudioSheetsWorkbook(workbookWith([sheetWith(0, cells)]), { longFormulas }).ok,
    );
    assert.strictEqual(asked.length, fitting);
  });
});

describe("Sheet references in quote-heavy formulas", () => {
  it("copy a quote that never closes as it is, and still rename after a closed one", () => {
    assert.strictEqual(
      rewriteSheetReferencesInFormula("=A!A1&'B!A1", "A", "Team Plan"),
      "='Team Plan'!A1&'B!A1",
    );
    assert.strictEqual(
      rewriteSheetReferencesInFormula("=A1&'text'&A!A1", "A", "Team Plan"),
      "=A1&'text'&'Team Plan'!A1",
    );
    assert.strictEqual(
      invalidateDeletedSheetReferencesInFormula("=A1&'x'&A!A1", "A"),
      "=A1&'x'&#REF!",
    );
  });

  it("take time linear in the formula's length", () => {
    const quotes = "''x".repeat(studioMaxRenamedFormulaLength / 3);
    for (const formula of [`=${quotes}A!A1`, `='${quotes}'B${quotes}`]) {
      const started = performance.now();
      rewriteSheetReferencesInFormula(formula, "A", "Team Plan");
      invalidateDeletedSheetReferencesInFormula(formula, "A");
      // Quadratic scanning takes minutes here; a generous bound keeps a slow machine green.
      assert.isBelow(performance.now() - started, 2_000);
    }
  });
});
