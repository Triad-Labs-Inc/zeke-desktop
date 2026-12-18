import {
  refreshWorkbookChartSpecs,
  studioMaxSheetCells,
  studioMaxSheetCharts,
  studioMaxSheetFormulaLength,
  studioMaxSheetNamedRanges,
  studioMaxSheets,
  type StudioSheetPatchOp,
  type StudioSheetsWorkbook,
  validateStudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  applyUntrustedWorkbookPatchOpsToYDoc,
  applyWorkbookPatchOpsToYDoc,
  readWorkbookFromYDoc,
  sheetNamesToIdRefs,
  workbookFromYjsUpdate,
  workbookRootNames,
  workbookToYjsUpdate,
  writeWorkbookToYDoc,
} from "../src/workbook.ts";
import { workbookCellsMapName, workbookSheetMapName } from "../src/workbookYjsLayout.ts";
import { workbookRootTypes } from "../src/workbookEditing.ts";
import { readWorkbookFromYDocWithin, workbookReadLimits } from "../src/workbookYjsRead.ts";

/**
 * A Space workbook's Yjs layout (`workbookYjsLayout.ts`): the conversion both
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

  it("deleting a sheet empties its maps but a tombstone and drops it from the order", () => {
    const ydoc = new Y.Doc();
    writeWorkbookToYDoc(ydoc, typedWorkbook);
    expect(applyWorkbookPatchOpsToYDoc(ydoc, [{ op: "delete_sheet", sheetId: "sheet:3" }]).ok).toBe(
      true,
    );
    expect(ydoc.getMap(workbookCellsMapName("sheet:3")).size).toBe(0);
    expect(ydoc.getMap(workbookSheetMapName("sheet:3")).toJSON()).toEqual({ deleted: true });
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
      const result = applyUntrustedWorkbookPatchOpsToYDoc(ydoc, [op]);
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

/** What `edit` adds to `ydoc`, as entries keyed `<root>/<key>`. */
const writtenBy = (ydoc: Y.Doc, edit: () => void): Array<string> => {
  const before = Y.encodeStateVector(ydoc);
  edit();
  const written: Array<string> = [];
  for (const struct of Y.decodeUpdate(Y.encodeStateAsUpdate(ydoc, before)).structs) {
    if (struct instanceof Y.Item) {
      const parent: unknown = struct.parent;
      written.push(`${typeof parent === "string" ? parent : "?"}/${struct.parentSub ?? ""}`);
    }
  }
  return written;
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

describe("a sheet deleted while someone else reorders the sheets", () => {
  it("stays deleted on both sides: the reorder cannot bring back a ghost sheet", () => {
    const [ada, bram] = synced();
    applyWorkbookPatchOpsToYDoc(ada, [{ op: "delete_sheet", sheetId: "sheet-2" }]);
    applyWorkbookPatchOpsToYDoc(bram, [
      { op: "reorder_sheets", sheetIds: ["sheet:3", "sheet-2", "sheet-1"] },
    ]);
    exchange(ada, bram);
    // Bram's reorder listed sheet-2 again; its tombstone keeps it out.
    expect(bram.getArray<unknown>(workbookRootNames.sheetOrder).toArray().includes("sheet-2")).toBe(
      true,
    );
    for (const doc of [ada, bram]) {
      const read = readWorkbookFromYDoc(doc);
      expect(read.sheets.map((sheet) => sheet.sheetId).toSorted()).toEqual(["sheet-1", "sheet:3"]);
      expect(read.sheets.map((sheet) => sheet.name)).not.toContain("Sheet1");
      expect(validateStudioSheetsWorkbook(read).ok).toBe(true);
    }
    expect(readWorkbookFromYDoc(ada)).toEqual(readWorkbookFromYDoc(bram));
  });

  it("keeps a formula someone else types at the same time over a reference to it", () => {
    const [ada, bram] = synced();
    const written = writtenBy(ada, () => {
      applyWorkbookPatchOpsToYDoc(ada, [{ op: "delete_sheet", sheetId: "sheet:3" }]);
    });
    // Ada's own copy rewrote B3 as `=SUM(#REF!)`; only the tombstone reached the document.
    expect(written).toEqual([`${workbookSheetMapName("sheet:3")}/deleted`]);
    applyWorkbookPatchOpsToYDoc(bram, [
      { op: "set_cell", sheetId: "sheet-1", cell: "B3", input: "=SUM(Data!A1:A3)*3+1" },
    ]);
    exchange(ada, bram);
    for (const doc of [ada, bram]) {
      expect(readWorkbookFromYDoc(doc).sheets[0]?.cells["B3"]?.input).toBe("=SUM(#REF!)*3+1");
    }
  });

  it("stays deleted when someone renames it at the same time", () => {
    const [ada, bram] = synced();
    applyWorkbookPatchOpsToYDoc(ada, [{ op: "delete_sheet", sheetId: "sheet-2" }]);
    applyWorkbookPatchOpsToYDoc(bram, [{ op: "rename_sheet", sheetId: "sheet-2", name: "Plan" }]);
    exchange(ada, bram);
    expect(readWorkbookFromYDoc(ada).sheets.map((sheet) => sheet.sheetId)).toEqual([
      "sheet-1",
      "sheet:3",
    ]);
    expect(readWorkbookFromYDoc(bram)).toEqual(readWorkbookFromYDoc(ada));
  });
});

describe("two people adding a sheet without naming its id", () => {
  it("gives each a random id, so both sheets stay", () => {
    const [ada, bram] = synced();
    const fromAda = applyWorkbookPatchOpsToYDoc(ada, [{ op: "add_sheet", name: "Ada" }]);
    const fromBram = applyWorkbookPatchOpsToYDoc(bram, [{ op: "add_sheet", name: "Bram" }]);
    exchange(ada, bram);
    const adaId = fromAda.ok ? fromAda.workbook.sheets.at(-1)?.sheetId : undefined;
    const bramId = fromBram.ok ? fromBram.workbook.sheets.at(-1)?.sheetId : undefined;
    expect(adaId).toMatch(/^[0-9a-f-]{36}$/);
    expect(bramId).toMatch(/^[0-9a-f-]{36}$/);
    expect(adaId).not.toBe(bramId);
    const read = readWorkbookFromYDoc(ada);
    expect(read.sheets.map((sheet) => sheet.name).toSorted()).toEqual(
      ["Ada", "Bram", "Data", "Q1 Budget", "Summary"].toSorted(),
    );
    expect(readWorkbookFromYDoc(bram)).toEqual(read);
  });
});

describe("an edit of cells alone", () => {
  it("writes only the edited cell's changed entries", () => {
    const ydoc = new Y.Doc();
    writeWorkbookToYDoc(ydoc, typedWorkbook);
    const written = writtenBy(ydoc, () => {
      applyWorkbookPatchOpsToYDoc(ydoc, [
        { op: "set_cell", sheetId: "sheet-1", cell: "A2", input: "North-East" },
      ]);
    });
    // An overwrite names its parent by the entry it replaces, so only its count shows.
    expect(written).toHaveLength(1);
    expect(readWorkbookFromYDoc(ydoc).sheets[0]?.cells["A2"]).toEqual({ input: "North-East" });
  });

  it("keeps a cell property this code does not know through edits of the known ones", () => {
    const ydoc = new Y.Doc();
    writeWorkbookToYDoc(ydoc, typedWorkbook);
    const cells = ydoc.getMap<unknown>(workbookCellsMapName("sheet-1"));
    cells.set("A1.underline", true);
    cells.set("B1.underline", true);
    expect(
      writtenBy(ydoc, () => {
        applyWorkbookPatchOpsToYDoc(ydoc, [
          { op: "set_cell", sheetId: "sheet-1", cell: "A1", style: { bold: false } },
          { op: "set_cell", sheetId: "sheet-1", cell: "B1", input: "Sum" },
        ]);
      }).length,
    ).toBeGreaterThan(0);
    expect(cells.get("A1.underline")).toBe(true);
    expect(cells.get("B1.underline")).toBe(true);
    expect(cells.get("A1.bold")).toBe(false);
    expect(cells.get("B1.input")).toBe("Sum");
    // Clearing the cell takes every entry it has, the unknown one too.
    applyWorkbookPatchOpsToYDoc(ydoc, [
      { op: "set_cell", sheetId: "sheet-1", cell: "A1", input: null },
    ]);
    expect([...cells.keys()].filter((key) => key.startsWith("A1."))).toEqual([]);
    expect(cells.get("B1.underline")).toBe(true);
  });

  it("restyling a styled cell writes only that cell, though Studio calls it structural", () => {
    const ydoc = new Y.Doc();
    writeWorkbookToYDoc(ydoc, typedWorkbook);
    let structuralChange = false;
    const written = writtenBy(ydoc, () => {
      const result = applyWorkbookPatchOpsToYDoc(ydoc, [
        {
          op: "set_cell",
          sheetId: "sheet-1",
          cell: "A1",
          style: { bold: true, bgColor: "#FFFFFF", textColor: "#112233" },
        },
      ]);
      structuralChange = result.ok && result.structuralChange;
    });
    expect(structuralChange).toBe(true);
    // The one changed entry, `A1.bgColor`, overwritten.
    expect(written).toHaveLength(1);
    expect(readWorkbookFromYDoc(ydoc).sheets[0]?.cells["A1"]?.style).toEqual({
      bold: true,
      bgColor: "#FFFFFF",
      textColor: "#112233",
    });
  });

  it("writes nothing for a chart set again with its keys in another order", () => {
    const ydoc = new Y.Doc();
    writeWorkbookToYDoc(ydoc, typedWorkbook);
    const chart = typedWorkbook.charts[0]!;
    const reordered = Object.fromEntries(Object.entries(chart).toReversed());
    expect(
      writtenBy(ydoc, () => {
        applyUntrustedWorkbookPatchOpsToYDoc(ydoc, [
          { op: "upsert_sheet_chart", chart: reordered },
        ]);
      }),
    ).toEqual([]);
  });
});

describe("an edit of a workbook's structure", () => {
  it("never writes the name the reader made up for a sheet whose own name is taken", () => {
    const [ada, bram] = synced();
    applyWorkbookPatchOpsToYDoc(ada, [{ op: "rename_sheet", sheetId: "sheet-2", name: "Plan" }]);
    applyWorkbookPatchOpsToYDoc(bram, [{ op: "rename_sheet", sheetId: "sheet:3", name: "plan" }]);
    exchange(ada, bram);
    applyWorkbookPatchOpsToYDoc(ada, [{ op: "set_freeze", sheetId: "sheet-1", frozenRows: 3 }]);
    expect(ada.getMap(workbookSheetMapName("sheet:3")).get("name")).toBe("plan");
    expect(readWorkbookFromYDoc(ada).sheets[2]?.name).toBe("Sheet1");
  });
});

describe("a document past Studio Sheets' limits", () => {
  it("reads a huge, repetitive sheet order once per id, at most studioMaxSheets sheets", () => {
    const ydoc = new Y.Doc();
    writeWorkbookToYDoc(ydoc, typedWorkbook);
    const order = ydoc.getArray<unknown>(workbookRootNames.sheetOrder);
    const ids = Array.from({ length: studioMaxSheets + 50 }, (_, index) => `extra-${index}`);
    order.push(Array.from({ length: 200_000 }, (_, index) => ids[index % ids.length]!));
    const started = performance.now();
    const read = readWorkbookFromYDoc(ydoc);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(read.sheets).toHaveLength(studioMaxSheets);
    expect(read.sheets.slice(0, 3).map((sheet) => sheet.sheetId)).toEqual([
      "sheet-1",
      "sheet-2",
      "sheet:3",
    ]);
    expect(new Set(read.sheets.map((sheet) => sheet.sheetId)).size).toBe(studioMaxSheets);
    expect(validateStudioSheetsWorkbook(read).ok).toBe(true);
  });

  it("reads within Studio Sheets' own limits", () => {
    expect(workbookReadLimits).toEqual({
      sheets: studioMaxSheets,
      cells: studioMaxSheetCells,
      rowHeights: studioMaxSheetCells,
      charts: studioMaxSheetCharts,
      namedRanges: studioMaxSheetNamedRanges,
    });
  });

  it("reads at most its limit of cells and of charts", () => {
    const limits = { ...workbookReadLimits, cells: 50, charts: 4 };
    const ydoc = new Y.Doc();
    writeWorkbookToYDoc(ydoc, typedWorkbook);
    ydoc.transact(() => {
      const cells = ydoc.getMap<unknown>(workbookCellsMapName("sheet:3"));
      for (let row = 1; row <= limits.cells; row += 1) cells.set(`B${row}.input`, "x");
      const charts = ydoc.getMap<unknown>(workbookRootNames.charts);
      for (let index = 0; index < limits.charts + 5; index += 1) {
        charts.set(`more-${index}`, { ...typedWorkbook.charts[1], id: `more-${index}` });
      }
    });
    const read = readWorkbookFromYDocWithin(ydoc, limits);
    const cellCount = read.sheets.reduce((sum, sheet) => sum + Object.keys(sheet.cells).length, 0);
    expect(cellCount).toBe(limits.cells);
    expect(read.charts).toHaveLength(limits.charts);
    expect(validateStudioSheetsWorkbook(read).ok).toBe(true);
  });

  it("reads the same cells and row heights past the limit, whatever order they were written in", () => {
    const limits = { ...workbookReadLimits, cells: 40, rowHeights: 20 };
    const typedCells = typedWorkbook.sheets.reduce(
      (sum, sheet) => sum + Object.keys(sheet.cells).length,
      0,
    );
    const rows = Array.from({ length: 30 }, (_, index) => index + 1);
    const write = (reversed: boolean) => {
      const ydoc = new Y.Doc();
      writeWorkbookToYDoc(ydoc, typedWorkbook);
      ydoc.transact(() => {
        const cells = ydoc.getMap<unknown>(workbookCellsMapName("sheet:3"));
        const props = ydoc.getMap<unknown>(workbookSheetMapName("sheet:3"));
        for (const row of reversed ? rows.toReversed() : rows) {
          // Column C before B, so the order is by column as well as row.
          cells.set(`C${row}.input`, "c");
          cells.set(`B${row}.input`, "b");
          props.set(`height.${row}`, 30);
        }
      });
      return readWorkbookFromYDocWithin(ydoc, limits);
    };
    const read = write(false);
    expect(write(true)).toEqual(read);
    // Earlier sheets take theirs first (sheet:3 has A1, sheet-1 two row
    // heights); sheet:3 gets the rest, top to bottom, B before C.
    expect(Object.keys(read.sheets[2]?.cells ?? {})).toEqual(
      ["A1", ...rows.flatMap((row) => [`B${row}`, `C${row}`])].slice(
        0,
        limits.cells - typedCells + 1,
      ),
    );
    expect(Object.keys(read.sheets[2]?.rowHeights ?? {})).toEqual(
      rows.slice(0, limits.rowHeights - 2).map(String),
    );
    expect(validateStudioSheetsWorkbook(read).ok).toBe(true);
  });
});

const stripCalculated = (workbook: StudioSheetsWorkbook): StudioSheetsWorkbook => ({
  schemaVersion: workbook.schemaVersion,
  sheets: workbook.sheets.map((sheet) => ({
    ...sheet,
    cells: Object.fromEntries(
      Object.entries(sheet.cells).map(([address, cell]) => [
        address,
        {
          input: cell.input,
          ...(cell.numberFormat === undefined ? {} : { numberFormat: cell.numberFormat }),
          ...(cell.style === undefined ? {} : { style: cell.style }),
        },
      ]),
    ),
  })),
  ...(workbook.namedRanges === undefined
    ? {}
    : {
        namedRanges: [...workbook.namedRanges].toSorted((a, b) =>
          `${a.scopeSheetId ?? ""}:${a.name.toLowerCase()}`.localeCompare(
            `${b.scopeSheetId ?? ""}:${b.name.toLowerCase()}`,
          ),
        ),
      }),
  charts: workbook.charts.map(({ spec: _spec, ...binding }) => binding),
});

describe("every StudioSheetPatchOp round-trips through Yjs", () => {
  const opsByKind: Record<StudioSheetPatchOp["op"], StudioSheetPatchOp> = {
    set_cell: {
      op: "set_cell",
      sheetId: "sheet-1",
      cell: "C1",
      input: "42",
      style: { bold: true },
    },
    set_cells: {
      op: "set_cells",
      sheetId: "sheet-2",
      cells: { C2: { input: "10", numberFormat: "0.0" }, A2: null },
    },
    add_sheet: {
      op: "add_sheet",
      sheetId: "sheet-4",
      name: "Notes",
      frozenRows: 1,
      cells: { A1: { input: "Hi" } },
    },
    rename_sheet: { op: "rename_sheet", sheetId: "sheet-2", name: "Annual Plan" },
    delete_sheet: { op: "delete_sheet", sheetId: "sheet:3" },
    reorder_sheets: { op: "reorder_sheets", sheetIds: ["sheet:3", "sheet-1", "sheet-2"] },
    set_freeze: { op: "set_freeze", sheetId: "sheet-1", frozenRows: 2, frozenCols: 0 },
    set_column_width: { op: "set_column_width", sheetId: "sheet-1", column: "B", width: 150 },
    set_row_height: { op: "set_row_height", sheetId: "sheet-1", row: 2, height: 32 },
    set_named_range: { op: "set_named_range", name: "Rate", formula: "Summary!$B$2" },
    remove_named_range: { op: "remove_named_range", name: "Local", scopeSheetId: "sheet-2" },
    upsert_sheet_chart: {
      op: "upsert_sheet_chart",
      chart: {
        id: "chart-3",
        sheetId: "sheet-1",
        kind: "pie",
        title: "Mix",
        categoriesRange: "A2:A2",
        seriesRanges: [{ id: "s1", name: "Total", range: "B2:B2" }],
      },
    },
    remove_sheet_chart: { op: "remove_sheet_chart", chartId: "chart-2" },
  };

  for (const [kind, op] of Object.entries(opsByKind)) {
    it(`applies ${kind} and reads back the same workbook`, () => {
      const ydoc = new Y.Doc();
      writeWorkbookToYDoc(ydoc, typedWorkbook);
      const result = applyWorkbookPatchOpsToYDoc(ydoc, [op]);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(readWorkbookFromYDoc(ydoc)).toEqual(stripCalculated(result.workbook));
    });
  }
});

describe("formatting a cell in the batch that deletes a sheet its formula names", () => {
  it("writes only the format, so a formula typed at the same time survives", () => {
    const [ada, bram] = synced();
    const written = writtenBy(ada, () => {
      const result = applyWorkbookPatchOpsToYDoc(ada, [
        { op: "set_cell", sheetId: "sheet-1", cell: "B3", style: { bold: true } },
        { op: "delete_sheet", sheetId: "sheet:3" },
      ]);
      // Ada's own copy rewrote B3 as `=SUM(#REF!)`.
      expect(result.ok && result.workbook.sheets[0]?.cells["B3"]?.input).toBe("=SUM(#REF!)");
    });
    expect(written.toSorted()).toEqual(
      [
        `${workbookCellsMapName("sheet-1")}/B3.bold`,
        `${workbookSheetMapName("sheet:3")}/deleted`,
      ].toSorted(),
    );
    applyWorkbookPatchOpsToYDoc(bram, [
      { op: "set_cell", sheetId: "sheet-1", cell: "B3", input: "=SUM(Data!A1:A3)*2" },
    ]);
    exchange(ada, bram);
    for (const doc of [ada, bram]) {
      expect(readWorkbookFromYDoc(doc).sheets[0]?.cells["B3"]).toEqual({
        input: "=SUM(#REF!)*2",
        style: { bold: true },
      });
    }
  });

  it("writes a style patch as the whole style, and a number format alone", () => {
    const ydoc = new Y.Doc();
    writeWorkbookToYDoc(ydoc, typedWorkbook);
    const storedB2 = ydoc.getMap<unknown>(workbookCellsMapName("sheet-1")).get("B2.input");
    applyWorkbookPatchOpsToYDoc(ydoc, [
      {
        op: "set_cells",
        sheetId: "sheet-1",
        cells: { A1: { style: { italic: true } }, B2: { numberFormat: "0.0" } },
      },
      { op: "delete_sheet", sheetId: "sheet-2" },
    ]);
    const cells = ydoc.getMap<unknown>(workbookCellsMapName("sheet-1")).toJSON();
    expect(
      Object.keys(cells)
        .filter((key) => key.startsWith("A1."))
        .toSorted(),
    ).toEqual(["A1.input", "A1.italic"]);
    // B2's formula over the deleted sheet keeps its id refs; it reads as `#REF!`.
    expect(cells["B2.numberFormat"]).toBe("0.0");
    expect(cells["B2.input"]).toBe(storedB2);
    expect(readWorkbookFromYDoc(ydoc).sheets[0]?.cells["B2"]?.input).toBe("=#REF!+#REF!");
  });
});

describe("a cell cleared and formatted again in one batch", () => {
  it("loses what the clear took, as Studio's copy does", () => {
    const ydoc = new Y.Doc();
    writeWorkbookToYDoc(ydoc, typedWorkbook);
    const result = applyWorkbookPatchOpsToYDoc(ydoc, [
      { op: "set_cell", sheetId: "sheet-1", cell: "B2", input: null },
      { op: "set_cell", sheetId: "sheet-1", cell: "B2", style: { bold: true } },
    ]);
    expect(result.ok && result.workbook.sheets[0]?.cells["B2"]).toEqual({
      input: "",
      style: { bold: true },
    });
    expect(readWorkbookFromYDoc(ydoc).sheets[0]?.cells["B2"]).toEqual({
      input: "",
      style: { bold: true },
    });
  });
});

describe("a deleted sheet's id", () => {
  it("cannot name a sheet added in the batch that deletes it", () => {
    const ydoc = new Y.Doc();
    writeWorkbookToYDoc(ydoc, typedWorkbook);
    const before = Y.encodeStateAsUpdate(ydoc);
    const result = applyWorkbookPatchOpsToYDoc(ydoc, [
      { op: "delete_sheet", sheetId: "sheet-2" },
      { op: "add_sheet", sheetId: "sheet-2", name: "Fresh", cells: { A1: { input: "new" } } },
    ]);
    expect(result).toMatchObject({ ok: false, code: "invalid_payload" });
    expect(Y.encodeStateAsUpdate(ydoc)).toEqual(before);
  });

  it("cannot name a sheet added later", () => {
    const ydoc = new Y.Doc();
    writeWorkbookToYDoc(ydoc, typedWorkbook);
    expect(applyWorkbookPatchOpsToYDoc(ydoc, [{ op: "delete_sheet", sheetId: "sheet:3" }]).ok).toBe(
      true,
    );
    const before = Y.encodeStateAsUpdate(ydoc);
    const result = applyUntrustedWorkbookPatchOpsToYDoc(ydoc, [
      { op: "add_sheet", sheetId: "sheet:3", name: "Data" },
    ]);
    expect(result).toMatchObject({ ok: false, code: "invalid_payload" });
    expect(Y.encodeStateAsUpdate(ydoc)).toEqual(before);
    // Without the old id, the same sheet is added.
    expect(applyWorkbookPatchOpsToYDoc(ydoc, [{ op: "add_sheet", name: "Data" }]).ok).toBe(true);
  });
});

/** `=A!A1+A!A1…` as long as it gets within `length`. */
const formulaOver = (sheetName: string, length: number): string => {
  let formula = `=${sheetName}!A1`;
  while (formula.length + sheetName.length + 4 <= length) formula += `+${sheetName}!A1`;
  return formula;
};

/** Ada and Bram, with sheet:3 named `A`. */
const syncedWithA = () => {
  const [ada, bram] = synced();
  applyWorkbookPatchOpsToYDoc(ada, [{ op: "rename_sheet", sheetId: "sheet:3", name: "A" }]);
  exchange(ada, bram);
  return [ada, bram] as const;
};

describe("a sheet renamed while someone types a formula near the length limit over it", () => {
  const longName = "Quarterly Revenue Summary";

  it("keeps the whole formula and named range, by the new name", () => {
    const [ada, bram] = syncedWithA();
    const formula = formulaOver("A", studioMaxSheetFormulaLength);
    const range = formulaOver("A", studioMaxSheetFormulaLength).slice(1);
    expect(
      applyWorkbookPatchOpsToYDoc(ada, [
        { op: "set_cell", sheetId: "sheet-1", cell: "B3", input: formula },
        { op: "set_named_range", name: "Long", formula: range },
      ]).ok,
    ).toBe(true);
    expect(
      applyWorkbookPatchOpsToYDoc(bram, [
        { op: "rename_sheet", sheetId: "sheet:3", name: longName },
      ]).ok,
    ).toBe(true);
    exchange(ada, bram);
    const renamed = formula.replaceAll("A!A1", `'${longName}'!A1`);
    expect(renamed.length).toBeGreaterThan(studioMaxSheetFormulaLength);
    for (const doc of [ada, bram]) {
      const read = readWorkbookFromYDoc(doc);
      expect(read.sheets[0]?.cells["B3"]?.input).toBe(renamed);
      expect(read.namedRanges?.find((named) => named.name === "Long")?.formula).toBe(
        renamed.slice(1),
      );
    }
    // Edits that do not touch the formula still apply, and leave it as it was.
    expect(
      applyWorkbookPatchOpsToYDoc(ada, [
        { op: "set_cell", sheetId: "sheet-1", cell: "B3", style: { bold: true } },
        { op: "set_cell", sheetId: "sheet-1", cell: "C9", input: "ok" },
        { op: "add_sheet", name: "More" },
        { op: "rename_sheet", sheetId: "sheet-2", name: "Plan" },
      ]).ok,
    ).toBe(true);
    expect(readWorkbookFromYDoc(ada).sheets[0]?.cells["B3"]).toEqual({
      input: renamed,
      style: { bold: true },
    });
  });

  it("still drops a stored formula too long under any sheet names", () => {
    const ydoc = new Y.Doc();
    writeWorkbookToYDoc(ydoc, typedWorkbook);
    const cells = ydoc.getMap<unknown>(workbookCellsMapName("sheet-1"));
    const names = [{ sheetId: "sheet:3", name: "A" }];
    cells.set("C1.input", `=${"1+".repeat(studioMaxSheetFormulaLength)}1`);
    cells.set(
      "C2.input",
      sheetNamesToIdRefs(formulaOver("A", studioMaxSheetFormulaLength + 10), names),
    );
    cells.set("C3.input", sheetNamesToIdRefs(formulaOver("A", studioMaxSheetFormulaLength), names));
    cells.set("C4.input", `='\u0001${"7".repeat(1_000_000)}'!A1`);
    ydoc.getMap<unknown>(workbookRootNames.namedRanges).set("*:huge", {
      name: "Huge",
      formula: sheetNamesToIdRefs(
        formulaOver("A", studioMaxSheetFormulaLength + 10).slice(1),
        names,
      ),
    });
    const read = readWorkbookFromYDoc(ydoc);
    expect(Object.keys(read.sheets[0]?.cells ?? {})).not.toContain("C1");
    expect(Object.keys(read.sheets[0]?.cells ?? {})).not.toContain("C2");
    expect(Object.keys(read.sheets[0]?.cells ?? {})).not.toContain("C4");
    expect(read.sheets[0]?.cells["C3"]?.input).toBe(
      formulaOver("A", studioMaxSheetFormulaLength).replaceAll("A!A1", "Data!A1"),
    );
    expect(read.namedRanges?.map((named) => named.name)).not.toContain("Huge");
  });
});

describe("the root types a workbook edit writes", () => {
  it("are every workbook root of the doc and the maps of sheets about to be added, nothing else", () => {
    const ydoc = new Y.Doc();
    writeWorkbookToYDoc(ydoc, typedWorkbook);
    ydoc.getText("prose");
    const types = workbookRootTypes(ydoc, [{ op: "add_sheet", sheetId: "new", name: "New" }]);
    const names = new Set(
      types.map((type) => [...ydoc.share].find(([, shared]) => shared === type)?.[0]),
    );
    expect(names).toContain(workbookRootNames.sheetOrder);
    expect(names).toContain(workbookSheetMapName("sheet-1"));
    expect(names).toContain(workbookCellsMapName("sheet-1"));
    expect(names).toContain(workbookSheetMapName("new"));
    expect(names).toContain(workbookCellsMapName("new"));
    expect(names).not.toContain("prose");
    expect(types.find((type) => type instanceof Y.Array)).toBe(
      ydoc.getArray(workbookRootNames.sheetOrder),
    );
  });
});
