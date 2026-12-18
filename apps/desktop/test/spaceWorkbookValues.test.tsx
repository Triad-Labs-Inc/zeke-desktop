// @vitest-environment jsdom
import { workbookToYjsUpdate } from "@zeke/doc-format/workbookEditing";
import { type StudioSheetsWorkbook, studioSheetsSchemaVersion } from "@zeke/shared/studioSheets";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { WorkbookCalcAnswer } from "../src/workbookIpc.ts";
import { makeSpaceWorkbook } from "../src/renderer/lib/spaceWorkbook.ts";
import { calcPauseMs, useWorkbookValues } from "../src/renderer/lib/useSpaceWorkbook.ts";

/**
 * A Space workbook's calculated values (`useWorkbookValues`, from PR #482):
 * values are kept per workbook, so switching to another one never lays the
 * first one's values over cells that happen to hold the same inputs.
 */

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** One sheet whose A1 holds `=1+1`: the same input in both workbooks. */
const inputs: StudioSheetsWorkbook = {
  schemaVersion: studioSheetsSchemaVersion,
  sheets: [{ sheetId: "s-1", name: "Sheet1", index: 0, cells: { A1: { input: "=1+1" } } }],
  charts: [],
};

const workbookOf = () => {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, workbookToYjsUpdate(inputs));
  return makeSpaceWorkbook(ydoc);
};

const calculatedAs = (value: number): WorkbookCalcAnswer => ({
  status: "done",
  value: {
    ...inputs,
    sheets: inputs.sheets.map((sheet) => ({
      ...sheet,
      cells: { A1: { input: "=1+1", value, formatted: String(value) } },
    })),
  },
});

describe("A Space workbook's calculated values", () => {
  it("drops the last workbook's values when another opens, until its own come", async () => {
    vi.useFakeTimers();
    const answers: Array<(answer: WorkbookCalcAnswer) => void> = [];
    Object.assign(window, {
      zeke: {
        calculateWorkbook: () =>
          new Promise<WorkbookCalcAnswer>((resolve) => {
            answers.push(resolve);
          }),
      },
    });
    const first = workbookOf();
    const second = workbookOf();
    const { result, rerender } = renderHook(({ workbook }) => useWorkbookValues(workbook), {
      initialProps: { workbook: first },
    });
    await act(() => vi.advanceTimersByTimeAsync(calcPauseMs));
    await act(async () => answers.shift()?.(calculatedAs(2)));
    expect(result.current.shown.sheets[0]?.cells["A1"]?.formatted).toBe("2");

    rerender({ workbook: second });
    // The same input, but nothing of the first workbook's calculation.
    expect(result.current.shown.sheets[0]?.cells["A1"]).toEqual({ input: "=1+1" });
    await act(() => vi.advanceTimersByTimeAsync(calcPauseMs));
    expect(result.current.shown.sheets[0]?.cells["A1"]?.formatted).toBeUndefined();
    await act(async () => answers.shift()?.(calculatedAs(4)));
    expect(result.current.shown.sheets[0]?.cells["A1"]?.formatted).toBe("4");
    first.destroy();
    second.destroy();
  });
});
