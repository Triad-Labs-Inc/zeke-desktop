// @vitest-environment jsdom
import type {
  StudioLibraryFile,
  StudioLibraryFileVersion,
  StudioScope,
  StudioSheetsWorkbook,
} from "@zeke/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ParsedXlsxWorkbook } from "../src/office/parseXlsx.ts";
import { XlsxViewer } from "../src/renderer/components/file-preview/xlsx-viewer.tsx";
import { StudioSheetsViewer } from "../src/renderer/components/studio/studio-sheets-viewer.tsx";
import { StudioPreviewPane } from "../src/renderer/components/studio/studio-preview-pane.tsx";
import { officeWork } from "../src/renderer/lib/office/officeClient.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type {
  StudioLibraryFileBinaryPreviewPayload,
  StudioLibraryFileSheetsPreviewPayload,
} from "../src/studioIpc.ts";
import { installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();

const scopeA: StudioScope = { accountId: "acct-a", workspaceId: "ws-a" };
const origParseXlsx = officeWork.parseXlsx;

afterEach(() => {
  officeWork.parseXlsx = origParseXlsx;
  cleanup();
  studioStore.getState().actions.resetForTests();
});

const sampleParsedXlsx: ParsedXlsxWorkbook = {
  sheets: [
    {
      name: "Forecast",
      rowCount: 3,
      colCount: 2,
      frozenRows: 1,
      frozenCols: 0,
      colWidths: { 0: 140, 1: 120 },
      uncachedFormulaCount: 1,
      truncated: false,
      cells: [
        { row: 0, col: 0, ref: "A1", display: "Metric", kind: "string", align: "left" },
        { row: 0, col: 1, ref: "B1", display: "Amount", kind: "string", align: "left" },
        { row: 1, col: 0, ref: "A2", display: "Base", kind: "string", align: "left" },
        { row: 1, col: 1, ref: "B2", display: "$1,000.00", kind: "number", align: "right" },
        { row: 2, col: 0, ref: "A3", display: "Projected", kind: "string", align: "left" },
        {
          row: 2,
          col: 1,
          ref: "B3",
          display: "",
          formula: "=B2*(1+GrowthRate)",
          uncachedFormula: true,
          kind: "empty",
          align: "left",
        },
      ],
    },
  ],
  totalCells: 6,
  truncated: false,
  fidelity: {
    uncachedFormulaCount: 1,
    uncachedFormulaSamples: ["B3"],
    chartCount: 1,
    commentCount: 2,
    threadedCommentCount: 0,
    dataValidationCount: 1,
    conditionalFormattingCount: 0,
    pivotTableCount: 0,
    hasVbaMacros: false,
    externalLinkCount: 0,
    mergedCellCount: 0,
    outOfBoundsRowCount: 0,
    outOfBoundsColCount: 0,
    usesDate1904: false,
    warnings: [
      "1 formula cell has no cached value in this .xlsx file (B3) and cannot be calculated in read-only preview. Edit as Studio Sheet to recalculate with IronCalc.",
      "Workbook contains 1 embedded OOXML chart, which is not shown in read-only preview.",
      "Workbook contains 2 cell comments, which are not shown in read-only preview.",
      "Workbook contains 1 data validation rule, which is not enforced in preview.",
    ],
    importWarnings: [],
  },
  warnings: [
    "1 formula cell has no cached value in this .xlsx file (B3) and cannot be calculated in read-only preview. Edit as Studio Sheet to recalculate with IronCalc.",
    "Workbook contains 1 embedded OOXML chart, which is not shown in read-only preview.",
    "Workbook contains 2 cell comments, which are not shown in read-only preview.",
    "Workbook contains 1 data validation rule, which is not enforced in preview.",
  ],
};

const makeLibraryFile = (overrides: Partial<StudioLibraryFile>): StudioLibraryFile => ({
  fileId: "file-1",
  sourceChatId: null,
  projectId: null,
  sourceChatTitle: null,
  origin: "imported",
  relativePath: "Forecast.xlsx",
  storagePath: "library/file-1/current/Forecast.xlsx",
  originalPath: null,
  displayName: "Forecast.xlsx",
  mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  sizeBytes: 2048,
  latestVersionId: "ver-1",
  createdAt: "2026-04-01T00:00:00.000Z",
  updatedAt: "2026-04-01T00:00:00.000Z",
  deletedAt: null,
  ...overrides,
});

const makeVersion = (overrides: Partial<StudioLibraryFileVersion>): StudioLibraryFileVersion => ({
  versionId: "ver-1",
  fileId: "file-1",
  versionNumber: 1,
  runId: null,
  snapshotPath: "library/file-1/versions/v1",
  sha256: "abc123",
  sizeBytes: 2048,
  pinned: false,
  createdAt: "2026-04-01T00:00:00.000Z",
  ...overrides,
});

const sampleNativeWorkbook: StudioSheetsWorkbook = {
  schemaVersion: 1,
  sheets: [
    {
      sheetId: "sheet-1",
      name: "Summary",
      index: 0,
      cells: {
        A1: { input: "Item", value: "Item", formatted: "Item" },
        B1: { input: "Value", value: "Value", formatted: "Value" },
        A2: { input: "Projected", value: "Projected", formatted: "Projected" },
        B2: { input: "=1000*1.15", value: 1150, formatted: "$1,150.00", numberFormat: "$#,##0.00" },
      },
    },
    {
      sheetId: "sheet-2",
      name: "Inputs",
      index: 1,
      cells: {
        A1: { input: "Rate", value: "Rate", formatted: "Rate" },
        B1: { input: "0.15", value: 0.15, formatted: "15%" },
      },
    },
  ],
  charts: [],
};

describe("Issue #390 · XLSX preview UI, editable import flow, and Sheets XLSX/CSV export controls", () => {
  it("renders uncached formula indicators, OOXML fidelity warnings, and triggers Edit as Studio Sheet in XlsxViewer", async () => {
    officeWork.parseXlsx = vi.fn<(bytes: Uint8Array) => Promise<ParsedXlsxWorkbook>>(
      async () => sampleParsedXlsx,
    );
    const onEditAsSheet = vi.fn<() => Promise<void>>(async () => undefined);

    render(<XlsxViewer bytes={new Uint8Array([1, 2, 3])} zoom={1} onEditAsSheet={onEditAsSheet} />);

    const banner = await screen.findByTestId("xlsx-fidelity-banner");
    expect(banner.textContent).toContain("1 formula cell has no cached value");
    expect(banner.textContent).toContain("1 embedded OOXML chart");
    expect(banner.textContent).toContain("2 cell comments");
    expect(banner.textContent).toContain("1 data validation rule");

    // Uncached formula cell renders explicit Uncached indicator.
    const uncachedBadge = screen.getByTestId("xlsx-uncached-cell");
    expect(uncachedBadge.textContent).toBe("Uncached");

    // Clicking the uncached cell displays its formula and uncached badge in the formula bar.
    fireEvent.click(uncachedBadge.closest("td")!);
    expect(screen.getByTestId("xlsx-selected-uncached-badge").textContent).toBe("Uncached formula");
    const formulaInput = screen.getByLabelText<HTMLInputElement>("Selected cell formula or value");
    expect(formulaInput.value).toBe("=B2*(1+GrowthRate)");

    fireEvent.click(screen.getByRole("button", { name: /Edit as Studio Sheet/i }));
    await waitFor(() => {
      expect(onEditAsSheet).toHaveBeenCalledTimes(1);
    });
  });

  it("imports an editable .sheets.json copy from StudioPreviewPane and displays import fidelity disclosures", async () => {
    officeWork.parseXlsx = vi.fn<(bytes: Uint8Array) => Promise<ParsedXlsxWorkbook>>(
      async () => sampleParsedXlsx,
    );
    const xlsxFile = makeLibraryFile({ fileId: "file-xlsx", displayName: "Forecast.xlsx" });
    const sheetsFile = makeLibraryFile({
      fileId: "file-sheets",
      origin: "generated",
      relativePath: "Forecast.sheets.json",
      displayName: "Forecast.sheets.json",
      mimeType: "application/json",
      latestVersionId: "ver-sheets-1",
    });
    const sheetsVersion = makeVersion({
      versionId: "ver-sheets-1",
      fileId: "file-sheets",
      versionNumber: 1,
    });

    const zeke = stubZeke({
      studioHandlers: {
        listStudioLibraryFileVersions: async ({ fileId }) => ({
          ok: true,
          data: [makeVersion({ fileId })],
        }),
        readStudioLibraryFilePreview: async ({ fileId }) => {
          if (fileId === "file-xlsx") {
            const payload: StudioLibraryFileBinaryPreviewPayload = {
              fileId: "file-xlsx",
              versionId: "ver-1",
              versionNumber: 1,
              isLatest: true,
              displayName: "Forecast.xlsx",
              relativePath: "Forecast.xlsx",
              mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
              sizeBytes: 12,
              bytes: new Uint8Array([80, 75, 3, 4]),
            };
            return { ok: true, data: payload };
          }
          const payload: StudioLibraryFileSheetsPreviewPayload = {
            kind: "sheets",
            fileId: "file-sheets",
            versionId: "ver-sheets-1",
            versionNumber: 1,
            isLatest: true,
            displayName: "Forecast.sheets.json",
            relativePath: "Forecast.sheets.json",
            mimeType: "application/json",
            sizeBytes: 256,
            bytes: new Uint8Array(0),
            file: sheetsFile,
            version: sheetsVersion,
            workbook: sampleNativeWorkbook,
            charts: [],
          };
          return { ok: true, data: payload };
        },
        importStudioSpreadsheetCopy: async () => ({
          ok: true,
          data: {
            file: sheetsFile,
            version: sheetsVersion,
            warnings: [
              "Workbook contains 1 embedded OOXML chart, which is not imported into native Sheets. The original .xlsx file is preserved untouched.",
            ],
          },
        }),
      },
    });

    studioStore.setState({
      scope: scopeA,
      enabled: true,
      libraryFiles: [xlsxFile],
    });

    render(<StudioPreviewPane />);
    await studioStore.getState().actions.openFilePreview("file-xlsx", null);

    await screen.findByTestId("xlsx-fidelity-banner");
    const editButtons = screen.getAllByRole("button", { name: /Edit as Studio Sheet/i });
    fireEvent.click(editButtons[0]!);

    const disclosure = await screen.findByTestId("file-preview-disclosure");
    expect(disclosure.textContent).toContain("Created editable copy Forecast.sheets.json");
    expect(disclosure.textContent).toContain("1 embedded OOXML chart");
    expect(zeke.studioCalls.some((c) => c.name === "importStudioSpreadsheetCopy")).toBe(true);
  });

  it("triggers Export XLSX and Export CSV (with active sheetId) from native Sheets toolbar and shows export disclosures", async () => {
    const sheetsFile = makeLibraryFile({
      fileId: "file-sheets",
      origin: "generated",
      relativePath: "Plan.sheets.json",
      displayName: "Plan.sheets.json",
      mimeType: "application/json",
      latestVersionId: "ver-sheets-1",
    });
    const sheetsVersion = makeVersion({
      versionId: "ver-sheets-1",
      fileId: "file-sheets",
      versionNumber: 1,
    });

    const zeke = stubZeke({
      studioHandlers: {
        listStudioLibraryFileVersions: async () => ({
          ok: true,
          data: [sheetsVersion],
        }),
        readStudioLibraryFilePreview: async () => {
          const payload: StudioLibraryFileSheetsPreviewPayload = {
            kind: "sheets",
            fileId: "file-sheets",
            versionId: "ver-sheets-1",
            versionNumber: 1,
            isLatest: true,
            displayName: "Plan.sheets.json",
            relativePath: "Plan.sheets.json",
            mimeType: "application/json",
            sizeBytes: 256,
            bytes: new Uint8Array(0),
            file: sheetsFile,
            version: sheetsVersion,
            workbook: sampleNativeWorkbook,
            charts: [],
          };
          return { ok: true, data: payload };
        },
        saveStudioDocumentExport: async (req) => ({
          ok: true,
          data: {
            saved: true,
            fileName: req.format === "csv" ? "Plan-Inputs.csv" : "Plan.xlsx",
            warnings:
              req.format === "csv"
                ? [
                    'CSV supports only a single worksheet. Exported "Inputs" only; 1 other sheet was not included.',
                  ]
                : [
                    "1 Studio-native chart cannot be embedded as OOXML charts in .xlsx exports and was not included.",
                  ],
          },
        }),
      },
    });

    studioStore.setState({
      scope: scopeA,
      enabled: true,
      libraryFiles: [sheetsFile],
    });

    render(<StudioPreviewPane />);
    await studioStore.getState().actions.openFilePreview("file-sheets", null);
    await screen.findByTestId("studio-sheets-viewer");

    // Export XLSX
    fireEvent.click(screen.getByRole("button", { name: "Export XLSX" }));
    const xlsxDisclosure = await screen.findByTestId("file-preview-disclosure");
    expect(xlsxDisclosure.textContent).toContain("Exported Plan.xlsx");
    expect(xlsxDisclosure.textContent).toContain("1 Studio-native chart");

    // Switch to second sheet tab ("Inputs") and Export CSV -> passes sheetId: "sheet-2"
    fireEvent.click(screen.getByRole("tab", { name: "Inputs" }));
    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    await waitFor(() => {
      const csvCall = zeke.studioCalls.find((c) => {
        if (c.name !== "saveStudioDocumentExport") {
          return false;
        }
        const arg = c.args[0];
        return typeof arg === "object" && arg !== null && Reflect.get(arg, "format") === "csv";
      });
      expect(csvCall).toBeDefined();
      const firstArg = csvCall?.args[0];
      expect(
        typeof firstArg === "object" && firstArg !== null ? Reflect.get(firstArg, "sheetId") : null,
      ).toBe("sheet-2");
    });

    const csvDisclosure = await screen.findByTestId("file-preview-disclosure");
    expect(csvDisclosure.textContent).toContain('Exported "Inputs" only');

    // Dismissing disclosure hides the banner cleanly.
    fireEvent.click(screen.getByRole("button", { name: "Dismiss compatibility notes" }));
    expect(screen.queryByTestId("file-preview-disclosure")).toBeNull();
  });

  it("copies uncached formula text in XlsxViewer and prevents stale async disclosure races on file switches", async () => {
    const clipboardWrites: Array<string> = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn<(text: string) => Promise<void>>(async (text) => {
          clipboardWrites.push(text);
        }),
      },
    });

    const parsedWithUncached: ParsedXlsxWorkbook = {
      sheets: [
        {
          name: "Forecast",
          rowCount: 2,
          colCount: 2,
          frozenRows: 0,
          frozenCols: 0,
          colWidths: {},
          uncachedFormulaCount: 1,
          truncated: false,
          cells: [
            {
              row: 0,
              col: 0,
              ref: "A1",
              display: "",
              formula: "=B1*2",
              uncachedFormula: true,
              kind: "empty",
              align: "left",
            },
            {
              row: 0,
              col: 1,
              ref: "B1",
              display: "50",
              kind: "number",
              align: "right",
            },
          ],
        },
      ],
      totalCells: 2,
      truncated: false,
      warnings: ["1 formula cell has no cached value in this .xlsx file (A1)."],
      fidelity: {
        uncachedFormulaCount: 1,
        uncachedFormulaSamples: ["A1"],
        chartCount: 0,
        commentCount: 0,
        threadedCommentCount: 0,
        dataValidationCount: 0,
        conditionalFormattingCount: 0,
        pivotTableCount: 0,
        hasVbaMacros: false,
        externalLinkCount: 0,
        mergedCellCount: 0,
        outOfBoundsRowCount: 0,
        outOfBoundsColCount: 0,
        usesDate1904: false,
        warnings: ["1 formula cell has no cached value in this .xlsx file (A1)."],
        importWarnings: ["1 formula cell had no cached value in the original .xlsx file (A1)."],
      },
    };
    officeWork.parseXlsx = async () => parsedWithUncached;

    const { unmount } = render(<XlsxViewer bytes={new Uint8Array([1, 2, 3])} zoom={1} />);
    await screen.findByText("Uncached");
    fireEvent.click(screen.getByRole("button", { name: "Copy cell value" }));
    await waitFor(() => {
      expect(clipboardWrites).toContain("=B1*2");
    });
    unmount();

    // Verify stale async race: switching away while `importSpreadsheetCopy` is in flight
    // does NOT hijack the preview or leak `previewDisclosure` onto the other file, and
    // switching A -> B -> A clears any prior disclosure.
    const xlsxFile = makeLibraryFile({
      fileId: "file-xlsx-race",
      displayName: "Race.xlsx",
      relativePath: "imports/1/Race.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      latestVersionId: "ver-xlsx-1",
    });
    const otherFile = makeLibraryFile({
      fileId: "file-other",
      displayName: "Notes.txt",
      relativePath: "Notes.txt",
      mimeType: "text/plain",
      latestVersionId: "ver-other-1",
    });
    const importedFile = makeLibraryFile({
      fileId: "file-imported",
      displayName: "Race.sheets.json",
      relativePath: "Race.sheets.json",
      mimeType: "application/json",
      latestVersionId: "ver-imported-1",
    });

    let resolveImport!: (value: {
      readonly ok: true;
      readonly data: {
        readonly file: StudioLibraryFile;
        readonly version: StudioLibraryFileVersion;
        readonly warnings: ReadonlyArray<string>;
      };
    }) => void;
    const importPromise = new Promise<{
      readonly ok: true;
      readonly data: {
        readonly file: StudioLibraryFile;
        readonly version: StudioLibraryFileVersion;
        readonly warnings: ReadonlyArray<string>;
      };
    }>((resolve) => {
      resolveImport = resolve;
    });

    stubZeke({
      studioHandlers: {
        listStudioLibraryFileVersions: async (req) => ({
          ok: true,
          data: [
            makeVersion({
              versionId: `ver-${req.fileId}-1`,
              fileId: req.fileId,
              versionNumber: 1,
            }),
          ],
        }),
        readStudioLibraryFilePreview: async (req) => {
          const payload: StudioLibraryFileBinaryPreviewPayload = {
            kind: "bytes",
            fileId: req.fileId,
            versionId: `ver-${req.fileId}-1`,
            versionNumber: 1,
            isLatest: true,
            displayName: req.fileId === "file-other" ? "Notes.txt" : "Race.xlsx",
            relativePath: req.fileId === "file-other" ? "Notes.txt" : "imports/1/Race.xlsx",
            mimeType:
              req.fileId === "file-other"
                ? "text/plain"
                : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            sizeBytes: 3,
            bytes: new Uint8Array([1, 2, 3]),
          };
          return { ok: true, data: payload };
        },
        importStudioSpreadsheetCopy: () => importPromise,
      },
    });

    studioStore.setState({
      scope: scopeA,
      enabled: true,
      libraryFiles: [xlsxFile, otherFile],
    });

    await studioStore.getState().actions.openFilePreview("file-xlsx-race", null);
    const inFlight = studioStore.getState().actions.importSpreadsheetCopy("file-xlsx-race");
    // User switches to `Notes.txt` before import finishes!
    await studioStore.getState().actions.openFilePreview("file-other", null);

    resolveImport({
      ok: true,
      data: {
        file: importedFile,
        version: makeVersion({
          versionId: "ver-imported-1",
          fileId: "file-imported",
          versionNumber: 1,
        }),
        warnings: ["Workbook contains 1 comment."],
      },
    });
    await inFlight;

    expect(studioStore.getState().previewTarget?.fileId).toBe("file-other");
    expect(studioStore.getState().previewDisclosure).toBeNull();
    expect(studioStore.getState().libraryFiles.some((f) => f.fileId === "file-imported")).toBe(
      true,
    );

    // Setting a disclosure on `file-other`, navigating to `file-xlsx-race`, and returning
    // to `file-other` must NOT resurrect the stale disclosure.
    studioStore.setState({
      previewDisclosure: {
        fileId: "file-other",
        versionNumber: null,
        title: "Old disclosure",
        warnings: ["Old warning"],
      },
    });
    await studioStore.getState().actions.openFilePreview("file-xlsx-race", null);
    expect(studioStore.getState().previewDisclosure).toBeNull();
    await studioStore.getState().actions.openFilePreview("file-other", null);
    expect(studioStore.getState().previewDisclosure).toBeNull();
  });

  it("preserves subsequent manual edits after an Undo version conflict and flushes queued edits before export", async () => {
    const initialWb: StudioSheetsWorkbook = {
      schemaVersion: 1,
      sheets: [
        {
          sheetId: "sheet-1",
          name: "Plan",
          index: 0,
          cells: {
            A1: { input: "10", value: 10, formatted: "10" },
            B1: { input: "20", value: 20, formatted: "20" },
          },
        },
      ],
      charts: [],
    };

    const patchCalls: Array<{
      readonly baseVersionId?: string;
      readonly ops: ReadonlyArray<unknown>;
    }> = [];
    let callIdx = 0;
    let resolveUndo!: () => void;
    const undoGate = new Promise<void>((r) => {
      resolveUndo = r;
    });
    let resolveSlowSave!: () => void;
    const slowSaveGate = new Promise<void>((r) => {
      resolveSlowSave = r;
    });
    const exportOrder: Array<string> = [];

    const onPatchDocument = vi.fn<
      (
        req: import("@zeke/shared").StudioDocumentPatchRequest,
      ) => Promise<
        import("../src/studioIpc.ts").StudioDocumentIpcAnswer<
          import("../src/studioIpc.ts").StudioDocumentPatchResult
        >
      >
    >(async (req) => {
      callIdx += 1;
      patchCalls.push({
        ...(req.expectedBaseVersionId !== undefined
          ? { baseVersionId: req.expectedBaseVersionId }
          : {}),
        ops: req.ops,
      });
      if (callIdx === 1) {
        // Initial edit `A1 = 100` succeeds -> version 2.
        const nextWb: StudioSheetsWorkbook = {
          ...initialWb,
          sheets: [
            {
              ...initialWb.sheets[0]!,
              cells: {
                ...initialWb.sheets[0]!.cells,
                A1: { input: "100", value: 100, formatted: "100" },
              },
            },
          ],
        };
        return {
          ok: true,
          data: {
            file: makeLibraryFile({
              fileId: "file-s1",
              displayName: "Plan.sheets.json",
              relativePath: "Plan.sheets.json",
              mimeType: "application/json",
              latestVersionId: "ver-2",
            }),
            version: makeVersion({ versionId: "ver-2", fileId: "file-s1", versionNumber: 2 }),
            previousVersionNumber: 1,
            document: {
              schemaVersion: 1,
              docId: "doc-1",
              kind: "sheets",
              title: "Plan",
              assets: [],
              elements: [],
              charts: [],
              metadata: {
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
              body: { workbook: nextWb },
            },
          },
        };
      }
      if (callIdx === 2) {
        // Undo conflicts against external version 3!
        await undoGate;
        return {
          ok: false,
          error: "version_conflict",
          message: "Workbook changed externally.",
          latestVersion: { versionId: "ver-3", versionNumber: 3, sha256: "abc" },
        };
      }
      if (callIdx === 3) {
        // Reapply should send ONLY the manual edit `B1 = 456` against ver-3 (NOT the stale Undo!).
        await slowSaveGate;
        exportOrder.push("save-completed");
        return {
          ok: true,
          data: {
            file: makeLibraryFile({
              fileId: "file-s1",
              displayName: "Plan.sheets.json",
              relativePath: "Plan.sheets.json",
              mimeType: "application/json",
              latestVersionId: "ver-4",
            }),
            version: makeVersion({ versionId: "ver-4", fileId: "file-s1", versionNumber: 4 }),
            previousVersionNumber: 3,
            document: {
              schemaVersion: 1,
              docId: "doc-1",
              kind: "sheets",
              title: "Plan",
              assets: [],
              elements: [],
              charts: [],
              metadata: {
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
              body: { workbook: initialWb },
            },
          },
        };
      }
      throw new Error(`Unexpected patch call #${callIdx}`);
    });

    const onExportSheet = vi.fn<(format: "xlsx" | "csv", sheetId?: string) => Promise<void>>(
      async () => {
        exportOrder.push("export-started");
      },
    );

    render(
      <StudioSheetsViewer
        fileId="file-s1"
        versionId="ver-1"
        versionNumber={1}
        workbook={initialWb}
        charts={[]}
        title="Plan.sheets.json"
        readOnly={false}
        onPatchDocument={onPatchDocument}
        onReloadLatest={async () => undefined}
        onExportSheet={onExportSheet}
      />,
    );

    const grid = screen.getByRole("grid");
    const formulaInput = screen.getByLabelText("Formula bar");

    // 1. Edit A1 = 100 and commit.
    fireEvent.focus(formulaInput);
    fireEvent.change(formulaInput, { target: { value: "100" } });
    fireEvent.keyDown(formulaInput, { key: "Enter" });
    await waitFor(() => expect(onPatchDocument).toHaveBeenCalledTimes(1));

    // 2. Move to B1, trigger Undo (in flight), and immediately queue B1 = 456!
    fireEvent.keyDown(grid, { key: "ArrowRight" });
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    fireEvent.focus(formulaInput);
    fireEvent.change(formulaInput, { target: { value: "456" } });
    fireEvent.keyDown(formulaInput, { key: "Enter" });

    // Resolve Undo with a version_conflict.
    resolveUndo();
    const reapplyBtn = await screen.findByRole("button", { name: "Reapply edit" });

    // 3. Click Reapply -> starts slow save #3, and immediately click Export CSV while save #3 is in flight!
    fireEvent.click(reapplyBtn);
    await waitFor(() => expect(onPatchDocument).toHaveBeenCalledTimes(3));
    const reappliedPayload = JSON.stringify(patchCalls[2]?.ops ?? []);
    expect(reappliedPayload).toContain('"B1":{"input":"456"}');
    expect(reappliedPayload).not.toContain('"A1":{"input":"10"}');

    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    // Export must wait until slow save #3 completes!
    await new Promise((r) => setTimeout(r, 20));
    expect(onExportSheet).not.toHaveBeenCalled();

    resolveSlowSave();
    await waitFor(() => expect(onExportSheet).toHaveBeenCalledTimes(1));
    expect(exportOrder).toEqual(["save-completed", "export-started"]);
  });

  it("rejects truncated TSV paste with an error and keeps cells intact when Keyboard Cut clipboard write fails", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn<(text: string) => Promise<void>>(async () => {
          throw new Error("clipboard denied");
        }),
      },
    });

    const wb: StudioSheetsWorkbook = {
      schemaVersion: 1,
      sheets: [
        {
          sheetId: "sheet-1",
          name: "Sheet1",
          index: 0,
          cells: { A1: { input: "KeepMe", value: "KeepMe", formatted: "KeepMe" } },
        },
      ],
      charts: [],
    };
    const onPatchDocument = vi.fn<
      (
        req: import("@zeke/shared").StudioDocumentPatchRequest,
      ) => Promise<
        import("../src/studioIpc.ts").StudioDocumentIpcAnswer<
          import("../src/studioIpc.ts").StudioDocumentPatchResult
        >
      >
    >(async () => ({ ok: false, error: "storage_error", message: "should not be called" }));

    render(
      <StudioSheetsViewer
        fileId="file-cut"
        versionId="ver-1"
        versionNumber={1}
        workbook={wb}
        charts={[]}
        title="Cut.sheets.json"
        readOnly={false}
        onPatchDocument={onPatchDocument}
        onReloadLatest={async () => undefined}
      />,
    );

    const grid = screen.getByRole("grid");
    // Keyboard Cut with failing clipboard must NOT clear A1.
    fireEvent.keyDown(grid, { key: "x", metaKey: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(onPatchDocument).not.toHaveBeenCalled();

    // Oversized TSV field (>8192 chars) must show a truncation error instead of silently clipping.
    fireEvent.paste(grid, {
      clipboardData: { getData: () => "x".repeat(8_200) },
    });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("exceeds the maximum paste limit");
    expect(onPatchDocument).not.toHaveBeenCalled();
  });
});
