import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  applyWorkbookPatchOpsToYDoc,
  idRefsToSheetNames,
  readWorkbookFromYDoc,
  sheetNamesToIdRefs,
  workbookToYjsUpdate,
} from "../src/workbook.ts";
import { shortestFormulaLength } from "../src/workbookFormulas.ts";
import { workbookCellsMapName, workbookSheetMapName } from "../src/workbookYjsLayout.ts";

/**
 * Formulas in a Space workbook name other sheets by stable sheet id inside
 * Yjs (`workbookFormulas.ts`), so a rename never breaks a formula typed at
 * the same moment.
 */

const sheets = [
  { sheetId: "sheet-1", name: "Summary" },
  { sheetId: "sheet-2", name: "Q1 Budget" },
  { sheetId: "Sheet-2", name: "Data" },
  { sheetId: "a:b", name: "It's" },
];

const roundTrip = (formula: string) =>
  idRefsToSheetNames(sheetNamesToIdRefs(formula, sheets), sheets).formula;

describe("sheet references by id", () => {
  it("replace every sheet name, quoted or not, and read back as the same formula", () => {
    for (const formula of [
      "=Summary!A1",
      "='Q1 Budget'!$B$2:$B$9",
      "=SUM(Data!A1:A3)+'It''s'!C4",
      "=Summary:Data!A1",
      "='Q1 Budget:Data'!A1",
      "=summary!A1*2",
    ]) {
      const stored = sheetNamesToIdRefs(formula, sheets);
      for (const { name } of sheets) {
        expect(stored).not.toContain(`${name}!`);
      }
      expect(roundTrip(formula).toLowerCase()).toBe(formula.toLowerCase());
    }
  });

  it("leaves string literals, unknown sheets and external workbooks alone", () => {
    for (const formula of [
      '="Summary!A1"&Summary!A1',
      "=Other!A1",
      "='[Book.xlsx]Summary'!A1",
      "=CONCAT(\"It's\", 'It''s'!A1)",
    ]) {
      expect(roundTrip(formula)).toBe(formula);
    }
    expect(sheetNamesToIdRefs('="Summary!A1"', sheets)).toBe('="Summary!A1"');
  });

  it("keeps ids apart that differ only in case or hold a colon", () => {
    const stored = sheetNamesToIdRefs("=Q1Budget!A1", [{ sheetId: "sheet-2", name: "Q1Budget" }]);
    expect(idRefsToSheetNames(stored, [{ sheetId: "Sheet-2", name: "Other" }])).toEqual({
      formula: "=#REF!",
      refersToGoneSheet: true,
    });
    expect(roundTrip("='It''s'!A1:B2")).toBe("='It''s'!A1:B2");
  });

  it("read with the sheet's current name, and #REF! once the sheet is gone", () => {
    const stored = sheetNamesToIdRefs("='Q1 Budget'!B2*2", sheets);
    expect(idRefsToSheetNames(stored, [{ sheetId: "sheet-2", name: "Plan" }]).formula).toBe(
      "=Plan!B2*2",
    );
    expect(idRefsToSheetNames(stored, [{ sheetId: "sheet-1", name: "Summary" }]).formula).toBe(
      "=#REF!*2",
    );
  });
});

const twoSheets = {
  schemaVersion: 1 as const,
  sheets: [
    { sheetId: "sheet-1", name: "Summary", index: 0, cells: {} },
    { sheetId: "sheet-2", name: "Budget", index: 1, cells: { A1: { input: "40" } } },
  ],
  charts: [],
};
const synced = () => {
  const base = workbookToYjsUpdate(twoSheets);
  const docs = [new Y.Doc(), new Y.Doc()] as const;
  for (const doc of docs) Y.applyUpdate(doc, base);
  return docs;
};
const exchange = (a: Y.Doc, b: Y.Doc) => {
  const fromA = Y.encodeStateAsUpdate(a, Y.encodeStateVector(b));
  const fromB = Y.encodeStateAsUpdate(b, Y.encodeStateVector(a));
  Y.applyUpdate(a, fromB);
  Y.applyUpdate(b, fromA);
};
const formulaIn = (doc: Y.Doc) => readWorkbookFromYDoc(doc).sheets[0]?.cells["B1"]?.input;

describe("a typed reference to a sheet", () => {
  it("reads back spelled as the sheet's name, whatever case or quotes it was typed with", () => {
    const [ada] = synced();
    applyWorkbookPatchOpsToYDoc(ada, [
      { op: "set_cell", sheetId: "sheet-1", cell: "B1", input: "=budget!A1" },
      { op: "set_cell", sheetId: "sheet-1", cell: "B2", input: "='Budget'!A1" },
      { op: "set_cell", sheetId: "sheet-1", cell: "B3", input: "=BUDGET!A1+'budget'!A2" },
    ]);
    const cells = readWorkbookFromYDoc(ada).sheets[0]?.cells;
    expect(cells?.["B1"]?.input).toBe("=Budget!A1");
    expect(cells?.["B2"]?.input).toBe("=Budget!A1");
    expect(cells?.["B3"]?.input).toBe("=Budget!A1+Budget!A2");
  });
});

describe("renaming a sheet while someone types a formula that refers to it", () => {
  it("keeps the formula pointing at the renamed sheet when both happen at once", () => {
    const [ada, bram] = synced();
    applyWorkbookPatchOpsToYDoc(ada, [
      { op: "set_cell", sheetId: "sheet-1", cell: "B1", input: '=Budget!A1&" Budget!A1"' },
    ]);
    applyWorkbookPatchOpsToYDoc(bram, [
      { op: "rename_sheet", sheetId: "sheet-2", name: "Plan 2027" },
    ]);
    exchange(ada, bram);
    expect(formulaIn(ada)).toBe("='Plan 2027'!A1&\" Budget!A1\"");
    expect(formulaIn(bram)).toBe(formulaIn(ada));
  });

  it("keeps it when the rename comes first or after", () => {
    const [ada, bram] = synced();
    applyWorkbookPatchOpsToYDoc(bram, [{ op: "rename_sheet", sheetId: "sheet-2", name: "Plan" }]);
    exchange(ada, bram);
    applyWorkbookPatchOpsToYDoc(ada, [
      { op: "set_cell", sheetId: "sheet-1", cell: "B1", input: "=Plan!A1*2" },
    ]);
    exchange(ada, bram);
    applyWorkbookPatchOpsToYDoc(bram, [
      { op: "rename_sheet", sheetId: "sheet-2", name: "Forecast" },
    ]);
    exchange(ada, bram);
    expect(formulaIn(ada)).toBe("=Forecast!A1*2");
    expect(formulaIn(bram)).toBe("=Forecast!A1*2");
  });

  it("writes only the sheet's name: no formula changes in the shared document", () => {
    const [ada] = synced();
    applyWorkbookPatchOpsToYDoc(ada, [
      { op: "set_cell", sheetId: "sheet-1", cell: "B1", input: "=Budget!A1" },
    ]);
    const before = Y.encodeStateVector(ada);
    const cellsBefore = ada.getMap(workbookCellsMapName("sheet-1")).toJSON();
    applyWorkbookPatchOpsToYDoc(ada, [{ op: "rename_sheet", sheetId: "sheet-2", name: "Plan" }]);
    // One new item: the name entry that replaces the old one.
    expect(Y.decodeUpdate(Y.encodeStateAsUpdate(ada, before)).structs).toHaveLength(1);
    expect(ada.getMap(workbookCellsMapName("sheet-1")).toJSON()).toEqual(cellsBefore);
    expect(ada.getMap(workbookSheetMapName("sheet-2")).get("name")).toBe("Plan");
  });
});

describe("the shortest length of a stored formula", () => {
  it("counts each sheet it names as one character, whatever its id or name", () => {
    for (const formula of [
      "=Summary!A1+'Q1 Budget'!B2",
      "=SUM('It''s'!A1:A3)",
      "=SUM(Summary:Data!A1)",
      '="Data!A1"&Data!A1',
      "=1+2",
    ]) {
      const shortest = sheets.map(({ sheetId }) => ({ sheetId, name: "S" }));
      const expected = idRefsToSheetNames(sheetNamesToIdRefs(formula, sheets), shortest).formula;
      expect(shortestFormulaLength(sheetNamesToIdRefs(formula, sheets), 8_192)).toBe(
        expected.length,
      );
    }
  });

  it("stops counting past the limit", () => {
    expect(shortestFormulaLength("x".repeat(1_000), 10)).toBe(11);
  });
});
