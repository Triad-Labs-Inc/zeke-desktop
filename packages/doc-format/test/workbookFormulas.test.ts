import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  applyWorkbookPatchOpsToYDoc,
  idRefsToSheetNames,
  readWorkbookFromYDoc,
  sheetNamesToIdRefs,
  workbookToYjsUpdate,
} from "../src/workbook.ts";
import {
  type StudioSheetsFormulaPlace,
  studioMaxRenamedFormulaLength,
  studioMaxSheetFormulaLength,
  studioMaxSheets,
} from "@zeke/shared/studioSheets";
import { formulaFitsAfterRenames, storedFormulaFits } from "../src/workbookFormulas.ts";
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

  it("reads thousands of gone sheets' references, and a kept one, in one linear pass", () => {
    const count = 8_000;
    const parts: Array<string> = [];
    for (let n = 0; n < count; n += 1) parts.push(`'\u0001${n.toString(16).padStart(4, "0")}'!A1`);
    const stored = `=${parts.join("+")}+'\u0001${"73".repeat(5)}'!B2`;
    const started = performance.now();
    const read = idRefsToSheetNames(stored, [{ sheetId: "sssss", name: "Kept" }]);
    const elapsed = performance.now() - started;
    expect(read.formula).toBe(`=${Array.from({ length: count }, () => "#REF!").join("+")}+Kept!B2`);
    expect(read.refersToGoneSheet).toBe(true);
    // Each gone id ref read in its own pass took seconds; one pass takes milliseconds.
    expect(elapsed).toBeLessThan(2000);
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

/** `=A!A1+A!A1+…`, as long as it can be within `length`. */
const formulaOver = (sheetName: string, length: number): string => {
  let formula = `=${sheetName}!A1`;
  while (formula.length + sheetName.length + 4 <= length) formula += `+${sheetName}!A1`;
  return formula;
};

describe("a formula's length after its sheets were renamed or deleted", () => {
  it("measures each sheet it names as one character, whatever its id or name", () => {
    for (const formula of [
      "=Summary!A1+'Q1 Budget'!B2",
      "=SUM('It''s'!A1:A3)",
      "=SUM(Summary:Data!A1)",
      '="Data!A1"&Data!A1',
      "=1+2",
    ]) {
      const shortest = sheets.map(({ sheetId }) => ({ sheetId, name: "S" }));
      const read = idRefsToSheetNames(sheetNamesToIdRefs(formula, sheets), shortest).formula;
      const padded = `${read}&"${"x".repeat(studioMaxSheetFormulaLength - read.length - 3)}"`;
      expect(padded).toHaveLength(studioMaxSheetFormulaLength);
      // The same text with sheets by their real, longer names: past the limit by the renames alone.
      const long = padded.replace(read, formula);
      const names = sheets.map(({ name }) => name);
      expect(formulaFitsAfterRenames(long, names, "cellInput")).toBe(true);
      expect(formulaFitsAfterRenames(`${long}x`, names, "cellInput")).toBe(false);
    }
  });

  // The longest a sheet reference can read: 31 characters, quotes doubled.
  const longName = `x${"'".repeat(29)}x`;
  const renamed = formulaOver("A", studioMaxSheetFormulaLength).replaceAll(
    "A!A1",
    `'${longName.replaceAll("'", "''")}'!A1`,
  );
  const deleted = formulaOver("A", studioMaxSheetFormulaLength).replaceAll("A!A1", "#REF!");
  const unrenamed = `=${"1+".repeat(studioMaxSheetFormulaLength / 2)}1`;
  const cases: ReadonlyArray<{
    readonly what: string;
    readonly text: string;
    readonly place: StudioSheetsFormulaPlace;
    readonly fits: boolean;
  }> = [
    { what: "a formula renames lengthened", text: renamed, place: "cellInput", fits: true },
    {
      what: "a named range renames lengthened",
      text: renamed.slice(1),
      place: "namedRange",
      fits: true,
    },
    { what: "a formula whose sheet was deleted", text: deleted, place: "cellInput", fits: true },
    {
      what: "long text that is not a formula",
      text: `x${renamed}`,
      place: "cellInput",
      fits: false,
    },
    {
      what: "a long formula no rename lengthened",
      text: unrenamed,
      place: "cellInput",
      fits: false,
    },
    {
      what: "a named range no rename lengthened",
      text: unrenamed.slice(1),
      place: "namedRange",
      fits: false,
    },
    {
      what: "text past the longest a rename can make",
      text: `=${"x".repeat(studioMaxRenamedFormulaLength)}`,
      place: "cellInput",
      fits: false,
    },
  ];
  it.each(cases)("fits for $what: $fits", ({ text, place, fits }) => {
    expect(text.length).toBeGreaterThan(studioMaxSheetFormulaLength);
    expect(formulaFitsAfterRenames(text, [longName], place)).toBe(fits);
  });

  it("measures quote-heavy text of the longest length in linear time, however many sheets", () => {
    const names = Array.from({ length: studioMaxSheets }, (_, index) =>
      index === 0 ? "A" : `Sheet ${index}`,
    );
    const formula = `=${"''x".repeat((studioMaxRenamedFormulaLength - 5) / 3)}A!A1`;
    expect(formula.length).toBeLessThanOrEqual(studioMaxRenamedFormulaLength);
    const started = performance.now();
    expect(formulaFitsAfterRenames(formula, names, "cellInput")).toBe(false);
    // Scanning once per sheet, or again from every quote, takes seconds to minutes here.
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("reads a stored formula past the limit the same way", () => {
    const ids = [{ sheetId: "sheet:3", name: longName }];
    expect(storedFormulaFits(sheetNamesToIdRefs(renamed, ids), "cellInput")).toBe(true);
    expect(storedFormulaFits(sheetNamesToIdRefs(`x${renamed}`, ids), "cellInput")).toBe(false);
    expect(storedFormulaFits(unrenamed, "cellInput")).toBe(false);
  });
});
