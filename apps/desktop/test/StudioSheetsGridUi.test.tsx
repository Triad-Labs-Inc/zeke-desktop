// @vitest-environment jsdom
import type {
  StudioDocumentEnvelope,
  StudioDocumentPatchRequest,
  StudioDocumentPatchResult,
  StudioLibraryFile,
  StudioLibraryFileVersion,
  StudioScope,
  StudioSheetsWorkbook,
} from "@zeke/shared";
import {
  applyStudioSheetPatchOps,
  expandA1Range,
  refreshWorkbookChartSpecs,
  resolveStudioSheetChartSpec,
  type StudioSheetCell,
} from "@zeke/shared/studioSheets";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioPreviewPane } from "../src/renderer/components/studio/studio-preview-pane.tsx";
import { StudioSheetsViewer } from "../src/renderer/components/studio/studio-sheets-viewer.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import {
  afterStudioSaves,
  pendingDocSaveCountForTests,
  resetPendingDocSavesForTests,
} from "../src/renderer/lib/studioWorkspaceSwitch.ts";
import type {
  StudioDocumentIpcAnswer,
  StudioLibraryFileSheetsPreviewPayload,
} from "../src/studioIpc.ts";
import { installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();

const scopeA: StudioScope = { accountId: "acct-a", workspaceId: "ws-a" };

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  resetPendingDocSavesForTests();
});

const formatTestNumber = (value: number, numberFormat: string | undefined): string => {
  if (numberFormat === "$#,##0") {
    return `$${Math.round(value).toLocaleString("en-US")}`;
  }
  if (numberFormat === "0.0%") {
    return `${(value * 100).toFixed(1)}%`;
  }
  if (numberFormat === "#,##0") {
    return Math.round(value).toLocaleString("en-US");
  }
  return String(value);
};

/**
 * Pure browser-compatible formula evaluator for jsdom UI tests (real IronCalc WASM
 * evaluation is tested directly in `StudioSheetsEngine.test.ts` and `studioSheetsPreview.test.ts`).
 */
const evaluateTestWorkbook = (workbook: StudioSheetsWorkbook): StudioSheetsWorkbook => {
  const nextSheets = workbook.sheets.map((sheet) => {
    const evaluated: Record<string, StudioSheetCell> = {};
    // Pass 1: evaluate non-formula literals.
    for (const [addr, cell] of Object.entries(sheet.cells)) {
      if (cell.input.startsWith("=")) {
        evaluated[addr] = cell;
        continue;
      }
      const trimmed = cell.input.trim();
      const num = trimmed.length > 0 ? Number(trimmed) : Number.NaN;
      if (Number.isFinite(num)) {
        evaluated[addr] = {
          ...cell,
          value: num,
          formatted: formatTestNumber(num, cell.numberFormat),
        };
      } else {
        evaluated[addr] = {
          ...cell,
          value: cell.input,
          formatted: cell.input,
        };
      }
    }
    // Pass 2: evaluate `=SUM(range)` and `=SUM(range)*k` formulas.
    for (const [addr, cell] of Object.entries(evaluated)) {
      if (!cell.input.startsWith("=")) continue;
      const sumMatch = /^=SUM\(([A-Za-z0-9:$]+)\)(?:\*(\d+(?:\.\d+)?))?$/i.exec(cell.input.trim());
      if (sumMatch === null) continue;
      const refs = expandA1Range(sumMatch[1]!) ?? [];
      let total = 0;
      let propagatedFormat = cell.numberFormat;
      for (const ref of refs) {
        const src = evaluated[ref];
        if (src !== undefined && typeof src.value === "number") {
          total += src.value;
          if (propagatedFormat === undefined && src.numberFormat !== undefined) {
            propagatedFormat = src.numberFormat;
          }
        }
      }
      const multiplier = sumMatch[2] !== undefined ? Number(sumMatch[2]) : 1;
      const result = total * multiplier;
      evaluated[addr] = {
        ...cell,
        value: result,
        formatted: formatTestNumber(result, propagatedFormat),
      };
    }
    return { ...sheet, cells: evaluated };
  });
  return refreshWorkbookChartSpecs({ ...workbook, sheets: nextSheets });
};

const initialBudgetWorkbook: StudioSheetsWorkbook = {
  schemaVersion: 1,
  sheets: [
    {
      sheetId: "sheet-budget",
      name: "Budget",
      index: 0,
      frozenRows: 1,
      frozenCols: 0,
      columnWidths: { "1": 120, "2": 120 },
      cells: {
        A1: { input: "Quarter", style: { bold: true } },
        B1: { input: "Revenue", style: { bold: true, align: "right" } },
        A2: { input: "Q1" },
        B2: { input: "100" },
        A3: { input: "Q2" },
        B3: { input: "150" },
        A4: { input: "Q3" },
        B4: { input: "200" },
        A5: { input: "Q4" },
        B5: { input: "250" },
        A6: { input: "Total", style: { bold: true } },
        B6: { input: "=SUM(B2:B5)", style: { bold: true } },
      },
    },
  ],
  charts: [
    {
      id: "rev-chart",
      sheetId: "sheet-budget",
      kind: "column",
      title: "Quarterly Revenue",
      categoriesRange: "A2:A5",
      seriesRanges: [{ id: "rev", name: "Revenue", range: "B2:B5" }],
      legendPosition: "bottom",
    },
  ],
};

const resolveCharts = (wb: StudioSheetsWorkbook) =>
  wb.charts
    .map((b) => b.spec ?? resolveStudioSheetChartSpec(wb, b))
    .filter((c): c is NonNullable<typeof c> => c !== null);

/**
 * Backs `stubZeke` with real `applyStudioSheetPatchOps`, real chart spec resolution,
 * strict optimistic version-conflict checking, and the browser-compatible formula
 * evaluator (`evaluateTestWorkbook`) so `<StudioPreviewPane>` + `<StudioSheetsViewer>`
 * exercise interactive editing, recalculation, and version concurrency in jsdom.
 * (Real IronCalc WASM worker + Main `Studio` integration runs in `studioSheetsPreview.test.ts`.)
 */
async function setupRealSheetsPreview(seedWorkbook: StudioSheetsWorkbook = initialBudgetWorkbook) {
  const fileId = "file-budget-1";
  let currentWorkbook = evaluateTestWorkbook(seedWorkbook);
  let versionNumber = 1;
  let versionId = "ver-1";
  let patchCalls = 0;
  let nextPatchGate: Promise<void> | null = null;

  const makeFile = (): StudioLibraryFile => ({
    fileId,
    sourceChatId: null,
    projectId: null,
    sourceChatTitle: null,
    origin: "generated",
    relativePath: "Quarterly-Budget.sheets.json",
    storagePath: `library/${fileId}/current/Quarterly-Budget.sheets.json`,
    originalPath: null,
    displayName: "Quarterly-Budget.sheets.json",
    mimeType: "application/json",
    sizeBytes: 4096,
    latestVersionId: versionId,
    createdAt: "2026-12-16T00:00:00Z",
    updatedAt: "2026-12-16T00:00:00Z",
    deletedAt: null,
  });

  const makeVersion = (): StudioLibraryFileVersion => ({
    versionId,
    fileId,
    versionNumber,
    snapshotPath: `library/${fileId}/versions/v${versionNumber}.json`,
    sha256: `sha-${versionNumber}`,
    sizeBytes: 4096,
    pinned: false,
    runId: null,
    createdAt: "2026-12-16T00:00:00Z",
  });

  const makeEnvelope = (wb: StudioSheetsWorkbook): StudioDocumentEnvelope => ({
    schemaVersion: 1,
    kind: "sheets",
    docId: fileId,
    title: "Quarterly Budget",
    elements: [],
    assets: [],
    charts: resolveCharts(wb),
    metadata: {},
    body: { workbook: wb },
  });

  const versionsHistory: Array<StudioLibraryFileVersion> = [makeVersion()];

  const applyPatch = async (
    req: StudioDocumentPatchRequest,
  ): Promise<StudioDocumentIpcAnswer<StudioDocumentPatchResult>> => {
    if (
      (req.expectedBaseVersionId !== undefined && req.expectedBaseVersionId !== versionId) ||
      (req.expectedBaseVersionNumber !== undefined &&
        req.expectedBaseVersionNumber !== versionNumber)
    ) {
      return {
        ok: false,
        error: "version_conflict",
        message: "Document has changed since the version you edited.",
        latestVersion: { versionId, versionNumber },
      };
    }

    let working = currentWorkbook;
    for (const op of req.ops) {
      if (op.op === "replace_body" && "sheetOps" in op.body) {
        const applied = applyStudioSheetPatchOps(working, op.body.sheetOps);
        if (!applied.ok) {
          return { ok: false, error: applied.code, message: applied.message };
        }
        working = applied.workbook;
      }
    }
    currentWorkbook = evaluateTestWorkbook(working);
    const previousVersionNumber = versionNumber;
    versionNumber += 1;
    versionId = `ver-${versionNumber}`;
    const file = makeFile();
    const version = makeVersion();
    versionsHistory.unshift(version);
    return {
      ok: true,
      data: {
        file,
        version,
        previousVersionNumber,
        document: makeEnvelope(currentWorkbook),
      },
    };
  };

  const makePreviewPayload = (): StudioLibraryFileSheetsPreviewPayload => {
    const file = makeFile();
    const version = makeVersion();
    return {
      kind: "sheets",
      fileId,
      versionId,
      versionNumber,
      isLatest: true,
      displayName: file.displayName,
      relativePath: file.relativePath,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
      bytes: new Uint8Array(0),
      file,
      version,
      workbook: currentWorkbook,
      charts: resolveCharts(currentWorkbook),
    };
  };

  const zeke = stubZeke({
    studioHandlers: {
      readStudioLibraryFilePreview: async () => ({
        ok: true as const,
        data: makePreviewPayload(),
      }),
      listStudioLibraryFileVersions: async () => ({
        ok: true as const,
        data: [...versionsHistory],
      }),
      patchStudioDocument: async (req) => {
        patchCalls += 1;
        if (nextPatchGate !== null) {
          const gate = nextPatchGate;
          nextPatchGate = null;
          await gate;
        }
        return applyPatch(req);
      },
    },
  });

  act(() => {
    studioStore.setState({
      scope: scopeA,
      enabled: true,
      snapshotLoaded: true,
      libraryFiles: [makeFile()],
      fileVersionsById: { [fileId]: [...versionsHistory] },
    });
  });

  await act(async () => {
    await studioStore.getState().actions.openFilePreview(fileId, null);
  });

  return {
    fileId,
    initialVersion: versionsHistory[0]!,
    applyPatch,
    zeke,
    getPatchCalls: () => patchCalls,
    getWorkbook: () => currentWorkbook,
    gateNextPatch: () => {
      let release!: () => void;
      nextPatchGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
  };
}

const getCell = (ref: string): HTMLElement => {
  const el = document.querySelector<HTMLElement>(`td[data-cell-ref="${ref}"]`);
  if (el === null) {
    throw new Error(`Cell ${ref} not found in DOM`);
  }
  return el;
};

/** Three edits, the first still on its way as the app moves to another workspace. */
const editThenMoveOn = async () => {
  const sheet = await setupRealSheetsPreview();
  render(<StudioPreviewPane />);
  const release = sheet.gateNextPatch();
  const grid = screen.getByRole("grid", { name: "Spreadsheet Budget" });
  for (const value of ["7", "8", "9"]) {
    fireEvent.keyDown(grid, { key: value });
    fireEvent.keyDown(screen.getByTestId("sheet-cell-editor"), { key: "Enter" });
  }
  await waitFor(() => expect(sheet.getPatchCalls()).toBe(1));
  act(() => studioStore.getState().actions.setScope({ ...scopeA, workspaceId: "ws-b" }));
  release();
  await waitFor(() => expect(sheet.zeke.askToSaveStudioEdits()).toBeNull());
  expect(sheet.getPatchCalls()).toBe(1);
  expect(pendingDocSaveCountForTests()).toBe(1);
  return sheet;
};

/** The sheet with `value` being typed in A2, which holds "Q1". */
const typeInA2 = async (value: string, where: "cell" | "formula bar" = "cell") => {
  const sheet = await setupRealSheetsPreview();
  render(<StudioPreviewPane />);
  fireEvent.doubleClick(getCell("A2"));
  const input =
    where === "cell"
      ? screen.getByTestId("sheet-cell-editor")
      : screen.getByRole("textbox", { name: "Formula bar" });
  fireEvent.change(input, { target: { value } });
  return { ...sheet, input, inFile: () => sheet.getWorkbook().sheets[0]!.cells["A2"]?.input };
};

describe("<StudioSheetsViewer> and <StudioPreviewPane> (#389)", () => {
  it("loads a .sheets.json preview, edits via cell typing & formula bar without double-committing, recalculates, and updates live bound SVG chart", async () => {
    const { getPatchCalls } = await setupRealSheetsPreview();
    render(<StudioPreviewPane />);

    expect(screen.getByTestId("studio-sheets-viewer")).toBeTruthy();
    expect(getCell("B6").textContent).toBe("700");

    // Bound chart renders via <StudioChartSvg> with initial values 100..250.
    const chartCard = screen.getByTestId("sheet-chart-card-rev-chart");
    expect(chartCard.querySelector('[data-value="100"]')).not.toBeNull();
    expect(chartCard.querySelector('[data-value="250"]')).not.toBeNull();

    // Direct typing on B2: select B2, type "4", complete "400", press Enter.
    const grid = screen.getByRole("grid", { name: "Spreadsheet Budget" });
    fireEvent.pointerDown(getCell("B2"), { button: 0 });
    fireEvent.keyDown(grid, { key: "4" });
    const editor = screen.getByTestId("sheet-cell-editor");
    expect(editor instanceof HTMLInputElement ? editor.value : null).toBe("4");
    fireEvent.change(editor, { target: { value: "400" } });
    fireEvent.keyDown(editor, { key: "Enter" });

    // Recalculates B6 (400 + 150 + 200 + 250 = 1000), updates chart, single IPC call, no conflict!
    await waitFor(() => {
      expect(getCell("B2").textContent).toBe("400");
      expect(getCell("B6").textContent).toBe("1000");
    });
    expect(getPatchCalls()).toBe(1);
    expect(screen.queryByTestId("sheets-conflict-banner")).toBeNull();
    expect(
      screen.getByTestId("sheet-chart-card-rev-chart").querySelector('[data-value="400"]'),
    ).not.toBeNull();

    // Formula bar edit on B6: change =SUM(B2:B5) to =SUM(B2:B5)*2 -> 2000.
    fireEvent.pointerDown(getCell("B6"), { button: 0 });
    const formulaBar = screen.getByRole("textbox", { name: "Formula bar" });
    expect(formulaBar instanceof HTMLInputElement ? formulaBar.value : null).toBe("=SUM(B2:B5)");
    fireEvent.focus(formulaBar);
    fireEvent.change(formulaBar, { target: { value: "=SUM(B2:B5)*2" } });
    fireEvent.keyDown(formulaBar, { key: "Enter" });
    await waitFor(() => {
      expect(getCell("B6").textContent).toBe("2000");
    });
    expect(getPatchCalls()).toBe(2);
    expect(screen.queryByTestId("sheets-conflict-banner")).toBeNull();
  }, 15_000);

  it("has its saves waited for before the app quits, one queued behind another too, once it has closed", async () => {
    const { zeke, gateNextPatch, getWorkbook } = await setupRealSheetsPreview();
    render(<StudioPreviewPane />);
    expect(zeke.askToSaveStudioEdits()).not.toBeNull();
    const release = gateNextPatch();
    const grid = screen.getByRole("grid", { name: "Spreadsheet Budget" });
    for (const value of ["7", "8"]) {
      fireEvent.keyDown(grid, { key: value });
      fireEvent.keyDown(screen.getByTestId("sheet-cell-editor"), { key: "Enter" });
    }
    act(() => studioStore.getState().actions.closeFilePreview());
    expect(screen.queryByTestId("studio-sheets-viewer")).toBeNull();
    const asked = zeke.askToSaveStudioEdits();
    expect(asked).not.toBeNull();
    release();
    await asked;
    expect(getWorkbook().sheets[0]!.cells).toMatchObject({
      A1: { input: "7" },
      A2: { input: "8" },
    });
    await waitFor(() => expect(zeke.askToSaveStudioEdits()).toBeNull());
  }, 15_000);

  describe("a cell still being typed in as its editor goes", () => {
    it.each(["cell", "formula bar"] as const)(
      "is saved once before the window closes or the app quits, from the %s",
      async (where) => {
        const { zeke, input, inFile, getPatchCalls } = await typeInA2("Typed", where);
        await act(async () => {
          await zeke.askToSaveStudioEdits();
        });
        expect(inFile()).toBe("Typed");
        fireEvent.blur(input);
        await act(async () => {
          await zeke.askToSaveStudioEdits();
        });
        expect(getPatchCalls()).toBe(1);
      },
    );

    it("is saved in its own workspace before the app moves to another", async () => {
      const { inFile } = await typeInA2("Typed");
      await act(async () => {
        expect(await afterStudioSaves(async () => inFile())).toBe("Typed");
      });
    });

    it("is saved when the pane closes", async () => {
      const { inFile, getPatchCalls } = await typeInA2("Typed");
      act(() => studioStore.getState().actions.closeFilePreview());
      await waitFor(() => expect(inFile()).toBe("Typed"));
      expect(getPatchCalls()).toBe(1);
    });

    it("is not saved once Escape gave it up", async () => {
      const { zeke, input, getPatchCalls } = await typeInA2("Typed");
      fireEvent.keyDown(input, { key: "Escape" });
      await act(async () => {
        await zeke.askToSaveStudioEdits();
      });
      act(() => studioStore.getState().actions.closeFilePreview());
      await waitFor(() => expect(zeke.askToSaveStudioEdits()).toBeNull());
      expect(getPatchCalls()).toBe(0);
    });

    it.each([
      ["what was typed before a composition", "Typed ", "Typed "],
      ["the cell as it was when a composition had nothing before it", "", "Q1"],
    ])("keeps %s", async (_what, before, expected) => {
      const { zeke, input, inFile } = await typeInA2(before);
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: `${before}にほ` } });
      await act(async () => {
        await zeke.askToSaveStudioEdits();
      });
      expect(inFile()).toBe(expected);
    });
  });

  it("saves in its own workspace only, what was queued as the app moved on once it is back", async () => {
    const { zeke, getWorkbook } = await editThenMoveOn();
    act(() => studioStore.getState().actions.setScope(scopeA));
    await waitFor(() =>
      expect(getWorkbook().sheets[0]!.cells).toMatchObject({
        A1: { input: "7" },
        A2: { input: "8" },
        A3: { input: "9" },
      }),
    );
    const patches = zeke.studioCalls.filter((call) => call.name === "patchStudioDocument");
    expect(patches.map((call) => call.args[0])).toMatchObject([
      { expectedScope: scopeA },
      { expectedScope: scopeA },
    ]);
  }, 15_000);

  it("says so when what was queued as the app moved on can no longer be saved", async () => {
    const { applyPatch, fileId, getWorkbook } = await editThenMoveOn();
    await applyPatch({
      fileId,
      expectedBaseVersionNumber: 2,
      ops: [
        {
          op: "replace_body",
          body: {
            sheetOps: [
              { op: "set_cells", sheetId: "sheet-budget", cells: { A2: { input: "Theirs" } } },
            ],
          },
        },
      ],
    });
    vi.spyOn(console, "error").mockImplementationOnce(() => undefined);
    act(() => studioStore.getState().actions.setScope(scopeA));
    await waitFor(() => expect(studioStore.getState().actionError).toContain("could not be saved"));
    expect(getWorkbook().sheets[0]!.cells["A2"]).toMatchObject({ input: "Theirs" });
  }, 15_000);

  it("handles real IME composition without prematurely committing on Enter while composing", async () => {
    const { zeke } = await setupRealSheetsPreview();
    render(<StudioPreviewPane />);

    fireEvent.doubleClick(getCell("A2"));
    const editor = screen.getByTestId("sheet-cell-editor");

    const patchesBefore = zeke.studioCalls.filter((c) => c.name === "patchStudioDocument").length;

    // Start IME composition, type intermediate kana, press Enter (keyCode 229) -> must NOT commit!
    fireEvent.compositionStart(editor);
    fireEvent.change(editor, { target: { value: "にほん" } });
    fireEvent.keyDown(editor, { key: "Enter", keyCode: 229 });

    expect(screen.getByTestId("sheet-cell-editor")).toBeTruthy();
    expect(zeke.studioCalls.filter((c) => c.name === "patchStudioDocument").length).toBe(
      patchesBefore,
    );

    // End composition with final kanji, then press real Enter -> commits cleanly!
    fireEvent.change(editor, { target: { value: "日本" } });
    fireEvent.compositionEnd(editor);
    fireEvent.keyDown(editor, { key: "Enter" });

    await waitFor(() => {
      expect(getCell("A2").textContent).toBe("日本");
    });
  }, 15_000);

  it("supports keyboard navigation, Shift+Arrow selection, Escape cancel without closing preview, Delete, and multi-cell TSV paste", async () => {
    const { zeke } = await setupRealSheetsPreview();
    render(<StudioPreviewPane />);

    const grid = screen.getByRole("grid", { name: "Spreadsheet Budget" });
    fireEvent.pointerDown(getCell("A2"), { button: 0 });
    expect(screen.getByTestId("sheets-selection-ref").textContent).toBe("A2");

    // Shift+ArrowRight & Shift+ArrowDown extends selection to A2:B3 and shows stats.
    fireEvent.keyDown(grid, { key: "ArrowRight", shiftKey: true });
    fireEvent.keyDown(grid, { key: "ArrowDown", shiftKey: true });
    expect(screen.getByTestId("sheets-selection-ref").textContent).toBe("A2:B3");
    expect(screen.getByTestId("sheets-selection-stats").textContent).toContain("Sum 250");

    // Tab moves horizontally from anchor; Escape during cell edit cancels without closing preview!
    fireEvent.pointerDown(getCell("A2"), { button: 0 });
    fireEvent.keyDown(grid, { key: "Tab" });
    expect(screen.getByTestId("sheets-selection-ref").textContent).toBe("B2");

    fireEvent.keyDown(grid, { key: "F2" });
    const editor = screen.getByTestId("sheet-cell-editor");
    fireEvent.change(editor, { target: { value: "99999" } });
    fireEvent.keyDown(editor, { key: "Escape" });

    expect(screen.queryByTestId("sheet-cell-editor")).toBeNull();
    expect(screen.getByTestId("studio-sheets-viewer")).toBeTruthy();
    expect(getCell("B2").textContent).toBe("100");

    // Paste 2x2 TSV range at A2:B3 -> single batched set_cells patch & dependent SUM recalculates!
    fireEvent.pointerDown(getCell("A2"), { button: 0 });
    const patchCallsBeforePaste = zeke.studioCalls.filter(
      (c) => c.name === "patchStudioDocument",
    ).length;

    fireEvent.paste(grid, {
      clipboardData: {
        getData: () => "Jan\t500\r\nFeb\t600",
      },
    });

    await waitFor(() => {
      expect(getCell("A2").textContent).toBe("Jan");
      expect(getCell("B2").textContent).toBe("500");
      expect(getCell("A3").textContent).toBe("Feb");
      expect(getCell("B3").textContent).toBe("600");
      expect(getCell("B6").textContent).toBe("1550"); // 500 + 600 + 200 + 250
    });
    expect(zeke.studioCalls.filter((c) => c.name === "patchStudioDocument").length).toBe(
      patchCallsBeforePaste + 1,
    );

    // Delete clears B2 and recalculates B6 to 1050.
    fireEvent.pointerDown(getCell("B2"), { button: 0 });
    fireEvent.keyDown(grid, { key: "Delete" });
    await waitFor(() => {
      expect(getCell("B2").textContent).toBe("");
      expect(getCell("B6").textContent).toBe("1050");
    });
  }, 15_000);

  it("applies $, %, .0 and .00, text and fill colours to the selection, and sums it in the status bar (D23)", async () => {
    const { getWorkbook } = await setupRealSheetsPreview();
    render(<StudioPreviewPane />);
    const grid = screen.getByRole("grid", { name: "Spreadsheet Budget" });
    // The file has a change before the window does, and the next click starts from what the window shows.
    const cellOf = (ref: string) => {
      const { previewState } = studioStore.getState();
      const shown =
        previewState.status === "ready" && previewState.payload.kind === "sheets"
          ? previewState.payload.workbook.sheets[0]?.cells[ref]
          : undefined;
      expect(shown).toEqual(getWorkbook().sheets[0]?.cells[ref]);
      return shown;
    };
    const formats = () => [cellOf("B2")?.numberFormat, cellOf("B3")?.numberFormat];

    fireEvent.pointerDown(getCell("B2"), { button: 0 });
    fireEvent.keyDown(grid, { key: "ArrowDown", shiftKey: true });
    // The Sum sits at the right of the sheet tabs, not in the formula bar.
    const sum = screen.getByTestId("sheets-selection-stats");
    expect(sum.textContent).toBe("Sum 250");
    expect(sum.parentElement?.querySelector('[role="tablist"]')).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Format as currency" }));
    await waitFor(() => expect(formats()).toEqual(["$#,##0.00", "$#,##0.00"]));
    await screen.findByRole("button", { name: "Format as currency", pressed: true });
    fireEvent.click(screen.getByRole("button", { name: "More decimal places" }));
    await waitFor(() => expect(formats()).toEqual(["$#,##0.000", "$#,##0.000"]));
    fireEvent.click(screen.getByRole("button", { name: "Fewer decimal places" }));
    await waitFor(() => expect(formats()).toEqual(["$#,##0.00", "$#,##0.00"]));
    fireEvent.click(screen.getByRole("button", { name: "Fewer decimal places" }));
    await waitFor(() => expect(formats()).toEqual(["$#,##0.0", "$#,##0.0"]));
    fireEvent.click(screen.getByRole("button", { name: "Format as percent" }));
    await waitFor(() => expect(formats()).toEqual(["0.0%", "0.0%"]));

    fireEvent.click(screen.getByRole("button", { name: "Text colour" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Red" }));
    await waitFor(() => expect(cellOf("B3")?.style?.textColor).toBe("#B4412F"));
    await waitFor(() => expect(getCell("B3").style.color).not.toBe(""));
    fireEvent.click(screen.getByRole("button", { name: "Fill colour" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Yellow" }));
    await waitFor(() => expect(cellOf("B2")?.style?.bgColor).toBe("#FDECC8"));
    fireEvent.click(screen.getByRole("button", { name: "Fill colour" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "No colour" }));
    await waitFor(() => expect(cellOf("B2")?.style?.bgColor).toBeUndefined());
    // Text colour stays; the fill alone went.
    expect(cellOf("B2")?.style?.textColor).toBe("#B4412F");

    // A selection with no number has no Sum.
    fireEvent.pointerDown(getCell("A2"), { button: 0 });
    expect(screen.queryByTestId("sheets-selection-stats")).toBeNull();
  }, 15_000);

  it("applies number formatting, frozen panes, column resize, column filtering on true A1 addresses, and Cmd+Z / Cmd+Shift+Z undo/redo", async () => {
    await setupRealSheetsPreview();
    render(<StudioPreviewPane />);

    const grid = screen.getByRole("grid", { name: "Spreadsheet Budget" });

    // 1. Number format ($#,##0) on B2 -> formatted "$100".
    fireEvent.pointerDown(getCell("B2"), { button: 0 });
    fireEvent.click(screen.getByRole("button", { name: "Number format" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Currency\s*\$1,235$/ }));
    await waitFor(() => {
      expect(getCell("B2").textContent).toBe("$100");
    });

    // 2. Freeze top row & first column -> sticky attributes appear on row 1 and column A.
    fireEvent.click(screen.getByRole("button", { name: "Freeze headers" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Freeze top row & first column" }));
    await waitFor(() => {
      expect(getCell("A1").getAttribute("data-frozen-row")).toBe("true");
      expect(getCell("A1").getAttribute("data-frozen-col")).toBe("true");
      expect(getCell("A2").getAttribute("data-frozen-col")).toBe("true");
    });

    // 3. Column resize drag on column B (+60px from 120 -> 180).
    const resizeHandle = screen.getByTestId("col-resize-handle-B");
    fireEvent.pointerDown(resizeHandle, { clientX: 200 });
    fireEvent.pointerMove(window, { clientX: 260 });
    fireEvent.pointerUp(window, { clientX: 260 });
    await waitFor(() => {
      const colBHeader = document.querySelector<HTMLElement>('th[data-col-header="B"]');
      expect(colBHeader?.style.width).toBe("180px");
    });

    // 4. Column filter: filter Column A by "Q3" -> only row 4 visible below frozen header row 1;
    //    editing B4 while filtered MUST update true address B4 (NOT B2)!
    fireEvent.click(screen.getByRole("button", { name: "Filter column" }));
    const filterInput = screen.getByRole("textbox", { name: "Filter column values" });
    fireEvent.change(filterInput, { target: { value: "Q3" } });

    expect(screen.getByTestId("sheets-filter-count").textContent).toBe("1 of 5 rows");
    expect(document.querySelector('td[data-cell-ref="A2"]')).toBeNull();
    expect(getCell("A4").textContent).toBe("Q3");

    fireEvent.doubleClick(getCell("B4"));
    const editor = screen.getByTestId("sheet-cell-editor");
    fireEvent.change(editor, { target: { value: "500" } });
    fireEvent.keyDown(editor, { key: "Enter" });

    await waitFor(() => {
      expect(getCell("B4").textContent).toBe("500");
    });

    // Clear filter and verify B2 is untouched ("$100"), B4 is "500", and B6 recalculated to "$1,000"!
    fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    await waitFor(() => {
      expect(getCell("B2").textContent).toBe("$100");
      expect(getCell("B4").textContent).toBe("500");
      expect(getCell("B6").textContent).toBe("$1,000");
    });

    // 5. Undo (Cmd+Z) reverts B4 back to 200 and B6 to "$700"; Redo (Cmd+Shift+Z) restores 500 & "$1,000"!
    fireEvent.keyDown(grid, { key: "z", metaKey: true });
    await waitFor(() => {
      expect(getCell("B4").textContent).toBe("200");
      expect(getCell("B6").textContent).toBe("$700");
    });

    fireEvent.keyDown(grid, { key: "z", metaKey: true, shiftKey: true });
    await waitFor(() => {
      expect(getCell("B4").textContent).toBe("500");
      expect(getCell("B6").textContent).toBe("$1,000");
    });
  }, 20_000);

  it("handles conflicting human/agent edits cleanly, reloads latest, and keeps active chat drafts 100% intact", async () => {
    const { applyPatch, fileId, initialVersion } = await setupRealSheetsPreview();

    // User has an active unsent chat draft in the adjacent Studio composer.
    const draftText = "Compare Q4 upside scenario with hiring plan";
    act(() => {
      studioStore.getState().actions.setDraft("chat-active", draftText);
    });

    render(<StudioPreviewPane />);
    expect(getCell("B5").textContent).toBe("250");

    // Agent concurrently edits B5 -> 900 in Main (advancing file to v2).
    const agentPatch = await applyPatch({
      fileId,
      expectedBaseVersionId: initialVersion.versionId,
      expectedBaseVersionNumber: 1,
      ops: [
        {
          op: "replace_body",
          body: {
            sheetOps: [
              { op: "set_cells", sheetId: "sheet-budget", cells: { B5: { input: "900" } } },
            ],
          },
        },
      ],
    });
    expect(agentPatch.ok).toBe(true);

    // Human edits B2 against stale v1 -> Main returns version_conflict!
    fireEvent.doubleClick(getCell("B2"));
    const editor = screen.getByTestId("sheet-cell-editor");
    fireEvent.change(editor, { target: { value: "333" } });
    fireEvent.keyDown(editor, { key: "Enter" });

    const banner = await screen.findByTestId("sheets-conflict-banner");
    expect(banner.textContent).toContain("This sheet changed while you were editing");
    expect(banner.textContent).not.toMatch(/\bv\d/);
    expect(studioStore.getState().draftsByChat["chat-active"]).toBe(draftText);

    // Click Reload latest -> banner clears, agent's v2 data loads (B5=900, B6=1350), draft stays intact!
    fireEvent.click(within(banner).getByRole("button", { name: "Reload latest" }));
    await waitFor(() => {
      expect(screen.queryByTestId("sheets-conflict-banner")).toBeNull();
      expect(getCell("B5").textContent).toBe("900");
      expect(getCell("B6").textContent).toBe("1350");
    });
    expect(studioStore.getState().draftsByChat["chat-active"]).toBe(draftText);
  }, 15_000);

  it("enforces strict read-only mode on historical versions and virtualizes large 5,000-row sheets", async () => {
    const patchSpy = vi.fn<(req: StudioDocumentPatchRequest) => Promise<never>>();

    // Build a 5,000-row x 40-column workbook.
    const bigCells: Record<string, { readonly input: string; readonly value: number }> = {};
    for (let r = 1; r <= 5_000; r += 1) {
      bigCells[`A${r}`] = { input: String(r), value: r };
    }
    bigCells.AN1 = { input: "40", value: 40 };

    const bigWorkbook: StudioSheetsWorkbook = {
      schemaVersion: 1,
      sheets: [{ sheetId: "sheet-big", name: "BigData", index: 0, frozenRows: 1, cells: bigCells }],
      charts: [],
    };

    render(
      <StudioSheetsViewer
        fileId="file-big"
        versionId="ver-1"
        versionNumber={1}
        workbook={bigWorkbook}
        charts={[]}
        readOnly
        onPatchDocument={patchSpy}
        onReloadLatest={async () => undefined}
      />,
    );

    // Read-only badge shown and edits/paste/delete never call onPatchDocument.
    expect(screen.getByTestId("sheets-readonly-badge")).toBeTruthy();
    const grid = screen.getByRole("grid", { name: "Spreadsheet BigData" });
    fireEvent.pointerDown(getCell("A2"), { button: 0 });
    fireEvent.keyDown(grid, { key: "9" });
    fireEvent.keyDown(grid, { key: "Delete" });
    fireEvent.paste(grid, { clipboardData: { getData: () => "123" } });
    expect(screen.queryByTestId("sheet-cell-editor")).toBeNull();
    expect(patchSpy).not.toHaveBeenCalled();

    // Virtualization: 5,000 rows & 40+ cols mount only a small bounded DOM window.
    const renderedRows = grid.querySelectorAll("tbody tr[data-sheet-row]").length;
    const renderedColHeaders = grid.querySelectorAll("thead th[data-col-header]").length;
    expect(renderedRows).toBeGreaterThan(5);
    expect(renderedRows).toBeLessThan(60);
    expect(renderedColHeaders).toBeGreaterThan(3);
    expect(renderedColHeaders).toBeLessThan(25);
  });

  it("supports adding, renaming, switching, and deleting worksheet tabs plus creating and removing bound charts", async () => {
    await setupRealSheetsPreview();
    render(<StudioPreviewPane />);

    // Add a second sheet -> becomes active tab "Sheet2".
    fireEvent.click(screen.getByRole("button", { name: "Add sheet" }));
    // The tab shows with the saved file, and is chosen once the save has answered.
    await screen.findByRole("tab", { name: "Sheet2", selected: true });

    // Rename "Sheet2" -> "Forecast".
    fireEvent.click(screen.getByRole("button", { name: "Rename sheet Sheet2" }));
    const renameInput = screen.getByRole("textbox", { name: "Rename sheet" });
    fireEvent.change(renameInput, { target: { value: "Forecast" } });
    fireEvent.keyDown(renameInput, { key: "Enter" });
    await screen.findByRole("tab", { name: "Forecast", selected: true });

    // Delete "Forecast" -> falls back to "Budget".
    fireEvent.click(screen.getByRole("button", { name: "Delete sheet Forecast" }));
    await waitFor(() => {
      expect(screen.queryByRole("tab", { name: "Forecast" })).toBeNull();
      expect(screen.getByRole("tab", { name: "Budget" }).getAttribute("aria-selected")).toBe(
        "true",
      );
    });

    // Add a second bound line chart via the Charts panel and then remove it.
    fireEvent.click(screen.getByRole("button", { name: "Add chart" }));
    const editor = screen.getByTestId("sheets-chart-editor");
    fireEvent.change(within(editor).getByRole("textbox", { name: "Chart title" }), {
      target: { value: "Revenue Trend" },
    });
    fireEvent.change(within(editor).getByRole("combobox", { name: "Chart type" }), {
      target: { value: "line" },
    });
    fireEvent.click(within(editor).getByRole("button", { name: "Save chart" }));

    const newChartCard = await screen.findByTestId("sheet-chart-card-chart-1");
    expect(newChartCard.querySelector('svg[data-chart-kind="line"]')).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Remove chart Revenue Trend" }));
    await waitFor(() => {
      expect(screen.queryByTestId("sheet-chart-card-chart-1")).toBeNull();
    });
  }, 15_000);

  it("silently refreshes an open sheet when an agent commits a new version without flashing loading or disturbing chat drafts", async () => {
    const { applyPatch, fileId, initialVersion } = await setupRealSheetsPreview();
    const draftText = "Keep my unsent chat message safe";
    act(() => {
      studioStore.getState().actions.setDraft("chat-live", draftText);
    });

    render(<StudioPreviewPane />);
    expect(getCell("B5").textContent).toBe("250");

    // Agent updates B5 -> 800 in Main and Main broadcasts `library_file_upserted`.
    const patched = await applyPatch({
      fileId,
      expectedBaseVersionId: initialVersion.versionId,
      expectedBaseVersionNumber: 1,
      ops: [
        {
          op: "replace_body",
          body: {
            sheetOps: [
              { op: "set_cells", sheetId: "sheet-budget", cells: { B5: { input: "800" } } },
            ],
          },
        },
      ],
    });
    expect(patched.ok).toBe(true);
    if (!patched.ok) return;

    act(() => {
      studioStore.getState().actions.applyChangedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: "scope",
        baseRevision: 0,
        nextRevision: 1,
        patches: [{ kind: "library_file_upserted", file: patched.data.file }],
      });
    });

    // Grid stays mounted (no loading flash) and updates smoothly to B5=800, B6=1250!
    expect(screen.getByTestId("studio-sheets-viewer")).toBeTruthy();
    await waitFor(() => {
      expect(getCell("B5").textContent).toBe("800");
      expect(getCell("B6").textContent).toBe("1250");
    });
    expect(studioStore.getState().draftsByChat["chat-live"]).toBe(draftText);
  }, 15_000);

  it("handles rapid consecutive edits without self-conflict, single-fire Cmd+X cut, filter-safe deletion while scrolled, and sheet deletion pruning Undo", async () => {
    const { gateNextPatch, getPatchCalls, getWorkbook } = await setupRealSheetsPreview();
    render(<StudioPreviewPane />);

    const grid = screen.getByRole("grid", { name: "Spreadsheet Budget" });

    // 1. Rapid consecutive edits: gate patch #1 (B2 -> 300), immediately edit B3 -> 250 while #1 is in flight.
    const releaseFirst = gateNextPatch();
    fireEvent.pointerDown(getCell("B2"), { button: 0 });
    fireEvent.keyDown(grid, { key: "3" });
    const ed1 = screen.getByTestId("sheet-cell-editor");
    fireEvent.change(ed1, { target: { value: "300" } });
    fireEvent.keyDown(ed1, { key: "Enter" });

    // Selection moved to B3 while patch #1 is still pending.
    fireEvent.keyDown(grid, { key: "2" });
    const ed2 = screen.getByTestId("sheet-cell-editor");
    fireEvent.change(ed2, { target: { value: "250" } });
    fireEvent.keyDown(ed2, { key: "Enter" });

    releaseFirst();
    await waitFor(() => {
      expect(getCell("B2").textContent).toBe("300");
      expect(getCell("B3").textContent).toBe("250");
    });
    expect(getPatchCalls()).toBe(2);
    expect(screen.queryByTestId("sheets-conflict-banner")).toBeNull();

    // 2. Cmd+X fires a single clear patch after clipboard write succeeds, and a single Cmd+Z restores it.
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async () => undefined },
    });
    fireEvent.pointerDown(getCell("B4"), { button: 0 });
    fireEvent.keyDown(grid, { key: "x", metaKey: true });
    await waitFor(() => {
      expect(getCell("B4").textContent).toBe("");
    });
    expect(getPatchCalls()).toBe(3);

    fireEvent.keyDown(grid, { key: "z", metaKey: true });
    await waitFor(() => {
      expect(getCell("B4").textContent).toBe("200");
    });

    // 3. Filtering while scrolled down still renders matched rows, and deleting a multi-row
    // selection across visible rows leaves hidden intermediate rows intact.
    fireEvent.scroll(grid, { target: { scrollTop: 3000, scrollLeft: 0 } });
    fireEvent.click(screen.getByRole("button", { name: "Filter column" }));
    const filterInput = screen.getByRole("textbox", { name: "Filter column values" });
    fireEvent.change(filterInput, { target: { value: "Q" } });
    expect(getCell("A2").textContent).toBe("Q1");
    expect(getCell("A5").textContent).toBe("Q4");

    // Filter col A for "Q4" (hides rows 2, 3, 4), select B1 (frozen) + Shift+Click B5 (matched),
    // press Delete -> B5 clears while hidden rows B2, B3, B4 stay untouched!
    fireEvent.change(filterInput, { target: { value: "Q4" } });
    expect(getCell("A5").textContent).toBe("Q4");
    fireEvent.pointerDown(getCell("B1"), { button: 0 });
    fireEvent.pointerDown(getCell("B5"), { button: 0, shiftKey: true });
    fireEvent.keyDown(grid, { key: "Delete" });
    await waitFor(() => {
      expect(getCell("B5").textContent).toBe("");
    });
    expect(getWorkbook().sheets[0]!.cells.B2!.input).toBe("300");
    expect(getWorkbook().sheets[0]!.cells.B3!.input).toBe("250");
    expect(getWorkbook().sheets[0]!.cells.B4!.input).toBe("200");

    // 4. Deleting a sheet prunes its undo entries so Cmd+Z can still undo earlier Budget edits.
    fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    fireEvent.click(screen.getByRole("button", { name: "Add sheet" }));
    await screen.findByRole("tab", { name: "Sheet2", selected: true });
    const grid2 = screen.getByRole("grid", { name: "Spreadsheet Sheet2" });
    fireEvent.pointerDown(getCell("A1"), { button: 0 });
    fireEvent.keyDown(grid2, { key: "9" });
    const edSheet2 = screen.getByTestId("sheet-cell-editor");
    fireEvent.keyDown(edSheet2, { key: "Enter" });
    await waitFor(() => {
      expect(getCell("A1").textContent).toBe("9");
    });
    fireEvent.click(screen.getByRole("button", { name: "Delete sheet Sheet2" }));
    await waitFor(() => {
      expect(screen.queryByRole("tab", { name: "Sheet2" })).toBeNull();
    });
    // Now Cmd+Z skips the pruned Sheet 2 edit and cleanly undoes the Budget B5 clear!
    const budgetGrid = screen.getByRole("grid", { name: "Spreadsheet Budget" });
    fireEvent.keyDown(budgetGrid, { key: "z", metaKey: true });
    await waitFor(() => {
      expect(getCell("B5").textContent).toBe("250");
    });
    expect(screen.queryByTestId("sheets-error-banner")).toBeNull();
  }, 15_000);

  it("preserves queued edits across conflict recovery, scrolls horizontally on Tab/ArrowRight, and moves selection off hidden filtered rows", async () => {
    const { applyPatch, fileId, initialVersion, gateNextPatch, getWorkbook } =
      await setupRealSheetsPreview();
    render(<StudioPreviewPane />);

    const grid = screen.getByRole("grid", { name: "Spreadsheet Budget" });

    // 1. Agent advances sheet to v2 behind the user's back; user queues two cell edits (B2 & B3)
    //    while the first patch is gated. Clicking "Reapply edit" MUST preserve BOTH B2 and B3!
    await applyPatch({
      fileId,
      expectedBaseVersionId: initialVersion.versionId,
      expectedBaseVersionNumber: 1,
      ops: [
        {
          op: "replace_body",
          body: {
            sheetOps: [
              { op: "set_cells", sheetId: "sheet-budget", cells: { B5: { input: "999" } } },
            ],
          },
        },
      ],
    });
    const releaseFirst = gateNextPatch();
    fireEvent.pointerDown(getCell("B2"), { button: 0 });
    fireEvent.keyDown(grid, { key: "7" });
    const ed1 = screen.getByTestId("sheet-cell-editor");
    fireEvent.change(ed1, { target: { value: "777" } });
    fireEvent.keyDown(ed1, { key: "Enter" });

    fireEvent.keyDown(grid, { key: "8" });
    const ed2 = screen.getByTestId("sheet-cell-editor");
    fireEvent.change(ed2, { target: { value: "888" } });
    fireEvent.keyDown(ed2, { key: "Enter" });

    // Edit B2 a second time back to its original value "100" while patch #1 is still gated:
    // conflict recovery must evaluate against the virtual pending workbook and keep "100" (not "777").
    fireEvent.pointerDown(getCell("B2"), { button: 0 });
    fireEvent.keyDown(grid, { key: "1" });
    const ed3 = screen.getByTestId("sheet-cell-editor");
    fireEvent.change(ed3, { target: { value: "100" } });
    fireEvent.keyDown(ed3, { key: "Enter" });

    // Also clear unformatted B4 (`B4: null`) then click Bold during the conflict:
    // Reapply must keep B4 cleared (`""`) with bold: true instead of restoring "200".
    fireEvent.pointerDown(getCell("B4"), { button: 0 });
    fireEvent.keyDown(grid, { key: "Delete" });
    fireEvent.click(screen.getByRole("button", { name: "Bold" }));

    releaseFirst();
    await screen.findByTestId("sheets-conflict-banner");
    fireEvent.click(screen.getByRole("button", { name: "Reapply edit" }));
    await waitFor(() => {
      expect(screen.queryByTestId("sheets-conflict-banner")).toBeNull();
      expect(getWorkbook().sheets[0]!.cells.B2!.input).toBe("100");
      expect(getWorkbook().sheets[0]!.cells.B3!.input).toBe("888");
      expect(getWorkbook().sheets[0]!.cells.B4!.input).toBe("");
      expect(getWorkbook().sheets[0]!.cells.B4!.style?.bold).toBe(true);
      expect(getWorkbook().sheets[0]!.cells.B5!.input).toBe("999");
    });

    // 2. Repeated Tab presses past viewport width scroll horizontally and mount the editor on target col.
    fireEvent.pointerDown(getCell("A2"), { button: 0 });
    for (let i = 0; i < 12; i += 1) {
      fireEvent.keyDown(grid, { key: "Tab" });
    }
    expect(grid.scrollLeft).toBeGreaterThan(0);
    fireEvent.keyDown(grid, { key: "F2" });
    expect(screen.getByTestId("sheet-cell-editor")).toBeTruthy();
    fireEvent.keyDown(screen.getByTestId("sheet-cell-editor"), { key: "Escape" });

    // 3. Pressing Home scrolls back to column A; filtering out the selected row moves selection
    //    to a visible row so pressing F2 still mounts an editor cleanly.
    fireEvent.keyDown(grid, { key: "Home" });
    expect(grid.scrollLeft).toBe(0);
    fireEvent.pointerDown(getCell("A2"), { button: 0 });
    fireEvent.click(screen.getByRole("button", { name: "Filter column" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Filter column values" }), {
      target: { value: "Q4" },
    });
    await waitFor(() => {
      expect(screen.getByTestId("sheets-selection-ref").textContent).toBe("A5");
    });
    fireEvent.keyDown(grid, { key: "F2" });
    expect(screen.getByTestId("sheet-cell-editor")).toBeTruthy();
  }, 15_000);
});
