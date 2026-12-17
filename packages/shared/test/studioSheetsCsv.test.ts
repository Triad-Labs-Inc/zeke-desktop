import { describe, expect, it } from "vitest";
import {
  csvToStudioSheetsWorkbook,
  parseCsvText,
  sanitizeCsvSheetName,
  serializeStudioSheetToCsv,
} from "../src/studioSheetsCsv.ts";
import type { StudioSheetsWorkbook } from "../src/studioSheetsTypes.ts";

describe("Studio Sheets RFC-4180 CSV parser, importer, and serializer", () => {
  it("parses UTF-8 BOM, CRLF/LF/CR line endings, quoted commas/newlines, escaped quotes, and ragged rows", () => {
    const raw =
      '\uFEFF"Item","Notes","Amount"\r\n' +
      'Widget,"Line 1\nLine 2, ""quoted""",1250.5\n' +
      "ShortRow,OnlyTwo\r" +
      "Trailing,Row,42";

    const parsed = parseCsvText(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.rowCount).toBe(4);
    expect(parsed.colCount).toBe(3);
    expect(parsed.rows).toEqual([
      ["Item", "Notes", "Amount"],
      ["Widget", 'Line 1\nLine 2, "quoted"', "1250.5"],
      ["ShortRow", "OnlyTwo"],
      ["Trailing", "Row", "42"],
    ]);
  });

  it("rejects unclosed quotes and enforces row/column/cell/length limits cleanly", () => {
    const unclosed = parseCsvText('A,B\n1,"unterminated');
    expect(unclosed).toMatchObject({ ok: false, code: "invalid_payload" });

    const tooManyCols = parseCsvText("a,b,c,d", { maxCols: 3 });
    expect(tooManyCols).toMatchObject({ ok: false, code: "limit_exceeded" });

    const tooManyRows = parseCsvText("a\nb\nc", { maxRows: 2 });
    expect(tooManyRows).toMatchObject({ ok: false, code: "limit_exceeded" });

    const tooManyCells = parseCsvText("a,b\nc,d", { maxCells: 3 });
    expect(tooManyCells).toMatchObject({ ok: false, code: "limit_exceeded" });

    const tooLongCell = parseCsvText("abcdef", { maxCellLength: 4 });
    expect(tooLongCell).toMatchObject({ ok: false, code: "limit_exceeded" });
  });

  it("neutralizes leading '=', '+', '-', and '@' formula-like CSV cells as literal text while keeping signed numbers numeric", () => {
    const csv = [
      "Code,EqFormula,PlusFormula,MinusFormula,Phone,AtFormula,SignedNeg,SignedPos,QuotedApostrophe,Amount",
      "00123,=SUM(A1:A2),+SUM(1;2),-1+2,+1-800-555-0199,@SUM(1;2),-42.5,+100,'hello,1250.5",
    ].join("\r\n");

    const imported = csvToStudioSheetsWorkbook(csv, { sheetName: "Q4: Budget / Raw?" });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;

    const sheet = imported.workbook.sheets[0]!;
    expect(sheet.name).toBe("Q4 Budget Raw");
    expect(sheet.cells.A2?.input).toBe("'00123");
    expect(sheet.cells.B2?.input).toBe("'=SUM(A1:A2)");
    expect(sheet.cells.C2?.input).toBe("'+SUM(1;2)");
    expect(sheet.cells.D2?.input).toBe("'-1+2");
    expect(sheet.cells.E2?.input).toBe("'+1-800-555-0199");
    expect(sheet.cells.F2?.input).toBe("'@SUM(1;2)");
    expect(sheet.cells.G2?.input).toBe("-42.5");
    expect(sheet.cells.H2?.input).toBe("+100");
    expect(sheet.cells.I2?.input).toBe("''hello");
    expect(sheet.cells.J2?.input).toBe("1250.5");

    expect(
      imported.warnings.some((w) => w.includes("original .csv file is preserved untouched")),
    ).toBe(true);
    expect(
      imported.warnings.some(
        (w) => w.includes("5 cells with a formula prefix as literal text") && w.includes("B2"),
      ),
    ).toBe(true);
  });

  it("neutralizes formula-injection strings on CSV export (CWE-1236) while preserving negative numbers and enforcing sparse-grid byte caps", () => {
    const workbook: StudioSheetsWorkbook = {
      schemaVersion: 1,
      sheets: [
        {
          sheetId: "sheet-1",
          name: "ExportSafety",
          index: 0,
          cells: {
            A1: {
              input: "'=cmd|' /C calc'!A0",
              value: "=cmd|' /C calc'!A0",
              formatted: "=cmd|' /C calc'!A0",
            },
            B1: { input: "'+SUM(1,2)", value: "+SUM(1,2)", formatted: "+SUM(1,2)" },
            C1: { input: "-1234.5", value: -1234.5, formatted: "-$1,234.50" },
            D1: {
              input: "1",
              value: 1,
              numberFormat: "\"=cmd|' /C calc'!A0\"0",
              formatted: "=cmd|' /C calc'!A01",
            },
          },
        },
      ],
      charts: [],
    };
    const exported = serializeStudioSheetToCsv(workbook);
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;
    expect(exported.csv).toBe(
      "'=cmd|' /C calc'!A0,\"'+SUM(1,2)\",\"-$1,234.50\",'=cmd|' /C calc'!A01",
    );
    expect(exported.warnings.some((w) => w.includes("Prefixed 3 text cells"))).toBe(true);

    // Sparse 50,000 x 512 sheet must fast-fail under the CSV export byte cap instead of stalling.
    const sparseWb: StudioSheetsWorkbook = {
      schemaVersion: 1,
      sheets: [
        {
          sheetId: "sheet-1",
          name: "Sparse",
          index: 0,
          cells: { SR50000: { input: "x", value: "x", formatted: "x" } },
        },
      ],
      charts: [],
    };
    const t0 = performance.now();
    const sparseRes = serializeStudioSheetToCsv(sparseWb);
    const elapsedMs = performance.now() - t0;
    expect(sparseRes).toMatchObject({ ok: false, code: "limit_exceeded" });
    expect(elapsedMs).toBeLessThan(200);
  });

  it("serializes a selected worksheet to RFC-4180 CSV and explicitly discloses single-sheet and feature limitations", () => {
    const workbook: StudioSheetsWorkbook = {
      schemaVersion: 1,
      sheets: [
        {
          sheetId: "sheet-1",
          name: "Summary",
          index: 0,
          cells: {
            A1: { input: "Metric", value: "Metric", formatted: "Metric" },
            B1: { input: "Value", value: "Value", formatted: "Value" },
            A2: {
              input: 'Q1, "Core"\nRevenue',
              value: 'Q1, "Core"\nRevenue',
              formatted: 'Q1, "Core"\nRevenue',
            },
            B2: {
              input: "=SUM(Inputs!B1:B2)",
              value: 2500,
              formatted: "$2,500.00",
              numberFormat: "$#,##0.00",
            },
          },
        },
        {
          sheetId: "sheet-2",
          name: "Inputs",
          index: 1,
          cells: {
            A1: { input: "North", value: "North", formatted: "North" },
            B1: { input: "1500", value: 1500, formatted: "1500" },
            A2: { input: "South", value: "South", formatted: "South" },
            B2: { input: "1000", value: 1000, formatted: "1000" },
          },
        },
      ],
      namedRanges: [{ name: "TotalRev", formula: "Summary!$B$2" }],
      charts: [
        {
          id: "chart-1",
          sheetId: "sheet-1",
          kind: "column",
          categoriesRange: "A2:A2",
          seriesRanges: [{ id: "s1", name: "Value", range: "B2:B2" }],
        },
      ],
    };

    const defaultExport = serializeStudioSheetToCsv(workbook);
    expect(defaultExport.ok).toBe(true);
    if (!defaultExport.ok) return;

    expect(defaultExport.sheet.sheetId).toBe("sheet-1");
    expect(defaultExport.csv).toBe('Metric,Value\r\n"Q1, ""Core""\nRevenue","$2,500.00"');
    expect(
      defaultExport.warnings.some(
        (w) =>
          w.includes('Exported "Summary" only') && w.includes("1 other sheet was not included"),
      ),
    ).toBe(true);
    expect(
      defaultExport.warnings.some(
        (w) =>
          w.includes("1 formula (exported as evaluated values)") &&
          w.includes("1 named range") &&
          w.includes("1 chart"),
      ),
    ).toBe(true);

    const secondSheetExport = serializeStudioSheetToCsv(workbook, { sheetId: "sheet-2" });
    expect(secondSheetExport.ok).toBe(true);
    if (!secondSheetExport.ok) return;
    expect(secondSheetExport.sheet.name).toBe("Inputs");
    expect(secondSheetExport.csv).toBe("North,1500\r\nSouth,1000");

    const missingSheet = serializeStudioSheetToCsv(workbook, { sheetId: "sheet-missing" });
    expect(missingSheet).toMatchObject({ ok: false, code: "not_found" });
  });

  it("sanitizes invalid CSV sheet names safely", () => {
    expect(sanitizeCsvSheetName("'''")).toBe("Sheet1");
    expect(sanitizeCsvSheetName("A".repeat(50)).length).toBeLessThanOrEqual(31);
  });
});
