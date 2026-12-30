// @vitest-environment jsdom
import { workbookToYjsUpdate } from "@zeke/doc-format/workbookEditing";
import { type StudioSheetsWorkbook, studioSheetsSchemaVersion } from "@zeke/shared/studioSheets";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { makeSpaceWorkbook } from "../src/renderer/lib/spaceWorkbook.ts";
import { calcPauseMs, useWorkbookValues } from "../src/renderer/lib/useSpaceWorkbook.ts";
import type { WorkbookCalcAnswer } from "../src/workbookIpc.ts";

/** When a Space workbook's page asks main to calculate (`useWorkbookValues`). */

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const openWorkbook = () => {
  const ydoc = new Y.Doc();
  Y.applyUpdate(
    ydoc,
    workbookToYjsUpdate({
      schemaVersion: studioSheetsSchemaVersion,
      sheets: [{ sheetId: "s-1", name: "Sheet1", index: 0, cells: { A1: { input: "0" } } }],
      charts: [],
    }),
  );
  const workbook = makeSpaceWorkbook(ydoc);
  const type = (input: string) =>
    act(() => {
      workbook.apply([{ op: "set_cell", sheetId: "s-1", cell: "A1", input }]);
    });
  return { workbook, type };
};

const stubCalculation = () => {
  const calculateWorkbook = vi.fn<(value: StudioSheetsWorkbook) => Promise<WorkbookCalcAnswer>>(
    (value) => Promise.resolve({ status: "done", value }),
  );
  vi.stubGlobal("zeke", { calculateWorkbook });
  return { calculateWorkbook };
};

const pass = (millis: number) => act(() => vi.advanceTimersByTimeAsync(millis));

describe("A workbook page asks for its values", () => {
  it("once for a burst of edits", async () => {
    const { calculateWorkbook } = stubCalculation();
    const { workbook, type } = openWorkbook();
    renderHook(() => useWorkbookValues(workbook));
    await pass(calcPauseMs);
    calculateWorkbook.mockClear();
    type("1");
    type("2");
    type("3");
    await pass(calcPauseMs * 2);
    expect(calculateWorkbook).toHaveBeenCalledOnce();
    expect(calculateWorkbook.mock.calls[0]?.[0].sheets[0]?.cells["A1"]?.input).toBe("3");
  });

  it("while edits keep coming faster than the pause", async () => {
    const { calculateWorkbook } = stubCalculation();
    const { workbook, type } = openWorkbook();
    renderHook(() => useWorkbookValues(workbook));
    await pass(calcPauseMs);
    calculateWorkbook.mockClear();
    for (let edit = 1; edit <= 12; edit += 1) {
      type(String(edit));
      await pass(calcPauseMs / 2);
    }
    expect(calculateWorkbook.mock.calls.length).toBeGreaterThanOrEqual(4);
  });
});
