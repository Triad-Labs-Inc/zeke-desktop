import {
  refreshWorkbookChartSpecs,
  type StudioSheetsWorkbook,
  validateStudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  applyWorkbookPatchOpsToYDoc,
  readWorkbookFromYDoc,
  workbookCellsMapName,
  workbookFromYjsUpdate,
  workbookRootNames,
  workbookSheetMapName,
  workbookToYjsUpdate,
  writeWorkbookToYDoc,
} from "../src/workbook.ts";

/**
 * A Space workbook's Yjs layout (`workbookYjs.ts`): the conversion both
 * ways, what is and is not stored, and that concurrent edits to one cell's
 * different properties both survive.
 */

const valid = (workbook: unknown): StudioSheetsWorkbook => {
  const result = validateStudioSheetsWorkbook(workbook);
  if (!result.ok) {
    throw new Error(JSON.stringify(result.issues));
  }
  return result.value;
};

/** A workbook with every shared field, as people type and format it. */
const typedWorkbook = valid({
  schemaVersion: 1,
  sheets: [
    {
      sheetId: "sheet-1",
      name: "Summary",
      index: 0,
      frozenRows: 1,
      frozenCols: 2,
      columnWidths: { "1": 120, "4": 64.5 },
      rowHeights: { "1": 28, "40": 12 },
      cells: {
        A1: { input: "Region", style: { bold: true, bgColor: "#EEF2F7", textColor: "#112233" } },
        B1: { input: "Total", style: { italic: true, align: "right", bold: false } },
        A2: { input: "North" },
        B2: { input: "='Q1 Budget'!B2+'Q1 Budget'!B3", numberFormat: "$#,##0.00" },
        B3: { input: "=SUM(Data!A1:A3)" },
        C3: { input: "", numberFormat: "0%" },
        D4: { input: "", style: { align: "center" } },
        E5: { input: "Line one\nline two" },
      },
    },
    {
      sheetId: "sheet-2",
      name: "Q1 Budget",
      index: 1,
      cells: {
        B2: { input: "40" },
        B3: { input: "2.5" },
        A2: { input: "Q1" },
        A3: { input: "Q2" },
      },
    },
    { sheetId: "sheet:3", name: "Data", index: 2, cells: { A1: { input: "1" } } },
  ],
  namedRanges: [
    { name: "Budget", formula: "'Q1 Budget'!$B$2:$B$3" },
    { name: "Local", formula: "Data!$A$1", scopeSheetId: "sheet-2" },
  ],
  charts: [
    {
      id: "chart-2",
      sheetId: "sheet-2",
      kind: "bar",
      title: "Budget",
      categoriesRange: "A2:A3",
      seriesRanges: [{ id: "s1", name: "Amount", range: "B2:B3", color: "#3366FF" }],
      legendPosition: "bottom",
      showGridlines: true,
    },
    {
      id: "chart-1",
      sheetId: "sheet-1",
      kind: "line",
      categoriesRange: "A2:A2",
      seriesRanges: [{ id: "s1", name: "Total", range: "B2:B2" }],
    },
  ],
});

/** The same workbook as a Studio client holds it after a recalculation. */
const calculatedWorkbook: StudioSheetsWorkbook = refreshWorkbookChartSpecs({
  ...typedWorkbook,
  sheets: typedWorkbook.sheets.map((sheet) => ({
    ...sheet,
    cells: Object.fromEntries(
      Object.entries(sheet.cells).map(([address, cell]) => [
        address,
        { ...cell, value: Number(cell.input) || cell.input, formatted: cell.input, error: null },
      ]),
    ),
  })),
  ironCalcSnapshotBase64: "AAAA",
  evaluationSummary: {
    evaluatedAt: "2026-12-18T00:00:00.000Z",
    formulaErrorCount: 0,
    cellCount: 12,
    sheetCount: 3,
  },
});

/** Every value the Yjs state holds, as plain JSON, root by root. */
const storedValues = (update: Uint8Array): Array<unknown> => {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, update);
  const orders: ReadonlyArray<string> = [
    workbookRootNames.sheetOrder,
    workbookRootNames.chartOrder,
  ];
  return [...ydoc.share.keys()].map((name) =>
    orders.includes(name) ? ydoc.getArray(name).toJSON() : ydoc.getMap(name).toJSON(),
  );
};

describe("converting a workbook to its Yjs layout and back", () => {
  it("gives an equal workbook: sheets, cells, styles, formats, sizes, frozen panes, charts", () => {
    const read = workbookFromYjsUpdate(workbookToYjsUpdate(typedWorkbook));
    expect(read).toEqual(typedWorkbook);
    expect(validateStudioSheetsWorkbook(read)).toEqual({ ok: true, value: typedWorkbook });
  });

  it("stores no calculated value: values, formatted text, errors, chart specs, snapshots", () => {
    const update = workbookToYjsUpdate(calculatedWorkbook);
    expect(calculatedWorkbook.charts[0]?.spec).toBeDefined();
    expect(workbookFromYjsUpdate(update)).toEqual(typedWorkbook);
    const stored = JSON.stringify(storedValues(update));
    for (const calculated of [
      '"value"',
      '"formatted"',
      '"error"',
      '"spec"',
      "AAAA",
      "2026-12-18",
    ]) {
      expect(stored).not.toContain(calculated);
    }
  });

  it("keeps each cell property as its own entry keyed by address, formulas by sheet id", () => {
    const ydoc = new Y.Doc();
    writeWorkbookToYDoc(ydoc, typedWorkbook);
    const cells = ydoc.getMap(workbookCellsMapName("sheet-1")).toJSON();
    expect(cells).toMatchObject({
      "A1.input": "Region",
      "A1.bold": true,
      "A1.bgColor": "#EEF2F7",
      "A1.textColor": "#112233",
      "B1.bold": false,
      "B1.align": "right",
      "C3.numberFormat": "0%",
      "D4.align": "center",
    });
    // No placeholder for what a cell does not have.
    expect(Object.keys(cells).filter((key) => key.startsWith("C3."))).toEqual(["C3.numberFormat"]);
    expect(Object.values(cells)).not.toContain(null);
    expect(cells["B2.input"]).not.toContain("Q1 Budget");
    expect(ydoc.getArray(workbookRootNames.sheetOrder).toJSON()).toEqual([
      "sheet-1",
      "sheet-2",
      "sheet:3",
    ]);
    expect(ydoc.getMap(workbookSheetMapName("sheet-1")).toJSON()).toEqual({
      name: "Summary",
      frozenRows: 1,
      frozenCols: 2,
      "width.1": 120,
      "width.4": 64.5,
      "height.1": 28,
      "height.40": 12,
    });
  });

  it("reads an empty document as a workbook with no sheets", () => {
    expect(readWorkbookFromYDoc(new Y.Doc())).toEqual({ schemaVersion: 1, sheets: [], charts: [] });
  });

  it("skips entries that are not of the layout instead of failing", () => {
    const ydoc = new Y.Doc();
    writeWorkbookToYDoc(ydoc, typedWorkbook);
    const cells = ydoc.getMap<unknown>(workbookCellsMapName("sheet-1"));
    cells.set("A1.bold", "yes");
    cells.set("ZZZZZ99999999.input", "far away");
    cells.set("A9.unknown", "x");
    cells.set("A10.input", "bad\u0001text");
    ydoc.getArray<unknown>(workbookRootNames.sheetOrder).push([42, "sheet-1"]);
    const read = readWorkbookFromYDoc(ydoc);
    expect(read.sheets.map((sheet) => sheet.sheetId)).toEqual(["sheet-1", "sheet-2", "sheet:3"]);
    expect(read.sheets[0]?.cells["A1"]?.style).toEqual({
      bgColor: "#EEF2F7",
      textColor: "#112233",
    });
    expect(Object.keys(read.sheets[0]?.cells ?? {})).not.toContain("A10");
    expect(validateStudioSheetsWorkbook(read).ok).toBe(true);
  });
});

describe("clearing a cell", () => {
  it("removes every entry it had, leaving no null placeholders", () => {
    const ydoc = new Y.Doc();
    writeWorkbookToYDoc(ydoc, typedWorkbook);
    const result = applyWorkbookPatchOpsToYDoc(ydoc, [
      { op: "set_cell", sheetId: "sheet-1", cell: "A1", input: null },
      { op: "set_cell", sheetId: "sheet-1", cell: "B2", input: null },
    ]);
    expect(result.ok).toBe(true);
    const cells = ydoc.getMap(workbookCellsMapName("sheet-1"));
    const keys = [...cells.keys()];
    expect(keys.filter((key) => key.startsWith("A1.") || key.startsWith("B2."))).toEqual([]);
    expect([...cells.values()]).not.toContain(null);
    expect(readWorkbookFromYDoc(ydoc).sheets[0]?.cells["A1"]).toBeUndefined();
  });

  it("removing one format removes only that entry", () => {
    const ydoc = new Y.Doc();
    writeWorkbookToYDoc(ydoc, typedWorkbook);
    applyWorkbookPatchOpsToYDoc(ydoc, [
      { op: "set_cell", sheetId: "sheet-1", cell: "A1", style: { bold: true } },
    ]);
    expect(
      [...ydoc.getMap(workbookCellsMapName("sheet-1")).keys()]
        .filter((key) => key.startsWith("A1."))
        .toSorted(),
    ).toEqual(["A1.bold", "A1.input"]);
  });

  it("deleting a sheet empties its maps and drops it from the order", () => {
    const ydoc = new Y.Doc();
    writeWorkbookToYDoc(ydoc, typedWorkbook);
    expect(applyWorkbookPatchOpsToYDoc(ydoc, [{ op: "delete_sheet", sheetId: "sheet:3" }]).ok).toBe(
      true,
    );
    expect(ydoc.getMap(workbookCellsMapName("sheet:3")).size).toBe(0);
    expect(ydoc.getMap(workbookSheetMapName("sheet:3")).size).toBe(0);
    const read = readWorkbookFromYDoc(ydoc);
    expect(read.sheets.map((sheet) => sheet.sheetId)).toEqual(["sheet-1", "sheet-2"]);
    expect(read.sheets[0]?.cells["B3"]?.input).toBe("=SUM(#REF!)");
    expect(read.namedRanges).toEqual([{ name: "Budget", formula: "'Q1 Budget'!$B$2:$B$3" }]);
  });
});

describe("rows and columns", () => {
  it("cannot be inserted or deleted: no op says so and the document is unchanged", () => {
    const ydoc = new Y.Doc();
    writeWorkbookToYDoc(ydoc, typedWorkbook);
    const before = Y.encodeStateVector(ydoc);
    for (const op of [
      { op: "insert_rows", sheetId: "sheet-1", row: 2, count: 1 },
      { op: "delete_rows", sheetId: "sheet-1", row: 2, count: 1 },
      { op: "insert_columns", sheetId: "sheet-1", column: "B", count: 1 },
      { op: "delete_columns", sheetId: "sheet-1", column: "B", count: 1 },
    ]) {
      const result = applyWorkbookPatchOpsToYDoc(ydoc, [op]);
      expect(result).toMatchObject({ ok: false, code: "invalid_payload" });
    }
    expect(Y.encodeStateVector(ydoc)).toEqual(before);
  });
});

/** Two docs holding {@link typedWorkbook}, as two people who opened it. */
const synced = () => {
  const base = workbookToYjsUpdate(typedWorkbook);
  const docs = [new Y.Doc(), new Y.Doc()] as const;
  for (const doc of docs) Y.applyUpdate(doc, base);
  return docs;
};

/** Sends each doc what the other has that it lacks. */
const exchange = (a: Y.Doc, b: Y.Doc) => {
  const fromA = Y.encodeStateAsUpdate(a, Y.encodeStateVector(b));
  const fromB = Y.encodeStateAsUpdate(b, Y.encodeStateVector(a));
  Y.applyUpdate(a, fromB);
  Y.applyUpdate(b, fromA);
};

describe("two people editing one cell at once", () => {
  it("keeps both when they change different properties", () => {
    const [ada, bram] = synced();
    applyWorkbookPatchOpsToYDoc(ada, [
      { op: "set_cell", sheetId: "sheet-1", cell: "A2", input: "North-East" },
    ]);
    applyWorkbookPatchOpsToYDoc(bram, [
      { op: "set_cell", sheetId: "sheet-1", cell: "A2", numberFormat: "@", style: { bold: true } },
    ]);
    exchange(ada, bram);
    const expected = { input: "North-East", numberFormat: "@", style: { bold: true } };
    expect(readWorkbookFromYDoc(ada).sheets[0]?.cells["A2"]).toEqual(expected);
    expect(readWorkbookFromYDoc(bram).sheets[0]?.cells["A2"]).toEqual(expected);
  });

  it("both add a sheet and both sheets stay, in one order", () => {
    const [ada, bram] = synced();
    applyWorkbookPatchOpsToYDoc(ada, [{ op: "add_sheet", sheetId: "s-ada", name: "Ada" }]);
    applyWorkbookPatchOpsToYDoc(bram, [{ op: "add_sheet", sheetId: "s-bram", name: "Bram" }]);
    exchange(ada, bram);
    const names = readWorkbookFromYDoc(ada).sheets.map((sheet) => sheet.name);
    expect(names).toHaveLength(5);
    expect(names).toContain("Ada");
    expect(names).toContain("Bram");
    expect(readWorkbookFromYDoc(bram).sheets.map((sheet) => sheet.name)).toEqual(names);
  });

  it("both rename two sheets to one name: both stay readable with distinct names", () => {
    const [ada, bram] = synced();
    applyWorkbookPatchOpsToYDoc(ada, [{ op: "rename_sheet", sheetId: "sheet-2", name: "Plan" }]);
    applyWorkbookPatchOpsToYDoc(bram, [{ op: "rename_sheet", sheetId: "sheet:3", name: "plan" }]);
    exchange(ada, bram);
    const read = readWorkbookFromYDoc(ada);
    expect(read.sheets.map((sheet) => sheet.name)).toEqual(["Summary", "Plan", "Sheet1"]);
    expect(validateStudioSheetsWorkbook(read).ok).toBe(true);
  });
});
