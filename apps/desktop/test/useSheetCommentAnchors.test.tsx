// @vitest-environment jsdom
import {
  applyWorkbookCommentAnchorToYDoc,
  type WorkbookCommentAnchorCells,
  writeWorkbookToYDoc,
} from "@zeke/doc-format/workbookEditing";
import { type StudioSheetsWorkbook, studioSheetsSchemaVersion } from "@zeke/shared/studioSheets";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { useSheetCommentAnchors } from "../src/renderer/lib/useSheetCommentAnchors.ts";

/**
 * Where a workbook's comments stand, read from the window's copy of the
 * workbook (`useSheetCommentAnchors.ts`): again after each local or
 * remote change, and never for a viewer, a private workbook or Studio.
 */

afterEach(cleanup);

const seed: StudioSheetsWorkbook = {
  schemaVersion: studioSheetsSchemaVersion,
  sheets: [
    { sheetId: "sheet-a", name: "Budget", index: 0, cells: { A1: { input: "Revenue" } } },
    { sheetId: "sheet-b", name: "Data", index: 1, cells: {} },
  ],
  charts: [],
};

const workbookDoc = () => {
  const ydoc = new Y.Doc();
  writeWorkbookToYDoc(ydoc, seed);
  return ydoc;
};

/** The room anchors `commentId` in its copy and sends the change, as a remote update. */
const anchorFromRoom = (editor: Y.Doc, commentId: string, anchor: WorkbookCommentAnchorCells) => {
  const room = new Y.Doc();
  Y.applyUpdate(room, Y.encodeStateAsUpdate(editor));
  const delta = applyWorkbookCommentAnchorToYDoc(room, anchor, commentId);
  if (delta === null) throw new Error("The room refused the anchor.");
  Y.applyUpdate(editor, delta, "remote");
};

describe("a workbook's comment anchors in the window", () => {
  it("reads them at once and again after a remote anchor, a rename and a delete", () => {
    const ydoc = workbookDoc();
    anchorFromRoom(ydoc, "c-cell", { sheetId: "sheet-a", start: "B3" });
    const { result } = renderHook(() => useSheetCommentAnchors(ydoc, true));
    expect([...result.current]).toEqual([
      ["c-cell", { sheetId: "sheet-a", start: "B3", end: null }],
    ]);

    act(() => anchorFromRoom(ydoc, "c-range", { sheetId: "sheet-b", start: "D4", end: "B2" }));
    expect(result.current.get("c-range")).toEqual({ sheetId: "sheet-b", start: "B2", end: "D4" });

    // A rename keeps the sheet's id, and so its anchors.
    const renamed = { ...seed, sheets: [{ ...seed.sheets[0]!, name: "Plan" }, seed.sheets[1]!] };
    act(() => writeWorkbookToYDoc(ydoc, renamed));
    expect(result.current.size).toBe(2);

    // A sheet deleted hides its anchors.
    act(() => writeWorkbookToYDoc(ydoc, { ...renamed, sheets: [renamed.sheets[0]!] }));
    expect([...result.current.keys()]).toEqual(["c-cell"]);
  });

  it("keeps the same map while no anchor changes", () => {
    const ydoc = workbookDoc();
    anchorFromRoom(ydoc, "c-cell", { sheetId: "sheet-a", start: "B3" });
    const { result } = renderHook(() => useSheetCommentAnchors(ydoc, true));
    const first = result.current;
    act(() =>
      writeWorkbookToYDoc(ydoc, {
        ...seed,
        sheets: [{ ...seed.sheets[0]!, cells: { A1: { input: "Costs" } } }, seed.sheets[1]!],
      }),
    );
    expect(result.current).toBe(first);
  });

  it("reads and hears nothing when off", () => {
    const ydoc = workbookDoc();
    anchorFromRoom(ydoc, "c-cell", { sheetId: "sheet-a", start: "B3" });
    const on = vi.spyOn(ydoc, "on");
    const share = vi.spyOn(ydoc.share, "has");
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useSheetCommentAnchors(ydoc, enabled),
      { initialProps: { enabled: false } },
    );
    expect(result.current.size).toBe(0);
    expect(on).not.toHaveBeenCalled();
    expect(share).not.toHaveBeenCalled();
    const off = result.current;
    rerender({ enabled: false });
    expect(result.current).toBe(off);

    rerender({ enabled: true });
    expect(result.current.size).toBe(1);
    const unsubscribe = vi.spyOn(ydoc, "off");
    rerender({ enabled: false });
    expect(result.current.size).toBe(0);
    expect(unsubscribe).toHaveBeenCalledWith("afterTransaction", expect.any(Function));
  });

  it("is empty with no workbook open", () => {
    const { result } = renderHook(() => useSheetCommentAnchors(null, true));
    expect(result.current.size).toBe(0);
  });
});
