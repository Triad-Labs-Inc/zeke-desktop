import {
  applyWorkbookPatchOpsToYDoc,
  readWorkbookFromYDoc,
  writeWorkbookToYDoc,
} from "@zeke/doc-format/workbookEditing";
import {
  type StudioSheetCell,
  type StudioSheetsWorkbook,
  studioSheetsSchemaVersion,
} from "@zeke/shared/studioSheets";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  calculateWorkbook,
  displayValue,
  formatNumber,
  literalValue,
  type SheetValue,
} from "../src/lib/mobileSheetsFormulas.ts";
import {
  activeSheetOf,
  addSheetOp,
  cellLookOf,
  columnWidthOf,
  commentCellsOf,
  gridSizeOf,
  nextSheetName,
  remoteCellsOf,
  selectionSummary,
  setCellOp,
} from "../src/lib/mobileSheetsModel.ts";

const cells = (inputs: Readonly<Record<string, string>>): Record<string, StudioSheetCell> =>
  Object.fromEntries(Object.entries(inputs).map(([address, input]) => [address, { input }]));

const workbookOf = (
  sheets: ReadonlyArray<{
    readonly name: string;
    readonly inputs: Readonly<Record<string, string>>;
  }>,
): StudioSheetsWorkbook => ({
  schemaVersion: studioSheetsSchemaVersion,
  sheets: sheets.map((sheet, index) => ({
    sheetId: `sheet-${index + 1}`,
    name: sheet.name,
    index,
    cells: cells(sheet.inputs),
  })),
  charts: [],
});

/** What each cell of the first sheet calculates to, as the grid shows it. */
const shown = (workbook: StudioSheetsWorkbook, sheetId = "sheet-1") => {
  const values = calculateWorkbook(workbook);
  return Object.fromEntries(
    [...(values.get(sheetId) ?? new Map<string, SheetValue>())].map(([address, value]) => [
      address,
      displayValue(value),
    ]),
  );
};

describe("the phone's formula calculation", () => {
  it("reads typed values as numbers, truth values or text", () => {
    expect(literalValue("42")).toEqual({ kind: "number", value: 42 });
    expect(literalValue(" -1.5e2 ")).toEqual({ kind: "number", value: -150 });
    expect(literalValue("true")).toEqual({ kind: "bool", value: true });
    expect(literalValue("Q1 revenue")).toEqual({ kind: "text", value: "Q1 revenue" });
    expect(literalValue("")).toEqual({ kind: "empty" });
  });

  it("calculates arithmetic, precedence, percent and text joins", () => {
    const values = shown(
      workbookOf([
        {
          name: "Sheet1",
          inputs: {
            A1: "10",
            A2: "4",
            B1: "=A1+A2*2",
            B2: "=(A1+A2)*2",
            B3: "=2^3^2",
            B4: "=-A2+50%",
            B5: '="Total: "&B1',
            B6: "=A1/A2",
            B7: "=$A$1>A2",
          },
        },
      ]),
    );
    expect(values).toMatchObject({
      B1: "18",
      B2: "28",
      B3: "64",
      B4: "-3.5",
      B5: "Total: 18",
      B6: "2.5",
      B7: "TRUE",
    });
  });

  it("sums ranges and reads other sheets by name, quoted or not", () => {
    const values = shown(
      workbookOf([
        {
          name: "Sheet1",
          inputs: {
            A1: "1",
            A2: "2",
            A3: "three",
            B1: "=SUM(A1:A3)",
            B2: "=AVERAGE(A1:A2)",
            B3: "=COUNT(A1:A3)",
            B4: "=COUNTA(A1:A3)",
            B5: "=MAX(A1:A2,10)",
            B6: "=Budget!A1*2",
            B7: "='Q1 plan'!B2+1",
            B8: '=IF(B1>2,"big","small")',
            B9: "=ROUND(2/3,2)",
          },
        },
        { name: "Budget", inputs: { A1: "21" } },
        { name: "Q1 plan", inputs: { B2: "99" } },
      ]),
    );
    expect(values).toMatchObject({
      B1: "3",
      B2: "1.5",
      B3: "2",
      B4: "3",
      B5: "10",
      B6: "42",
      B7: "100",
      B8: "big",
      B9: "0.67",
    });
  });

  it("shows errors instead of wrong numbers, and catches a formula that refers to itself", () => {
    const values = shown(
      workbookOf([
        {
          name: "Sheet1",
          inputs: {
            A1: "=1/0",
            A2: "=A1+1",
            A3: "=IFERROR(A1,0)",
            A4: "=NOPE(1)",
            A5: "=Missing!A1",
            A6: "=A7",
            A7: "=A6",
            A8: '="unclosed',
            A9: '="a"*2',
          },
        },
      ]),
    );
    expect(values).toMatchObject({
      A1: "#DIV/0!",
      A2: "#DIV/0!",
      A3: "0",
      A4: "#NAME?",
      A5: "#REF!",
      A6: "#CIRC!",
      A8: "#ERROR!",
      A9: "#VALUE!",
    });
  });

  it("formats numbers as a cell shows them, preserving integer zeros and falling back safely", () => {
    expect(formatNumber(0.1 + 0.2)).toBe("0.3");
    expect(formatNumber(1234)).toBe("1234");
    expect(formatNumber(1_234_567_890.1)).toBe("1234567890");
    expect(formatNumber(1_000_000_000.0001)).toBe("1000000000");
    expect(displayValue({ kind: "number", value: 1234.5 }, "#,##0.00")).toBe("1,234.50");
    expect(displayValue({ kind: "number", value: 0.256 }, "0.0%")).toBe("25.6%");
    expect(displayValue({ kind: "number", value: -1500 }, "$#,##0")).toBe("-$1,500");
    // Unrecognized custom formats fall back cleanly instead of rounding or crashing.
    expect(displayValue({ kind: "number", value: 0.000001 }, "0.00E+00")).toBe("0.000001");
    expect(displayValue({ kind: "number", value: 45000 }, "yyyy-mm-dd")).toBe("45000");
    // Excess decimal zeros never throw RangeError in Number.prototype.toFixed.
    expect(displayValue({ kind: "number", value: 1.5 }, `0.${"0".repeat(120)}`)).toBe(
      `1.5${"0".repeat(19)}`,
    );
  });

  it("caps formula recursion depth and text growth instead of crashing a phone", () => {
    // Exponential string doubling via CONCAT / & returns #VALUE! instead of OOM.
    const doubling: Record<string, string> = { A1: "abcdefghij" };
    for (let row = 2; row <= 20; row += 1) {
      doubling[`A${row}`] = `=CONCAT(A${row - 1},A${row - 1})`;
    }
    const textValues = shown(workbookOf([{ name: "Sheet1", inputs: doubling }]));
    expect(textValues["A20"]).toBe("#VALUE!");

    // Deep reverse cell reference chain past maxFormulaDepth returns #ERROR! instead of stack overflow.
    const chain: Record<string, string> = {};
    for (let row = 1; row < 80; row += 1) {
      chain[`A${row}`] = `=A${row + 1}+1`;
    }
    chain["A80"] = "1";
    const chainValues = shown(workbookOf([{ name: "Sheet1", inputs: chain }]));
    expect(chainValues["A1"]).toBe("#ERROR!");

    // Deeply nested parentheses return #ERROR! instead of overflowing parse().
    const deepParens = `=${"(".repeat(80)}1${")".repeat(80)}`;
    const parenValues = shown(workbookOf([{ name: "Sheet1", inputs: { A1: deepParens } }]));
    expect(parenValues["A1"]).toBe("#ERROR!");

    // An oversized range returns #REF! without exhausting the budget for unrelated formulas.
    const oversized = shown(
      workbookOf([
        {
          name: "Sheet1",
          inputs: {
            A1: "=SUM(B1:B10001)",
            A2: "=2+3",
          },
        },
      ]),
    );
    expect(oversized).toMatchObject({ A1: "#REF!", A2: "5" });
  });
});

describe("the phone's workbook grid", () => {
  it("draws the used range with room to type, bounded for a phone", () => {
    const small = workbookOf([{ name: "Sheet1", inputs: { C12: "1" } }]).sheets[0];
    expect(gridSizeOf(small)).toEqual({ rows: 32, cols: 8 });
    const wide = workbookOf([{ name: "Sheet1", inputs: { MZ9000: "1" } }]).sheets[0];
    expect(gridSizeOf(wide)).toEqual({ rows: 500, cols: 52 });
    expect(columnWidthOf({ columnWidths: { "2": 300 } }, 2)).toBe(220);
    expect(columnWidthOf(undefined, 1)).toBe(96);
  });

  it("puts numbers right in monospace, text left, and says a formula's result", () => {
    const number = cellLookOf({ input: "=1+1" }, { kind: "number", value: 2 });
    expect(number).toMatchObject({ text: "2", align: "right", numeric: true });
    const words = cellLookOf(
      { input: "Plan", style: { bold: true } },
      { kind: "text", value: "Plan" },
    );
    expect(words).toMatchObject({ text: "Plan", align: "left", bold: true });
    expect(selectionSummary({ input: "=1+1" }, { kind: "number", value: 2 })).toBe("Result · 2");
    expect(selectionSummary({ input: "Plan" }, { kind: "text", value: "Plan" })).toBeNull();
    expect(selectionSummary({ input: "=1/0" }, { kind: "error", value: "#DIV/0!" })).toBe(
      "Error · #DIV/0!",
    );
  });

  it("finds comments and the others' cells on the sheet shown", () => {
    const comments = commentCellsOf(
      new Map([
        ["c1", { sheetId: "sheet-1", start: "B2", end: null }],
        ["c2", { sheetId: "sheet-1", start: "B2", end: "C3" }],
        ["c3", { sheetId: "sheet-2", start: "A1", end: null }],
      ]),
      "sheet-1",
      new Set(["c1", "c2", "c3"]),
    );
    expect([...comments]).toEqual([["B2", ["c1", "c2"]]]);
    const others = remoteCellsOf(
      [
        {
          connectionId: "k1",
          userId: "bramUser02",
          name: "Bram",
          anchor: null,
          head: null,
          cells: {
            sheetId: "sheet-1",
            startRow: 4,
            startCol: 2,
            endRow: 4,
            endCol: 2,
            editing: "=SU",
          },
        },
        { connectionId: "k2", userId: "grace", name: "Grace", anchor: null, head: null },
      ],
      "sheet-1",
    );
    expect([...others]).toEqual([["B4", { userId: "bramUser02", name: "Bram", editing: "=SU" }]]);
  });

  it("writes a cell and adds a sheet into the copy, with sheets by name in formulas", () => {
    const ydoc = new Y.Doc();
    writeWorkbookToYDoc(
      ydoc,
      workbookOf([
        { name: "Sheet1", inputs: {} },
        { name: "Budget", inputs: { A1: "5" } },
      ]),
    );
    const read = () => readWorkbookFromYDoc(ydoc);
    expect(applyWorkbookPatchOpsToYDoc(ydoc, [setCellOp("sheet-1", "A1", "=Budget!A1*3")]).ok).toBe(
      true,
    );
    expect(read().sheets[0]?.cells["A1"]?.input).toBe("=Budget!A1*3");
    expect(shown(read())["A1"]).toBe("15");
    expect(applyWorkbookPatchOpsToYDoc(ydoc, [setCellOp("sheet-1", "A1", "")]).ok).toBe(true);
    expect(read().sheets[0]?.cells["A1"]).toBeUndefined();
    expect(nextSheetName(read())).toBe("Sheet3");
    const added = addSheetOp(read(), "sheet-added");
    expect(applyWorkbookPatchOpsToYDoc(ydoc, [added]).ok).toBe(true);
    expect(read().sheets.map(({ name }) => name)).toEqual(["Sheet1", "Budget", "Sheet3"]);
    expect(activeSheetOf(read(), "sheet-added")?.name).toBe("Sheet3");
    expect(activeSheetOf(read(), "gone")?.name).toBe("Sheet1");
    expect(addSheetOp(read()).sheetId).toMatch(/^[0-9a-f-]{36}$/);
  });
});
