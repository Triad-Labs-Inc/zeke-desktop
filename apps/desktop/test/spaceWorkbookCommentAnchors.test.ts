import {
  applyWorkbookCommentAnchorToYDoc,
  readWorkbookCommentAnchors,
  type WorkbookCommentAnchorCells,
  workbookRootNames,
  writeWorkbookToYDoc,
} from "@zeke/doc-format/workbookEditing";
import type { StudioSheetsWorkbook } from "@zeke/shared/studioSheets";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { makeSpaceWorkbook } from "../src/renderer/lib/spaceWorkbook.ts";

/**
 * A Space workbook's comment anchors in the editor's copy
 * (`spaceWorkbook.ts`): the room writes them as remote updates, outside
 * the roots undo tracks, so an editor's undo and redo never take one
 * away; renaming a sheet keeps its anchors, and deleting it hides them.
 */

const seed: StudioSheetsWorkbook = {
  schemaVersion: 1,
  sheets: [
    {
      sheetId: "sheet-a",
      name: "Budget",
      index: 0,
      cells: { A1: { input: "Revenue" }, B1: { input: "42" } },
    },
    { sheetId: "sheet-b", name: "Data", index: 1, cells: { A1: { input: "1" } } },
  ],
  charts: [],
};

/** The room's anchor for `commentId`, written in its own copy and delivered as a remote update. */
const anchorFromRoom = (editor: Y.Doc, commentId: string, anchor: WorkbookCommentAnchorCells) => {
  const room = new Y.Doc();
  Y.applyUpdate(room, Y.encodeStateAsUpdate(editor));
  const delta = applyWorkbookCommentAnchorToYDoc(room, anchor, commentId);
  if (delta === null) throw new Error("The room refused the anchor.");
  Y.applyUpdate(editor, delta, "remote");
};

describe("comment anchors in an editor's workbook", () => {
  it("are never undone or redone away, keep a renamed sheet, and hide with a deleted one", () => {
    const ydoc = new Y.Doc();
    writeWorkbookToYDoc(ydoc, seed);
    const workbook = makeSpaceWorkbook(ydoc);

    expect(
      workbook.apply([{ op: "set_cell", sheetId: "sheet-a", cell: "B1", input: "43" }]).ok,
    ).toBe(true);
    anchorFromRoom(ydoc, "comment-cell", { sheetId: "sheet-a", start: "B1" });
    anchorFromRoom(ydoc, "comment-range", { sheetId: "sheet-a", start: "B2", end: "A1" });
    anchorFromRoom(ydoc, "comment-data", { sheetId: "sheet-b", start: "A1" });
    const all = new Map([
      ["comment-cell", { sheetId: "sheet-a", start: "B1", end: null }],
      ["comment-range", { sheetId: "sheet-a", start: "A1", end: "B2" }],
      ["comment-data", { sheetId: "sheet-b", start: "A1", end: null }],
    ]);
    expect(readWorkbookCommentAnchors(ydoc)).toEqual(all);

    // Changing the commented cell, then undoing everything typed.
    expect(
      workbook.apply([{ op: "set_cell", sheetId: "sheet-a", cell: "B1", input: "44" }]).ok,
    ).toBe(true);
    expect(workbook.undo()).toBe(true);
    expect(workbook.undo()).toBe(true);
    expect(workbook.canUndo()).toBe(false);
    expect(workbook.inputs().sheets[0]?.cells["B1"]?.input).toBe("42");
    expect([...ydoc.getMap(workbookRootNames.commentAnchors).keys()].toSorted()).toEqual([
      "comment-cell",
      "comment-data",
      "comment-range",
    ]);
    expect(workbook.redo()).toBe(true);
    expect(readWorkbookCommentAnchors(ydoc)).toEqual(all);

    // Renaming a sheet keeps its anchors; undoing the rename does too.
    expect(workbook.apply([{ op: "rename_sheet", sheetId: "sheet-a", name: "Forecast" }]).ok).toBe(
      true,
    );
    expect(readWorkbookCommentAnchors(ydoc)).toEqual(all);
    expect(workbook.undo()).toBe(true);
    expect(workbook.inputs().sheets[0]?.name).toBe("Budget");
    expect(readWorkbookCommentAnchors(ydoc)).toEqual(all);

    // Deleting a sheet (never undone) hides its anchors and keeps their entries.
    expect(
      workbook.apply([{ op: "delete_sheet", sheetId: "sheet-b" }], { undoable: false }).ok,
    ).toBe(true);
    expect([...readWorkbookCommentAnchors(ydoc).keys()].toSorted()).toEqual([
      "comment-cell",
      "comment-range",
    ]);
    expect(ydoc.getMap(workbookRootNames.commentAnchors).size).toBe(3);
    workbook.destroy();
  });
});
