import { type StudioSheetsWorkbook, validateStudioSheetsWorkbook } from "@zeke/shared/studioSheets";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  applyWorkbookCommentAnchorToYDoc,
  applyWorkbookPatchOpsToYDoc,
  extractWorkbookBlocks,
  inspectWorkbookUpdateFormat,
  readWorkbookCommentAnchors,
  readWorkbookFromYDoc,
  stripWorkbookCommentAnchorsFromYjsUpdate,
  workbookCommentAnchorFor,
  workbookFormatVersionKey,
  workbookFromYjsUpdate,
  workbookRootNames,
  workbookToYjsUpdate,
} from "../src/workbook.ts";
import * as editing from "../src/workbookEditing.ts";
import { workbookRootTypes } from "../src/workbookEditing.ts";
import { workbookCellsMapName, workbookSheetMapName } from "../src/workbookYjsLayout.ts";

/**
 * A Space workbook's comment anchors (`workbookCommentAnchors.ts`): only
 * where a comment stands is in the workbook, outside its sheets, so
 * readers, writers and undo leave anchors alone, renaming a sheet keeps
 * them, deleting it leaves them out, and a copy carries none.
 */

const commentA = "aaaaaaaa-1111-4111-8111-111111111111";
const commentB = "bbbbbbbb-2222-4222-8222-222222222222";
const commentC = "cccccccc-3333-4333-8333-333333333333";

const valid = (workbook: unknown): StudioSheetsWorkbook => {
  const result = validateStudioSheetsWorkbook(workbook);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.value;
};

const forecast = valid({
  schemaVersion: 1,
  sheets: [
    {
      sheetId: "sheet-1",
      name: "Summary",
      index: 0,
      frozenRows: 1,
      columnWidths: { "1": 120 },
      cells: {
        A1: { input: "Region", style: { bold: true } },
        B2: { input: "=Data!A1*2", numberFormat: "$#,##0.00" },
        B3: { input: "40" },
      },
    },
    { sheetId: "sheet:2", name: "Data", index: 1, cells: { A1: { input: "1" } } },
  ],
  namedRanges: [{ name: "Budget", formula: "Summary!$B$2:$B$3" }],
  charts: [
    {
      id: "chart-1",
      sheetId: "sheet-1",
      kind: "bar",
      categoriesRange: "A2:A3",
      seriesRanges: [{ id: "s1", name: "Total", range: "B2:B3" }],
    },
  ],
});

const docOf = (workbook: StudioSheetsWorkbook = forecast): Y.Doc => {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, workbookToYjsUpdate(workbook));
  return ydoc;
};

/** `ydoc` with a cell anchor on Summary, a range on Summary and a cell on Data. */
const anchoredDoc = () => {
  const ydoc = docOf();
  expect(
    applyWorkbookCommentAnchorToYDoc(ydoc, { sheetId: "sheet-1", start: "B3" }, commentA),
  ).not.toBeNull();
  expect(
    applyWorkbookCommentAnchorToYDoc(
      ydoc,
      { sheetId: "sheet-1", start: "A1", end: "B3" },
      commentB,
    ),
  ).not.toBeNull();
  expect(
    applyWorkbookCommentAnchorToYDoc(ydoc, { sheetId: "sheet:2", start: "A1" }, commentC),
  ).not.toBeNull();
  return ydoc;
};

const containsText = (bytes: Uint8Array, text: string) =>
  Buffer.from(bytes).toString("latin1").includes(text);

describe("anchoring a comment on a workbook", () => {
  it("writes only the anchor, outside the sheets, and reads back where each stands", () => {
    const ydoc = docOf();
    const workbookBefore = readWorkbookFromYDoc(ydoc);
    const base = Y.encodeStateAsUpdate(ydoc);
    const updates: Array<Uint8Array> = [];
    ydoc.on("update", (update: Uint8Array) => updates.push(update));

    const delta = applyWorkbookCommentAnchorToYDoc(
      ydoc,
      { sheetId: "sheet-1", start: "B2", end: "C4" },
      commentB,
    );
    expect(delta).not.toBeNull();
    expect(updates).toHaveLength(1);
    expect(updates[0]).toEqual(delta);

    // The delta, applied to another copy of the workbook, adds only the anchor.
    const other = new Y.Doc();
    Y.applyUpdate(other, base);
    Y.applyUpdate(other, delta!);
    expect(readWorkbookFromYDoc(other)).toEqual(workbookBefore);
    expect([...other.getMap(workbookRootNames.commentAnchors).keys()]).toEqual([commentB]);
    expect(readWorkbookCommentAnchors(other)).toEqual(
      new Map([[commentB, { sheetId: "sheet-1", start: "B2", end: "C4" }]]),
    );
    expect(readWorkbookFromYDoc(ydoc)).toEqual(workbookBefore);
  });

  it("reads cell and range anchors", () => {
    const places = readWorkbookCommentAnchors(anchoredDoc());
    expect(places.get(commentA)).toEqual({ sheetId: "sheet-1", start: "B3", end: null });
    expect(places.get(commentB)).toEqual({ sheetId: "sheet-1", start: "A1", end: "B3" });
    expect(places.get(commentC)).toEqual({ sheetId: "sheet:2", start: "A1", end: null });
  });

  it("stores a range top-left first, and a range of one cell as that cell", () => {
    const ydoc = docOf();
    const corners = [
      { start: "D7", end: "B3", stored: { start: "B3", end: "D7" } },
      { start: "D3", end: "B7", stored: { start: "B3", end: "D7" } },
      { start: "B7", end: "D3", stored: { start: "B3", end: "D7" } },
      { start: "C5", end: "C5", stored: { start: "C5" } },
      { start: "A1", end: "SR50000", stored: { start: "A1", end: "SR50000" } },
    ];
    for (const [index, { start, end, stored }] of corners.entries()) {
      const commentId = `comment-${index}`;
      expect(
        applyWorkbookCommentAnchorToYDoc(ydoc, { sheetId: "sheet-1", start, end }, commentId),
      ).not.toBeNull();
      expect(ydoc.getMap(workbookRootNames.commentAnchors).get(commentId)).toEqual({
        sheetId: "sheet-1",
        ...stored,
      });
    }
  });

  it("refuses a target that is not in the workbook, leaving it untouched", () => {
    const ydoc = docOf();
    // A sheet whose map is there but that the order never lists.
    ydoc.getMap(workbookSheetMapName("sheet-unlisted")).set("name", "Ghost");
    const before = Y.encodeStateAsUpdate(ydoc);
    const refused = [
      { sheetId: "sheet-missing", start: "A1" },
      { sheetId: "sheet-unlisted", start: "A1" },
      // Ids no workbook holds.
      { sheetId: "s".repeat(129), start: "A1" },
      { sheetId: "sheet/../1", start: "A1" },
      { sheetId: "__proto__", start: "A1" },
      { sheetId: "", start: "A1" },
      // Addresses that are not canonical A1 inside the grid.
      { sheetId: "sheet-1", start: "b3" },
      { sheetId: "sheet-1", start: "$B$3" },
      { sheetId: "sheet-1", start: "B3:C4" },
      { sheetId: "sheet-1", start: "A0" },
      { sheetId: "sheet-1", start: "A50001" },
      { sheetId: "sheet-1", start: "SS1" },
      { sheetId: "sheet-1", start: "" },
      { sheetId: "sheet-1", start: "A1", end: "x".repeat(10_000) },
      { sheetId: "sheet-1", start: "A1", end: "a2" },
    ];
    for (const anchor of refused) {
      expect(applyWorkbookCommentAnchorToYDoc(ydoc, anchor, commentA)).toBeNull();
    }
    const cell = { sheetId: "sheet-1", start: "A1" };
    expect(applyWorkbookCommentAnchorToYDoc(ydoc, cell, "c".repeat(65))).toBeNull();
    expect(applyWorkbookCommentAnchorToYDoc(ydoc, cell, "")).toBeNull();
    expect(Y.encodeStateAsUpdate(ydoc)).toEqual(before);
    expect(ydoc.share.has(workbookRootNames.commentAnchors)).toBe(false);
  });

  it("stores only the checked fields, never others sent with them", () => {
    const ydoc = docOf();
    const anchor = { sheetId: "sheet-1", start: "B3", body: "SECRET COMMENT BODY" };
    const delta = applyWorkbookCommentAnchorToYDoc(ydoc, anchor, commentA);
    expect(delta).not.toBeNull();
    expect(containsText(delta!, "SECRET")).toBe(false);
    expect(ydoc.getMap(workbookRootNames.commentAnchors).get(commentA)).toEqual({
      sheetId: "sheet-1",
      start: "B3",
    });
  });

  it("never moves a comment's anchor once it has one", () => {
    const ydoc = docOf();
    expect(
      applyWorkbookCommentAnchorToYDoc(ydoc, { sheetId: "sheet-1", start: "B3" }, commentA),
    ).not.toBeNull();
    const before = Y.encodeStateAsUpdate(ydoc);
    expect(
      applyWorkbookCommentAnchorToYDoc(ydoc, { sheetId: "sheet:2", start: "A1" }, commentA),
    ).toBeNull();
    expect(Y.encodeStateAsUpdate(ydoc)).toEqual(before);
    expect(readWorkbookCommentAnchors(ydoc).get(commentA)?.sheetId).toBe("sheet-1");
  });

  it("leaves out stored entries that are not a cell or range of a live sheet", () => {
    const ydoc = anchoredDoc();
    const anchors = ydoc.getMap(workbookRootNames.commentAnchors);
    anchors.set("bad-1", { sheetId: "sheet-1", start: "b3" });
    anchors.set("bad-2", { sheetId: "sheet-missing", start: "A1" });
    anchors.set("bad-3", "sheet-1!A1");
    anchors.set("bad-4", { sheetId: "sheet-1", start: "A1", end: 7 });
    expect([...readWorkbookCommentAnchors(ydoc).keys()].toSorted()).toEqual(
      [commentA, commentB, commentC].toSorted(),
    );
  });
});

describe("the anchor a new comment asks for", () => {
  it("names the cell or the range top-left first, which the room accepts", () => {
    const ydoc = docOf();
    const before = Y.encodeStateAsUpdate(ydoc);
    expect(workbookCommentAnchorFor(ydoc, { sheetId: "sheet-1", start: "B3" })).toEqual({
      sheetId: "sheet-1",
      start: "B3",
    });
    expect(workbookCommentAnchorFor(ydoc, { sheetId: "sheet-1", start: "B3", end: "B3" })).toEqual({
      sheetId: "sheet-1",
      start: "B3",
    });
    const range = workbookCommentAnchorFor(ydoc, { sheetId: "sheet:2", start: "C9", end: "A1" });
    expect(range).toEqual({ sheetId: "sheet:2", start: "A1", end: "C9" });
    // Reading never writes the workbook.
    expect(Y.encodeStateAsUpdate(ydoc)).toEqual(before);
    expect(ydoc.share.has(workbookRootNames.commentAnchors)).toBe(false);

    expect(applyWorkbookCommentAnchorToYDoc(ydoc, range!, commentB)).not.toBeNull();
    expect(readWorkbookCommentAnchors(ydoc).get(commentB)).toEqual({ ...range, end: "C9" });
  });

  it("is null for a sheet not in the workbook or an address that is not one", () => {
    const ydoc = docOf();
    const refused = [
      { sheetId: "sheet-missing", start: "A1" },
      { sheetId: "sheet/1", start: "A1" },
      { sheetId: "sheet-1", start: "a1" },
      { sheetId: "sheet-1", start: "A1", end: "ZZZZ1" },
    ];
    for (const target of refused) expect(workbookCommentAnchorFor(ydoc, target)).toBeNull();
  });
});

describe("an anchor while people edit the workbook", () => {
  it("stays on its cell through the editor's edits, sent at once with the commenter's", () => {
    const room = docOf();
    const editor = new Y.Doc();
    Y.applyUpdate(editor, Y.encodeStateAsUpdate(room));
    // The editor changes B3 while the room anchors a comment on it.
    expect(
      applyWorkbookPatchOpsToYDoc(editor, [
        { op: "set_cell", sheetId: "sheet-1", cell: "B3", input: "41" },
      ]).ok,
    ).toBe(true);
    const delta = applyWorkbookCommentAnchorToYDoc(
      room,
      { sheetId: "sheet-1", start: "B3" },
      commentA,
    );
    expect(delta).not.toBeNull();
    Y.applyUpdate(editor, delta!);
    Y.applyUpdate(room, Y.encodeStateAsUpdate(editor, Y.encodeStateVector(room)));
    for (const ydoc of [room, editor]) {
      expect(readWorkbookFromYDoc(ydoc).sheets[0]?.cells["B3"]?.input).toBe("41");
      expect(readWorkbookCommentAnchors(ydoc).get(commentA)).toEqual({
        sheetId: "sheet-1",
        start: "B3",
        end: null,
      });
    }
  });

  it("keeps a comment on its sheet when the sheet is renamed or moved", () => {
    const ydoc = anchoredDoc();
    const before = readWorkbookCommentAnchors(ydoc);
    expect(
      applyWorkbookPatchOpsToYDoc(ydoc, [
        { op: "rename_sheet", sheetId: "sheet-1", name: "Overview" },
        { op: "reorder_sheets", sheetIds: ["sheet:2", "sheet-1"] },
      ]).ok,
    ).toBe(true);
    expect(readWorkbookFromYDoc(ydoc).sheets.map((sheet) => sheet.name)).toEqual([
      "Data",
      "Overview",
    ]);
    expect(readWorkbookCommentAnchors(ydoc)).toEqual(before);
  });

  it("leaves out the anchors of a deleted sheet, and keeps their entries", () => {
    const ydoc = anchoredDoc();
    expect(applyWorkbookPatchOpsToYDoc(ydoc, [{ op: "delete_sheet", sheetId: "sheet-1" }]).ok).toBe(
      true,
    );
    expect([...readWorkbookCommentAnchors(ydoc).keys()]).toEqual([commentC]);
    expect(ydoc.getMap(workbookRootNames.commentAnchors).size).toBe(3);
    // A comment cannot be anchored on the deleted sheet either.
    expect(
      applyWorkbookCommentAnchorToYDoc(ydoc, { sheetId: "sheet-1", start: "A1" }, "comment-new"),
    ).toBeNull();
  });
});

/** Whether any transaction `edit` runs on `ydoc` was one that can move an anchor. */
const changedBy = (ydoc: Y.Doc, edit: () => void): boolean => {
  const seen: Array<boolean> = [];
  const listen = (transaction: Y.Transaction) =>
    seen.push(editing.workbookCommentAnchorsChangedBy(transaction));
  ydoc.on("afterTransaction", listen);
  try {
    edit();
  } finally {
    ydoc.off("afterTransaction", listen);
  }
  expect(seen.length).toBeGreaterThan(0);
  return seen.includes(true);
};

describe("which edits can move an anchor", () => {
  it("is false for cell, size, chart and name edits", () => {
    const ydoc = anchoredDoc();
    for (const op of [
      { op: "set_cell", sheetId: "sheet-1", cell: "B3", input: "41" },
      { op: "set_cells", sheetId: "sheet:2", cells: { C4: { input: "x" } } },
      { op: "set_named_range", name: "Other", formula: "Summary!$A$1" },
      { op: "remove_sheet_chart", chartId: "chart-1" },
    ] as const) {
      expect(changedBy(ydoc, () => applyWorkbookPatchOpsToYDoc(ydoc, [op]))).toBe(false);
    }
  });

  it("is true for an anchor added here or in another copy", () => {
    const ydoc = docOf();
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc));
    expect(
      changedBy(ydoc, () =>
        applyWorkbookCommentAnchorToYDoc(ydoc, { sheetId: "sheet-1", start: "B3" }, commentA),
      ),
    ).toBe(true);
    const delta = applyWorkbookCommentAnchorToYDoc(
      other,
      { sheetId: "sheet:2", start: "A1" },
      commentB,
    );
    expect(changedBy(ydoc, () => Y.applyUpdate(ydoc, delta!))).toBe(true);
    expect([...readWorkbookCommentAnchors(ydoc).keys()]).toEqual([commentA, commentB]);
  });

  it("is true for an anchor's entry changed or deleted", () => {
    const ydoc = anchoredDoc();
    const anchors = ydoc.getMap<unknown>(workbookRootNames.commentAnchors);
    expect(changedBy(ydoc, () => anchors.set(commentA, { sheetId: "sheet-1", start: "C3" }))).toBe(
      true,
    );
    expect(changedBy(ydoc, () => anchors.delete(commentB))).toBe(true);
  });

  it("is true for a sheet added, renamed, moved or deleted", () => {
    const ydoc = anchoredDoc();
    for (const op of [
      { op: "add_sheet", sheetId: "sheet-3", name: "More" },
      { op: "rename_sheet", sheetId: "sheet-1", name: "Overview" },
      { op: "reorder_sheets", sheetIds: ["sheet:2", "sheet-1", "sheet-3"] },
      { op: "delete_sheet", sheetId: "sheet-1" },
    ] as const) {
      expect(changedBy(ydoc, () => applyWorkbookPatchOpsToYDoc(ydoc, [op]))).toBe(true);
    }
    expect([...readWorkbookCommentAnchors(ydoc).keys()]).toEqual([commentC]);
  });
});

describe("undo in a workbook with anchors", () => {
  it("never takes an anchor away: it is outside what undo tracks", () => {
    const ydoc = docOf();
    const origin = Symbol("edit");
    const undo = new Y.UndoManager(workbookRootTypes(ydoc), {
      trackedOrigins: new Set([origin]),
    });
    const workbook = readWorkbookFromYDoc(ydoc);
    ydoc.transact(() => {
      applyWorkbookPatchOpsToYDoc(ydoc, [
        { op: "set_cell", sheetId: "sheet-1", cell: "B3", input: "99" },
      ]);
    }, origin);
    // The room's anchor arrives as a remote update.
    const room = new Y.Doc();
    Y.applyUpdate(room, Y.encodeStateAsUpdate(ydoc));
    const delta = applyWorkbookCommentAnchorToYDoc(
      room,
      { sheetId: "sheet-1", start: "B3" },
      commentA,
    );
    Y.applyUpdate(ydoc, delta!, "remote");
    // Even a scope built once the anchors exist leaves them out.
    const types = workbookRootTypes(ydoc);
    expect(types).not.toContain(ydoc.getMap(workbookRootNames.commentAnchors));
    expect(undo.undo()).not.toBeNull();
    expect(readWorkbookFromYDoc(ydoc)).toEqual(workbook);
    expect(readWorkbookCommentAnchors(ydoc).get(commentA)?.start).toBe("B3");
    undo.destroy();
  });
});

describe("a workbook's readers with anchors", () => {
  it("read the same workbook, search text and format, and edits keep the anchors", () => {
    const ydoc = anchoredDoc();
    const update = Y.encodeStateAsUpdate(ydoc);
    const plain = workbookToYjsUpdate(forecast);
    expect(workbookFromYjsUpdate(update)).toEqual(workbookFromYjsUpdate(plain));
    expect(extractWorkbookBlocks(workbookFromYjsUpdate(update))).toEqual(
      extractWorkbookBlocks(workbookFromYjsUpdate(plain)),
    );
    expect(inspectWorkbookUpdateFormat(update)).toEqual(inspectWorkbookUpdateFormat(plain));
    expect(
      applyWorkbookPatchOpsToYDoc(ydoc, [
        { op: "set_cells", sheetId: "sheet-1", cells: { B3: { input: "" }, C9: { input: "x" } } },
      ]).ok,
    ).toBe(true);
    expect(readWorkbookCommentAnchors(ydoc).size).toBe(3);
  });

  it("leave a Studio workbook's round trip as it was: it has no anchors", () => {
    const update = workbookToYjsUpdate(forecast);
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, update);
    expect(ydoc.share.has(workbookRootNames.commentAnchors)).toBe(false);
    expect(readWorkbookCommentAnchors(ydoc).size).toBe(0);
    // Reading the anchors of a workbook without any adds no root.
    expect(ydoc.share.has(workbookRootNames.commentAnchors)).toBe(false);
    expect(stripWorkbookCommentAnchorsFromYjsUpdate(update)).toBe(update);
  });

  it("are the same from the main process's entry", () => {
    expect(editing.applyWorkbookCommentAnchorToYDoc).toBe(applyWorkbookCommentAnchorToYDoc);
    expect(editing.readWorkbookCommentAnchors).toBe(readWorkbookCommentAnchors);
    expect(editing.stripWorkbookCommentAnchorsFromYjsUpdate).toBe(
      stripWorkbookCommentAnchorsFromYjsUpdate,
    );
    expect(editing.workbookCommentAnchorFor).toBe(workbookCommentAnchorFor);
  });
});

/**
 * The roots `names` of `ydoc` but the anchors, as JSON, to compare a copy
 * with its original (a root left empty, as a deleted sheet's cells, is not
 * in the copy's encoded state, and reads as empty there).
 */
const rootsOf = (ydoc: Y.Doc, names: ReadonlyArray<string>) => {
  const roots: Record<string, unknown> = {};
  for (const name of names.toSorted()) {
    if (name === workbookRootNames.commentAnchors) continue;
    roots[name] =
      name === workbookRootNames.sheetOrder || name === workbookRootNames.chartOrder
        ? ydoc.getArray(name).toJSON()
        : ydoc.getMap(name).toJSON();
  }
  return roots;
};

describe("a workbook's copy without anchors", () => {
  it("keeps every sheet, deleted sheet, cell entry, chart, name and format marker, and no comment id", () => {
    const ydoc = anchoredDoc();
    // A format marker, a cell property no reader knows, and a deleted sheet.
    ydoc.getMap(workbookRootNames.meta).set(workbookFormatVersionKey(1), true);
    ydoc.getMap(workbookCellsMapName("sheet-1")).set("B3.futureProperty", { keep: "me" });
    expect(
      applyWorkbookPatchOpsToYDoc(ydoc, [{ op: "add_sheet", sheetId: "sheet-gone", name: "Gone" }])
        .ok,
    ).toBe(true);
    expect(
      applyWorkbookPatchOpsToYDoc(ydoc, [{ op: "delete_sheet", sheetId: "sheet-gone" }]).ok,
    ).toBe(true);
    const update = Y.encodeStateAsUpdate(ydoc);
    for (const commentId of [commentA, commentB, commentC]) {
      expect(containsText(update, commentId)).toBe(true);
    }

    const stripped = stripWorkbookCommentAnchorsFromYjsUpdate(update);
    const copy = new Y.Doc();
    Y.applyUpdate(copy, stripped);
    expect(copy.share.has(workbookRootNames.commentAnchors)).toBe(false);
    expect(readWorkbookCommentAnchors(copy).size).toBe(0);
    for (const commentId of [commentA, commentB, commentC]) {
      expect(containsText(stripped, commentId)).toBe(false);
    }
    expect(containsText(stripped, workbookRootNames.commentAnchors)).toBe(false);
    const names = [...ydoc.share.keys()];
    expect(rootsOf(copy, names)).toEqual(rootsOf(ydoc, names));
    expect(copy.getMap(workbookSheetMapName("sheet-gone")).toJSON()).toEqual({ deleted: true });
    expect(copy.getMap(workbookCellsMapName("sheet-1")).get("B3.futureProperty")).toEqual({
      keep: "me",
    });
    expect(readWorkbookFromYDoc(copy)).toEqual(readWorkbookFromYDoc(ydoc));
    expect(inspectWorkbookUpdateFormat(stripped)).toEqual(inspectWorkbookUpdateFormat(update));
  });

  it("keeps no comment id even once the anchors map was emptied", () => {
    const ydoc = anchoredDoc();
    ydoc.getMap(workbookRootNames.commentAnchors).clear();
    const emptied = Y.encodeStateAsUpdate(ydoc);
    // Yjs keeps a deleted entry's key: the reason the copy is rebuilt.
    expect(containsText(emptied, commentA)).toBe(true);
    const stripped = stripWorkbookCommentAnchorsFromYjsUpdate(emptied);
    expect(containsText(stripped, commentA)).toBe(false);
    expect(workbookFromYjsUpdate(stripped)).toEqual(workbookFromYjsUpdate(emptied));
  });

  it("throws on a root the workbook layout does not write, rather than guess its type", () => {
    const withMap = anchoredDoc();
    withMap.getMap("futureRoot").set("note", "kept");
    expect(() => stripWorkbookCommentAnchorsFromYjsUpdate(Y.encodeStateAsUpdate(withMap))).toThrow(
      /Not a workbook state/,
    );
    const withText = anchoredDoc();
    withText.getText("slides").insert(0, "deck");
    expect(() => stripWorkbookCommentAnchorsFromYjsUpdate(Y.encodeStateAsUpdate(withText))).toThrow(
      /Not a workbook state/,
    );
  });

  it("throws on bytes Yjs cannot apply, and on a state without what it builds on", () => {
    expect(() => stripWorkbookCommentAnchorsFromYjsUpdate(Uint8Array.from([255, 1, 2, 3]))).toThrow(
      /Unexpected end/,
    );
    const ydoc = docOf();
    const before = Y.encodeStateVector(ydoc);
    applyWorkbookPatchOpsToYDoc(ydoc, [
      { op: "set_cell", sheetId: "sheet-1", cell: "B3", input: "41" },
    ]);
    ydoc.getMap(workbookRootNames.commentAnchors).set(commentA, {
      sheetId: "sheet-1",
      start: "B3",
    });
    // Only the latest changes: the edit builds on entries this update lacks.
    expect(() =>
      stripWorkbookCommentAnchorsFromYjsUpdate(Y.encodeStateAsUpdate(ydoc, before)),
    ).toThrow(/Not a whole workbook state/);
    // An anchor alone, after another of the same writer: it waits on that one,
    // so a copy would never see its root, and still holds its comment id.
    const anchored = docOf();
    applyWorkbookCommentAnchorToYDoc(anchored, { sheetId: "sheet-1", start: "A1" }, commentA);
    const afterFirst = Y.encodeStateVector(anchored);
    applyWorkbookCommentAnchorToYDoc(anchored, { sheetId: "sheet-1", start: "A2" }, commentB);
    const second = Y.encodeStateAsUpdate(anchored, afterFirst);
    expect(containsText(second, commentB)).toBe(true);
    expect(() => stripWorkbookCommentAnchorsFromYjsUpdate(second)).toThrow(
      /Not a whole workbook state/,
    );
  });
});
