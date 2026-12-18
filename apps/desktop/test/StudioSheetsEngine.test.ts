import { assert, describe, it } from "@effect/vitest";
import {
  colIndexToLetters,
  extractSheetsWorkbookFromEnvelope,
  type StudioSheetCell,
  type StudioSheetsWorkbook,
  isSheetsWorkerRequest,
} from "@zeke/shared";
import { Effect, Result } from "effect";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import {
  makeNodeSheetsWorkerFactory,
  makeStudioSheetsEngine,
  type SheetsWorkerFactory,
} from "../src/main/studio/studioSheetsEngine.ts";
import { cleanupTempDirs } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

const numCell = (workbook: StudioSheetsWorkbook, sheetId: string, addr: string): number => {
  const sheet = workbook.sheets.find((s) => s.sheetId === sheetId);
  assert.isDefined(sheet, `sheet "${sheetId}" should exist`);
  const cell = sheet?.cells[addr];
  assert.isDefined(cell, `cell ${sheetId}!${addr} should exist`);
  assert.isUndefined(cell?.error, `cell ${sheetId}!${addr} had formula error: ${cell?.error}`);
  if (typeof cell?.value !== "number") {
    throw new Error(`cell ${sheetId}!${addr} expected numeric value, got ${JSON.stringify(cell)}`);
  }
  return cell.value;
};

const computeBenchmarkRowH = (a: number, b: number, c: number): number => {
  const d = a + b;
  const e = d * c;
  const f = e - a;
  const g = f / 2;
  return a + b + c + d + e + f + g;
};

interface FinancialOracle {
  readonly totalRevenue24m: number;
  readonly totalPayroll24m: number;
  readonly totalInfra24m: number;
  readonly endingCashM24: number;
  readonly minCashBalance: number;
  readonly endingHeadcount: number;
  readonly grossMarginM24: number;
  readonly endingCashSeries: ReadonlyArray<number>;
  readonly netCashFlowSeries: ReadonlyArray<number>;
}

const compute24MonthOracle = (juneEngineerHires: number): FinancialOracle => {
  const baseCustomers = 50;
  const arpu = 400;
  const revMult = 1;
  const baseCloud = 8_000;
  const infraPerCust = 45;
  const loadedEngMonthly = 15_000;
  const nonEngPayroll = 35_000;
  const startingCashM1 = 2_500_000;

  let customers = baseCustomers;
  let headcount = 8;
  let cash = startingCashM1;
  let totalRevenue24m = 0;
  let totalPayroll24m = 0;
  let totalInfra24m = 0;
  let minCashBalance = Number.POSITIVE_INFINITY;
  let lastRev = 0;
  let lastInfra = 0;
  const endingCashSeries: Array<number> = [];
  const netCashFlowSeries: Array<number> = [];

  for (let m = 1; m <= 24; m += 1) {
    if (m > 1) {
      customers = Math.round(customers * 1.08);
    }
    const newHires = m === 6 ? juneEngineerHires : 0;
    if (m > 1) {
      headcount += newHires;
    }
    const rev = customers * arpu * revMult;
    const infra = baseCloud + customers * infraPerCust;
    const payroll = headcount * loadedEngMonthly + nonEngPayroll;
    const netCf = rev - (infra + payroll);
    cash += netCf;

    totalRevenue24m += rev;
    totalPayroll24m += payroll;
    totalInfra24m += infra;
    minCashBalance = Math.min(minCashBalance, cash);
    endingCashSeries.push(cash);
    netCashFlowSeries.push(netCf);
    lastRev = rev;
    lastInfra = infra;
  }

  return {
    totalRevenue24m,
    totalPayroll24m,
    totalInfra24m,
    endingCashM24: cash,
    minCashBalance,
    endingHeadcount: headcount,
    grossMarginM24: (lastRev - lastInfra) / lastRev,
    endingCashSeries,
    netCashFlowSeries,
  };
};

const build24MonthFinancialModel = (): StudioSheetsWorkbook => {
  const revenueCells: Record<string, StudioSheetCell> = {
    A1: { input: "Metric", style: { bold: true } },
    A2: { input: "Customers" },
    A3: { input: "ARPU" },
    A4: { input: "MRR", style: { bold: true } },
  };
  const infraCells: Record<string, StudioSheetCell> = {
    A1: { input: "Metric", style: { bold: true } },
    A2: { input: "Base Cloud" },
    A3: { input: "Compute / Customer" },
    A4: { input: "Total Infra", style: { bold: true } },
  };
  const hiringCells: Record<string, StudioSheetCell> = {
    A1: { input: "Line Item", style: { bold: true } },
    A2: { input: "Engineer Headcount" },
    A3: { input: "Loaded Monthly Cost" },
    A4: { input: "Non-Eng Payroll" },
    A5: { input: "New Engineer Hires" },
    A6: { input: "Total Payroll", style: { bold: true } },
    B3: { input: "15000", numberFormat: "$#,##0" },
  };
  const cashFlowCells: Record<string, StudioSheetCell> = {
    A1: { input: "Metric", style: { bold: true } },
    A2: { input: "Starting Cash" },
    A3: { input: "Revenue" },
    A4: { input: "Total OpEx" },
    A5: { input: "Net Cash Flow" },
    A6: { input: "Ending Cash", style: { bold: true } },
  };

  for (let m = 1; m <= 24; m += 1) {
    const col = colIndexToLetters(m + 1); // B..Y
    const prevCol = colIndexToLetters(m); // A..X
    const label = `M${m}`;

    revenueCells[`${col}1`] = { input: label, style: { bold: true, align: "right" } };
    revenueCells[`${col}2`] = {
      input: m === 1 ? "50" : `=ROUND(${prevCol}2*1.08,0)`,
      numberFormat: "#,##0",
    };
    revenueCells[`${col}3`] = { input: "400", numberFormat: "$#,##0" };
    revenueCells[`${col}4`] = {
      input: `=${col}2*${col}3*Scenarios!$B$2`,
      numberFormat: "$#,##0",
    };

    infraCells[`${col}1`] = { input: label, style: { bold: true, align: "right" } };
    infraCells[`${col}2`] = { input: "8000", numberFormat: "$#,##0" };
    infraCells[`${col}3`] = { input: `=Revenue!${col}2*45`, numberFormat: "$#,##0" };
    infraCells[`${col}4`] = { input: `=${col}2+${col}3`, numberFormat: "$#,##0" };

    hiringCells[`${col}1`] = { input: label, style: { bold: true, align: "right" } };
    hiringCells[`${col}2`] = {
      input: m === 1 ? "8" : `=${prevCol}2+${col}5`,
      numberFormat: "#,##0",
    };
    hiringCells[`${col}4`] = { input: "35000", numberFormat: "$#,##0" };
    hiringCells[`${col}5`] = { input: "0", numberFormat: "#,##0" };
    hiringCells[`${col}6`] = {
      input: `=${col}2*$B$3+${col}4`,
      numberFormat: "$#,##0",
    };

    cashFlowCells[`${col}1`] = { input: label, style: { bold: true, align: "right" } };
    cashFlowCells[`${col}2`] = {
      input: m === 1 ? "2500000" : `=${prevCol}6`,
      numberFormat: "$#,##0",
    };
    cashFlowCells[`${col}3`] = { input: `=Revenue!${col}4`, numberFormat: "$#,##0" };
    cashFlowCells[`${col}4`] = {
      input: `=Infrastructure!${col}4+Hiring!${col}6`,
      numberFormat: "$#,##0",
    };
    cashFlowCells[`${col}5`] = { input: `=${col}3-${col}4`, numberFormat: "$#,##0" };
    cashFlowCells[`${col}6`] = { input: `=${col}2+${col}5`, numberFormat: "$#,##0" };
  }

  return {
    schemaVersion: 1,
    sheets: [
      {
        sheetId: "sheet-summary",
        name: "Summary",
        index: 0,
        frozenRows: 1,
        frozenCols: 1,
        columnWidths: { "1": 220, "2": 160 },
        cells: {
          A1: { input: "KPI", style: { bold: true, bgColor: "#f7f6f3" } },
          B1: { input: "Value", style: { bold: true, align: "right", bgColor: "#f7f6f3" } },
          A2: { input: "24M Total Revenue" },
          B2: { input: "=SUM(Revenue!B4:Y4)", numberFormat: "$#,##0" },
          A3: { input: "24M Total Payroll" },
          B3: { input: "=SUM(Hiring!B6:Y6)", numberFormat: "$#,##0" },
          A4: { input: "24M Total Infra" },
          B4: { input: "=SUM(Infrastructure!B4:Y4)", numberFormat: "$#,##0" },
          A5: { input: "Ending Cash (M24)" },
          B5: { input: "='Cash Flow'!Y6", numberFormat: "$#,##0" },
          A6: { input: "Min Cash Balance" },
          B6: { input: "=MIN('Cash Flow'!B6:Y6)", numberFormat: "$#,##0" },
          A7: { input: "Ending Headcount" },
          B7: { input: "=Hiring!Y2", numberFormat: "#,##0" },
          A8: { input: "Gross Margin (M24)" },
          B8: { input: "=(Revenue!Y4-Infrastructure!Y4)/Revenue!Y4", numberFormat: "0.0%" },
        },
      },
      {
        sheetId: "sheet-revenue",
        name: "Revenue",
        index: 1,
        frozenRows: 1,
        frozenCols: 1,
        cells: revenueCells,
      },
      {
        sheetId: "sheet-infra",
        name: "Infrastructure",
        index: 2,
        frozenRows: 1,
        frozenCols: 1,
        cells: infraCells,
      },
      {
        sheetId: "sheet-hiring",
        name: "Hiring",
        index: 3,
        frozenRows: 1,
        frozenCols: 1,
        cells: hiringCells,
      },
      {
        sheetId: "sheet-cashflow",
        name: "Cash Flow",
        index: 4,
        frozenRows: 1,
        frozenCols: 1,
        cells: cashFlowCells,
      },
      {
        sheetId: "sheet-scenarios",
        name: "Scenarios",
        index: 5,
        cells: {
          A1: { input: "Scenario", style: { bold: true } },
          B1: { input: "Multiplier", style: { bold: true } },
          A2: { input: "Base" },
          B2: { input: "1" },
          A3: { input: "Upside" },
          B3: { input: "1.2" },
          A4: { input: "Downside" },
          B4: { input: "0.85" },
        },
      },
    ],
    charts: [
      {
        id: "cash-runway-chart",
        sheetId: "sheet-cashflow",
        kind: "line",
        title: "24-Month Cash Position",
        categoriesRange: "B1:Y1",
        seriesRanges: [
          { id: "ending-cash", name: "Ending Cash", range: "B6:Y6", color: "#5b6b8c" },
          { id: "net-cf", name: "Net Cash Flow", range: "B5:Y5", color: "#6e8b6a" },
        ],
        valueAxis: { format: "currency", unit: "$" },
        legendPosition: "bottom",
      },
    ],
  };
};

describe("Native Sheets document and isolated IronCalc worker (#388)", () => {
  it.effect(
    "evaluates a 6-sheet 24-month financial model against an independent JS oracle, applies 'hire 3 engineers in June' via targeted patch, updates linked charts, and round-trips identically across save/reopen",
    () =>
      Effect.gen(function* () {
        const harness1 = makeStudioHarness();
        let persistedFileId = "";
        let expectedAfterPatch: StudioSheetsWorkbook | null = null;
        const oracleBaseline = compute24MonthOracle(0);
        const oracleHired = compute24MonthOracle(3);

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const tCreate0 = performance.now();
          const created = yield* studio.createDocument({
            kind: "sheets",
            title: "24-Month Operating Model",
            initialBody: { workbook: build24MonthFinancialModel() },
          });
          const createMs = Math.round(performance.now() - tCreate0);
          assert.isTrue(created.ok, !created.ok ? created.message : "");
          if (!created.ok) return;
          persistedFileId = created.data.file.fileId;
          assert.isTrue(created.data.file.relativePath.endsWith(".sheets.json"));

          const wb1 = extractSheetsWorkbookFromEnvelope(created.data.document);
          assert.isNotNull(wb1);
          if (wb1 === null) return;
          assert.strictEqual(wb1.evaluationSummary?.formulaErrorCount, 0);
          assert.strictEqual(wb1.evaluationSummary?.sheetCount, 6);
          assert.isDefined(wb1.ironCalcSnapshotBase64);

          // Verify baseline KPIs against independent JS oracle.
          assert.closeTo(numCell(wb1, "sheet-summary", "B2"), oracleBaseline.totalRevenue24m, 1e-6);
          assert.closeTo(numCell(wb1, "sheet-summary", "B3"), oracleBaseline.totalPayroll24m, 1e-6);
          assert.closeTo(numCell(wb1, "sheet-summary", "B4"), oracleBaseline.totalInfra24m, 1e-6);
          assert.closeTo(numCell(wb1, "sheet-summary", "B5"), oracleBaseline.endingCashM24, 1e-6);
          assert.closeTo(numCell(wb1, "sheet-summary", "B6"), oracleBaseline.minCashBalance, 1e-6);
          assert.strictEqual(numCell(wb1, "sheet-summary", "B7"), oracleBaseline.endingHeadcount);
          assert.closeTo(numCell(wb1, "sheet-summary", "B8"), oracleBaseline.grossMarginM24, 1e-9);
          assert.strictEqual(
            wb1.sheets[0]!.cells.B8!.formatted,
            `${(oracleBaseline.grossMarginM24 * 100).toFixed(1)}%`,
          );

          // Verify baseline linked chart matches JS oracle.
          assert.strictEqual(created.data.document.charts.length, 1);
          assert.deepStrictEqual(
            created.data.document.charts[0]!.series[0]!.values,
            oracleBaseline.endingCashSeries,
          );

          // Apply targeted agent-style patch: "hire three engineers in June" (Hiring!G5: 0 -> 3).
          const tPatch0 = performance.now();
          const patched = yield* studio.patchDocument({
            fileId: persistedFileId,
            expectedBaseVersionId: created.data.version.versionId,
            expectedBaseVersionNumber: 1,
            ops: [
              {
                op: "replace_body",
                body: {
                  sheetOps: [
                    {
                      op: "set_cells",
                      sheetId: "sheet-hiring",
                      cells: { G5: { input: "3" } },
                    },
                  ],
                },
              },
            ],
          });
          const patchMs = Math.round(performance.now() - tPatch0);
          assert.isTrue(patched.ok, !patched.ok ? patched.message : "");
          if (!patched.ok) return;
          assert.strictEqual(patched.data.version.versionNumber, 2);

          const wb2 = extractSheetsWorkbookFromEnvelope(patched.data.document);
          assert.isNotNull(wb2);
          if (wb2 === null) return;
          assert.strictEqual(wb2.evaluationSummary?.formulaErrorCount, 0);

          // Verify exact cross-sheet delta (+3 eng * $15k * 19 months = +$855,000 payroll, -$855,000 ending cash).
          const payrollDelta =
            numCell(wb2, "sheet-summary", "B3") - numCell(wb1, "sheet-summary", "B3");
          const cashDelta =
            numCell(wb2, "sheet-summary", "B5") - numCell(wb1, "sheet-summary", "B5");
          assert.closeTo(payrollDelta, 855_000, 1e-6);
          assert.closeTo(cashDelta, -855_000, 1e-6);
          assert.closeTo(numCell(wb2, "sheet-summary", "B3"), oracleHired.totalPayroll24m, 1e-6);
          assert.closeTo(numCell(wb2, "sheet-summary", "B5"), oracleHired.endingCashM24, 1e-6);
          assert.closeTo(numCell(wb2, "sheet-summary", "B6"), oracleHired.minCashBalance, 1e-6);
          assert.strictEqual(numCell(wb2, "sheet-summary", "B7"), 11);

          // Verify linked chart values & exported SVG updated automatically.
          assert.deepStrictEqual(
            patched.data.document.charts[0]!.series[0]!.values,
            oracleHired.endingCashSeries,
          );
          assert.deepStrictEqual(
            wb2.charts[0]!.spec?.series[1]!.values,
            oracleHired.netCashFlowSeries,
          );
          const svgExport = yield* studio.exportDocument({
            fileId: persistedFileId,
            format: "svg",
            chartId: "cash-runway-chart",
          });
          assert.isTrue(svgExport.ok);
          if (svgExport.ok) {
            assert.strictEqual(svgExport.data.mimeType, "image/svg+xml");
            assert.include(svgExport.data.contentUtf8 ?? "", `data-chart-id="cash-runway-chart"`);
            assert.include(
              svgExport.data.contentUtf8 ?? "",
              `data-value="${oracleHired.endingCashM24}"`,
            );
          }

          // Reorder sheets and verify stable sheetId chart binding stays intact.
          const reordered = yield* studio.patchDocument({
            fileId: persistedFileId,
            expectedBaseVersionId: patched.data.version.versionId,
            ops: [
              {
                op: "replace_body",
                body: {
                  sheetOps: [
                    {
                      op: "reorder_sheets",
                      sheetIds: [
                        "sheet-cashflow",
                        "sheet-summary",
                        "sheet-revenue",
                        "sheet-infra",
                        "sheet-hiring",
                        "sheet-scenarios",
                      ],
                    },
                  ],
                },
              },
            ],
          });
          assert.isTrue(reordered.ok, !reordered.ok ? reordered.message : "");
          if (!reordered.ok) return;
          expectedAfterPatch = extractSheetsWorkbookFromEnvelope(reordered.data.document);
          assert.isNotNull(expectedAfterPatch);
          assert.strictEqual(expectedAfterPatch?.sheets[0]?.sheetId, "sheet-cashflow");
          assert.deepStrictEqual(
            reordered.data.document.charts[0]!.series[0]!.values,
            oracleHired.endingCashSeries,
          );

          console.log(
            `[StudioSheetsEngine] 24-month 6-sheet oracle: create=${createMs}ms, hire-3-eng-patch=${patchMs}ms`,
          );
        }).pipe(Effect.provide(harness1.layer));

        // Save/reopen test: open a brand-new Studio instance on the same storage/studio roots
        // (fresh SQLite handle + fresh IronCalc worker) and verify exact round-trip & re-eval.
        const harness2 = makeStudioHarness({
          storageRoot: harness1.storageRoot,
          studioRoot: harness1.studioRoot,
        });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const reopened = yield* studio.readDocument({ fileId: persistedFileId });
          assert.isTrue(reopened.ok, !reopened.ok ? reopened.message : "");
          if (!reopened.ok) return;
          const wbReopened = extractSheetsWorkbookFromEnvelope(reopened.data.document);
          assert.isNotNull(wbReopened);
          assert.isNotNull(expectedAfterPatch);
          if (wbReopened === null || expectedAfterPatch === null) return;

          assert.deepStrictEqual(
            wbReopened.sheets.map((s) => ({ sheetId: s.sheetId, name: s.name })),
            expectedAfterPatch.sheets.map((s) => ({ sheetId: s.sheetId, name: s.name })),
          );
          assert.strictEqual(wbReopened.sheets[4]!.cells.G5!.input, "3");
          assert.closeTo(
            numCell(wbReopened, "sheet-summary", "B5"),
            oracleHired.endingCashM24,
            1e-6,
          );
          assert.deepStrictEqual(
            reopened.data.document.charts[0]!.series[0]!.values,
            oracleHired.endingCashSeries,
          );

          // Re-hydrate in a fresh IronCalc worker instance directly and confirm identical values.
          const freshEngine = makeStudioSheetsEngine();
          try {
            const reEval = yield* freshEngine.evaluateWorkbook({
              workbook: wbReopened,
              verifySnapshot: true,
            });
            assert.closeTo(
              numCell(reEval.workbook, "sheet-summary", "B5"),
              oracleHired.endingCashM24,
              1e-6,
            );
            assert.strictEqual(reEval.workbook.evaluationSummary?.formulaErrorCount, 0);
          } finally {
            freshEngine.dispose();
          }
        }).pipe(Effect.provide(harness2.layer));
      }),
  );

  it.effect(
    "rejects malformed workbooks, prototype pollution, corrupt snapshots, and smuggled paths while preserving the last good version and safely capturing formula errors",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          const created = yield* studio.createDocument({
            kind: "sheets",
            title: "Security Workbook",
            initialBody: {
              workbook: {
                schemaVersion: 1,
                sheets: [
                  {
                    sheetId: "s1",
                    name: "Main",
                    index: 0,
                    cells: {
                      A1: { input: "10" },
                      A2: { input: "=A1*5" },
                    },
                  },
                ],
                charts: [],
              },
            },
          });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const fileId = created.data.file.fileId;
          const lastGoodVersionId = created.data.version.versionId;
          const currentAbs = path.join(
            dirs.scopeDir(scopeA),
            ...created.data.file.storagePath.split("/"),
          );
          const lastGoodBytes = readFileSync(currentAbs, "utf8");

          const assertLastGoodIntact = Effect.gen(function* () {
            const versions = yield* store.listLibraryFileVersions(scopeA, fileId);
            assert.strictEqual(versions.length, 1);
            assert.strictEqual(versions[0]!.versionId, lastGoodVersionId);
            assert.strictEqual(readFileSync(currentAbs, "utf8"), lastGoodBytes);
          });

          const rejectInvalid = (body: Readonly<Record<string, unknown>>) =>
            Effect.gen(function* () {
              const res = yield* studio.patchDocument({
                fileId,
                expectedBaseVersionId: lastGoodVersionId,
                ops: [{ op: "replace_body", body }],
              });
              assert.isFalse(res.ok);
              if (!res.ok) assert.strictEqual(res.error, "invalid_payload");
              yield* assertLastGoodIntact;
            });

          // 1. Invalid sheet name, 2. Duplicate sheetId, 3. Out-of-bounds cell reference
          yield* rejectInvalid({
            sheetOps: [{ op: "rename_sheet", sheetId: "s1", name: "Bad/Name" }],
          });
          yield* rejectInvalid({
            sheetOps: [{ op: "add_sheet", sheetId: "s1", name: "Second" }],
          });
          yield* rejectInvalid({
            sheetOps: [{ op: "set_cells", sheetId: "s1", cells: { A99999: { input: "1" } } }],
          });

          // 4. Prototype pollution key inside cells
          const pollutedCells: Record<string, unknown> = {};
          Object.defineProperty(pollutedCells, "__proto__", {
            value: { input: "1" },
            enumerable: true,
            configurable: true,
            writable: true,
          });
          yield* rejectInvalid({
            sheetOps: [{ op: "set_cells", sheetId: "s1", cells: pollutedCells }],
          });

          // 5. Corrupt IronCalc snapshot base64
          const corruptSnap = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: lastGoodVersionId,
            ops: [
              {
                op: "replace_body",
                body: {
                  workbook: {
                    schemaVersion: 1,
                    sheets: [
                      { sheetId: "s1", name: "Main", index: 0, cells: { A1: { input: "1" } } },
                    ],
                    charts: [],
                    ironCalcSnapshotBase64: Buffer.from("not-an-ironcalc-snapshot").toString(
                      "base64",
                    ),
                  },
                },
              },
            ],
          });
          assert.isFalse(corruptSnap.ok);
          if (!corruptSnap.ok) assert.strictEqual(corruptSnap.error, "invalid_payload");
          yield* assertLastGoodIntact;

          // 6. Smuggled host path in extra body field alongside workbook
          const smuggled = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: lastGoodVersionId,
            ops: [
              {
                op: "replace_body",
                body: {
                  evilPath: "file:///etc/passwd",
                  sheetOps: [{ op: "set_cells", sheetId: "s1", cells: { A1: { input: "20" } } }],
                },
              },
            ],
          });
          assert.isFalse(smuggled.ok);
          if (!smuggled.ok) assert.strictEqual(smuggled.error, "unauthorized_asset");
          yield* assertLastGoodIntact;

          // 7. Formula errors (#DIV/0!, #NAME?) evaluate cleanly without crashing worker
          const withErrors = yield* studio.patchDocument({
            fileId,
            expectedBaseVersionId: lastGoodVersionId,
            ops: [
              {
                op: "replace_body",
                body: {
                  sheetOps: [
                    {
                      op: "set_cells",
                      sheetId: "s1",
                      cells: {
                        B1: { input: "=1/0" },
                        B2: { input: "=NO_SUCH_FUNC(1)" },
                      },
                    },
                  ],
                },
              },
            ],
          });
          assert.isTrue(withErrors.ok);
          if (withErrors.ok) {
            const wb = extractSheetsWorkbookFromEnvelope(withErrors.data.document);
            assert.strictEqual(wb?.sheets[0]?.cells.B1?.error, "#DIV/0!");
            assert.strictEqual(wb?.sheets[0]?.cells.B2?.error, "#NAME?");
            assert.strictEqual(wb?.evaluationSummary?.formulaErrorCount, 2);
            assert.strictEqual(wb?.sheets[0]?.cells.A2?.value, 50);
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "recovers automatically from mid-flight worker crashes and timeouts without corrupting state",
    () =>
      Effect.gen(function* () {
        const realFactory = makeNodeSheetsWorkerFactory();
        let spawnCount = 0;

        // First worker crashes mid-flight; second worker is a real IronCalc worker.
        const crashingFactory: SheetsWorkerFactory = () => {
          spawnCount += 1;
          if (spawnCount === 1) {
            const exitHandlers: Array<(code: number | null) => void> = [];
            return {
              send: () => {
                setTimeout(() => {
                  for (const h of exitHandlers) {
                    h(137);
                  }
                }, 15);
              },
              onMessage: () => () => undefined,
              onExit: (handler) => {
                exitHandlers.push(handler);
                return () => undefined;
              },
              terminate: () => undefined,
            };
          }
          return realFactory();
        };

        const engine = makeStudioSheetsEngine({ workerFactory: crashingFactory });
        try {
          const sampleWb: StudioSheetsWorkbook = {
            schemaVersion: 1,
            sheets: [
              {
                sheetId: "s1",
                name: "Calc",
                index: 0,
                cells: { A1: { input: "21" }, A2: { input: "=A1*2" } },
              },
            ],
            charts: [],
          };

          const first = yield* Effect.result(engine.evaluateWorkbook({ workbook: sampleWb }));
          assert.isTrue(Result.isFailure(first));
          if (Result.isFailure(first)) {
            assert.strictEqual(first.failure.code, "worker_crashed");
          }

          // Very next request automatically respawns a fresh worker and succeeds!
          const second = yield* engine.evaluateWorkbook({ workbook: sampleWb });
          assert.strictEqual(spawnCount, 2);
          assert.strictEqual(second.workbook.sheets[0]!.cells.A2!.value, 42);
        } finally {
          engine.dispose();
        }

        // Timeout recycling test: wedged worker times out -> recycled -> next call succeeds.
        // The timeout applies to every call on the engine, so the replacement worker
        // answers at once instead of racing a real worker's start against 400ms.
        let timeoutSpawns = 0;
        let wedgedTerminated = false;
        const wedgedThenHealthyFactory: SheetsWorkerFactory = () => {
          timeoutSpawns += 1;
          if (timeoutSpawns === 1) {
            return {
              send: () => undefined, // never replies
              onMessage: () => () => undefined,
              onExit: () => () => undefined,
              terminate: () => {
                wedgedTerminated = true;
              },
            };
          }
          const messageHandlers: Array<(raw: unknown) => void> = [];
          return {
            send: (request) => {
              if (!isSheetsWorkerRequest(request)) {
                return;
              }
              queueMicrotask(() => {
                for (const h of messageHandlers) {
                  h({ id: request.id, ok: true, op: "ping", wasmReady: true });
                }
              });
            },
            onMessage: (handler) => {
              messageHandlers.push(handler);
              return () => undefined;
            },
            onExit: () => () => undefined,
            terminate: () => undefined,
          };
        };
        const timeoutEngine = makeStudioSheetsEngine({
          workerFactory: wedgedThenHealthyFactory,
          timeoutMs: 400,
        });
        try {
          const timedOut = yield* Effect.result(timeoutEngine.ping());
          assert.isTrue(Result.isFailure(timedOut));
          if (Result.isFailure(timedOut)) {
            assert.strictEqual(timedOut.failure.code, "timeout");
          }
          assert.isTrue(wedgedTerminated);
          const recovered = yield* timeoutEngine.ping();
          assert.isTrue(recovered.wasmReady);
          assert.strictEqual(timeoutSpawns, 2);
        } finally {
          timeoutEngine.dispose();
        }
      }),
  );

  it.effect(
    "evaluates and recalculates a 40,000-cell (5,000 rows x 8 cols, 25,000 formulas) workbook inside the isolated IronCalc worker with exact oracle match",
    () =>
      Effect.gen(function* () {
        const rows = 5_000;
        const cells: Record<string, StudioSheetCell> = {};
        let oracleRow1H = 0;
        let oracleRow5000H = 0;
        let oracleRow1HAfterEdit = 0;

        for (let r = 1; r <= rows; r += 1) {
          const a = r;
          const b = (r % 100) + 1;
          const c = ((r * 7) % 50) + 1;
          cells[`A${r}`] = { input: String(a) };
          cells[`B${r}`] = { input: String(b) };
          cells[`C${r}`] = { input: String(c) };
          cells[`D${r}`] = { input: `=A${r}+B${r}` };
          cells[`E${r}`] = { input: `=D${r}*C${r}` };
          cells[`F${r}`] = { input: `=E${r}-A${r}` };
          cells[`G${r}`] = { input: `=F${r}/2` };
          cells[`H${r}`] = { input: `=SUM(A${r}:G${r})` };
          if (r === 1) {
            oracleRow1H = computeBenchmarkRowH(a, b, c);
            oracleRow1HAfterEdit = computeBenchmarkRowH(999, b, c);
          } else if (r === rows) {
            oracleRow5000H = computeBenchmarkRowH(a, b, c);
          }
        }

        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const tCreate0 = performance.now();
          const created = yield* studio.createDocument({
            kind: "sheets",
            title: "40k Cell Benchmark",
            initialBody: {
              workbook: {
                schemaVersion: 1,
                sheets: [{ sheetId: "sheet-big", name: "Data", index: 0, cells }],
                charts: [],
              },
            },
          });
          const coldCreateMs = Math.round(performance.now() - tCreate0);
          assert.isTrue(created.ok, !created.ok ? created.message : "");
          if (!created.ok) return;

          const wb1 = extractSheetsWorkbookFromEnvelope(created.data.document);
          assert.isNotNull(wb1);
          if (wb1 === null) return;
          assert.strictEqual(wb1.evaluationSummary?.cellCount, 40_000);
          assert.strictEqual(wb1.evaluationSummary?.formulaErrorCount, 0);
          assert.closeTo(numCell(wb1, "sheet-big", "H1"), oracleRow1H, 1e-6);
          assert.closeTo(numCell(wb1, "sheet-big", `H${rows}`), oracleRow5000H, 1e-6);

          // Single-cell cascade recalculation via snapshot fast-path.
          const tRecalc0 = performance.now();
          const patched = yield* studio.patchDocument({
            fileId: created.data.file.fileId,
            expectedBaseVersionId: created.data.version.versionId,
            ops: [
              {
                op: "replace_body",
                body: {
                  sheetOps: [
                    { op: "set_cells", sheetId: "sheet-big", cells: { A1: { input: "999" } } },
                  ],
                },
              },
            ],
          });
          const cascadePatchMs = Math.round(performance.now() - tRecalc0);
          assert.isTrue(patched.ok, !patched.ok ? patched.message : "");
          if (!patched.ok) return;

          const wb2 = extractSheetsWorkbookFromEnvelope(patched.data.document);
          assert.isNotNull(wb2);
          if (wb2 === null) return;
          assert.closeTo(numCell(wb2, "sheet-big", "H1"), oracleRow1HAfterEdit, 1e-6);
          assert.closeTo(numCell(wb2, "sheet-big", `H${rows}`), oracleRow5000H, 1e-6);
          assert.isBelow(coldCreateMs, 15_000);
          assert.isBelow(cascadePatchMs, 15_000);

          console.log(
            `[StudioSheetsEngine] 40k-cell benchmark (25k formulas): coldCreate=${coldCreateMs}ms, singleCellCascadePatch=${cascadePatchMs}ms`,
          );
        }).pipe(Effect.provide(harness.layer));
      }),
    30_000,
  );

  it.effect(
    "handles named ranges with leading '=', tmp-name collisions, untrusted snapshots, style clearing, and stale pie chart eviction",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const dirs = yield* StudioDirectories;
          const created = yield* studio.createDocument({
            kind: "sheets",
            title: "Regression Matrix",
            initialBody: {
              workbook: {
                schemaVersion: 1,
                sheets: [
                  {
                    sheetId: "sh-inputs",
                    name: "__ZK_TMP_0",
                    index: 0,
                    cells: {
                      A1: { input: "10", style: { bold: true, textColor: "#112233" } },
                      A2: { input: "3" },
                      B1: { input: "Alpha" },
                      B2: { input: "Beta" },
                      C1: { input: "40" },
                      C2: { input: "60" },
                    },
                  },
                  {
                    sheetId: "sh-model",
                    name: "Model",
                    index: 1,
                    cells: {
                      A1: { input: "=BaseVal*LocalMult" },
                      A2: { input: "=__ZK_TMP_0!A1*2" },
                      A3: { input: "=1/3", numberFormat: "0.00" },
                      A4: { input: "=42", numberFormat: ";;;" },
                      A5: { input: "=1+1e-10" },
                      A6: { input: "=1e100" },
                      A7: { input: "=1e-100" },
                    },
                  },
                ],
                namedRanges: [
                  { name: "BaseVal", formula: "=__ZK_TMP_0!$A$1" },
                  { name: "LocalMult", formula: "__ZK_TMP_0!$A$2", scopeSheetId: "sh-model" },
                ],
                charts: [
                  {
                    id: "chart-pie",
                    sheetId: "sh-inputs",
                    kind: "pie",
                    title: "Split",
                    categoriesRange: "B1:B2",
                    seriesRanges: [{ id: "s1", name: "Share", range: "C1:C2" }],
                  },
                ],
              },
            },
          });
          assert.isTrue(created.ok, !created.ok ? created.message : "");
          if (!created.ok) return;
          const wb1 = extractSheetsWorkbookFromEnvelope(created.data.document)!;
          assert.strictEqual(numCell(wb1, "sh-model", "A1"), 30);
          assert.strictEqual(numCell(wb1, "sh-model", "A2"), 20);
          assert.strictEqual(wb1.sheets[1]!.cells.A3!.formatted, "0.33");
          assert.closeTo(numCell(wb1, "sh-model", "A3"), 1 / 3, 1e-12);
          assert.strictEqual(wb1.sheets[1]!.cells.A4!.formatted, "");
          assert.strictEqual(numCell(wb1, "sh-model", "A4"), 42);
          assert.closeTo(numCell(wb1, "sh-model", "A5"), 1.0000000001, 1e-13);
          assert.strictEqual(numCell(wb1, "sh-model", "A6"), 1e100);
          assert.strictEqual(numCell(wb1, "sh-model", "A7"), 1e-100);
          assert.isTrue(created.data.document.charts.some((c) => c.id === "chart-pie"));

          // Style clear, rename_sheet formula rewrite, and negative pie value chart eviction.
          const p1 = yield* studio.patchDocument({
            fileId: created.data.file.fileId,
            expectedBaseVersionId: created.data.version.versionId,
            ops: [
              {
                op: "replace_body",
                body: {
                  sheetOps: [
                    { op: "set_cell", sheetId: "sh-inputs", cell: "A1", style: null },
                    { op: "set_cell", sheetId: "sh-inputs", cell: "C1", input: "-10" },
                    { op: "rename_sheet", sheetId: "sh-inputs", name: "Team Plan" },
                  ],
                },
              },
            ],
          });
          assert.isTrue(p1.ok, !p1.ok ? p1.message : "");
          if (!p1.ok) return;
          const wb2 = extractSheetsWorkbookFromEnvelope(p1.data.document)!;
          assert.isUndefined(wb2.sheets[0]!.cells.A1!.style);
          assert.strictEqual(wb2.sheets[1]!.cells.A2!.input, "='Team Plan'!A1*2");
          assert.strictEqual(numCell(wb2, "sh-model", "A1"), 30);
          assert.strictEqual(numCell(wb2, "sh-model", "A2"), 20);
          assert.isFalse(p1.data.document.charts.some((c) => c.id === "chart-pie"));

          // External JSON edit leaving a stale ironCalcSnapshotBase64 must NOT trust the stale snapshot.
          const currentAbs = path.join(
            dirs.scopeDir(scopeA),
            ...p1.data.file.storagePath.split("/"),
          );
          const rawDisk = readFileSync(currentAbs, "utf8");
          const editedDisk = rawDisk.replace('"input":"10"', '"input":"100"');
          assert.notStrictEqual(editedDisk, rawDisk);
          writeFileSync(currentAbs, editedDisk, "utf8");

          const reread = yield* studio.readDocument({ fileId: created.data.file.fileId });
          assert.isTrue(reread.ok, !reread.ok ? reread.message : "");
          if (!reread.ok) return;
          const p2 = yield* studio.patchDocument({
            fileId: created.data.file.fileId,
            expectedBaseVersionId: reread.data.version.versionId,
            ops: [
              {
                op: "replace_body",
                body: {
                  sheetOps: [{ op: "set_cell", sheetId: "sh-inputs", cell: "A2", input: "4" }],
                },
              },
            ],
          });
          assert.isTrue(p2.ok, !p2.ok ? p2.message : "");
          if (!p2.ok) return;
          const wb3 = extractSheetsWorkbookFromEnvelope(p2.data.document)!;
          assert.strictEqual(numCell(wb3, "sh-model", "A1"), 400);
          assert.strictEqual(numCell(wb3, "sh-model", "A2"), 200);
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
