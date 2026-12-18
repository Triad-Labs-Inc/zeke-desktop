import { assert, describe, it } from "@effect/vitest";
import { type StudioSheetsWorkbook, studioSheetsSchemaVersion } from "@zeke/shared/studioSheets";
import { Effect, Layer } from "effect";
import { WorkbookCalc } from "../src/main/docs/WorkbookCalc.ts";
import {
  WorkbookCopyNotSaved,
  WorkbookExport,
  type WorkbookSaveCopy,
} from "../src/main/docs/WorkbookExport.ts";
import { parseXlsxWorkbook } from "../src/office/parseXlsx.ts";
import { workbookNotExported } from "../src/workbookIpc.ts";

/**
 * "Export a copy" of a Space workbook in main: the window's inputs are
 * calculated by IronCalc, written as `.xlsx` (every sheet) or `.csv` (the
 * active one) by Studio Sheets' writers, and handed to the save dialog
 * (a recording fake here). A cancelled dialog saves nothing; a request
 * that is not a workbook, or a failed save, answers one calm sentence.
 */

const workbook: StudioSheetsWorkbook = {
  schemaVersion: studioSheetsSchemaVersion,
  sheets: [
    {
      sheetId: "s-budget",
      name: "Budget",
      index: 0,
      cells: { A1: { input: "Revenue" }, B1: { input: "40" }, C1: { input: "=B1+2" } },
    },
    {
      sheetId: "s-notes",
      name: "Q1 notes",
      index: 1,
      cells: { A1: { input: "Plan" } },
    },
  ],
  charts: [],
};

const recordingSave = (answer: boolean | "fail" = true) => {
  const saved: Array<{ readonly fileName: string; readonly bytes: Uint8Array }> = [];
  const save: WorkbookSaveCopy = (fileName, bytes) => {
    saved.push({ fileName, bytes });
    return answer === "fail" ? Effect.fail(new WorkbookCopyNotSaved()) : Effect.succeed(answer);
  };
  return { saved, save };
};

const exportLayer = (save: WorkbookSaveCopy) =>
  WorkbookExport.layer(save).pipe(Layer.provide(WorkbookCalc.layer()));

const exportedWith = (save: WorkbookSaveCopy, format: "xlsx" | "csv") =>
  Effect.gen(function* () {
    return yield* (yield* WorkbookExport).exportCopy({ workbook, title: "Budget", format });
  }).pipe(Effect.provide(exportLayer(save)));

describe("Exporting a copy of a Space workbook", () => {
  it.effect("says a saved .xlsx copy left the workbook's chart out", () => {
    const { saved, save } = recordingSave();
    return Effect.gen(function* () {
      const answer = yield* (yield* WorkbookExport).exportCopy({
        workbook: {
          ...workbook,
          charts: [
            {
              id: "chart-revenue",
              sheetId: "s-budget",
              kind: "bar",
              title: "Revenue",
              categoriesRange: "A1:A1",
              seriesRanges: [{ id: "s1", name: "Revenue", range: "B1:B1" }],
            },
          ],
        },
        title: "Budget",
        format: "xlsx",
      });
      assert.strictEqual(answer.status, "saved");
      assert.lengthOf(saved, 1);
      const warnings = answer.status === "saved" ? answer.warnings : [];
      assert.lengthOf(warnings, 1);
      assert.include(warnings[0], "chart");
      assert.include(warnings[0], "not included");
    }).pipe(Effect.provide(exportLayer(save)));
  });

  it.effect("writes every sheet, calculated, to a valid .xlsx named for the sheet", () => {
    const { saved, save } = recordingSave();
    return Effect.gen(function* () {
      const answer = yield* (yield* WorkbookExport).exportCopy({
        workbook,
        title: "FY27 budget",
        format: "xlsx",
      });
      assert.deepStrictEqual(answer, {
        status: "saved",
        fileName: "FY27-budget.xlsx",
        warnings: [],
      });
      const [file] = saved;
      assert.strictEqual(file?.fileName, "FY27-budget.xlsx");
      const parsed = yield* Effect.promise(() =>
        parseXlsxWorkbook(file?.bytes ?? new Uint8Array()),
      );
      assert.deepStrictEqual(
        parsed.sheets.map((sheet) => sheet.name),
        ["Budget", "Q1 notes"],
      );
      const cells = parsed.sheets[0]?.cells ?? [];
      assert.strictEqual(cells.find((cell) => cell.ref === "A1")?.display, "Revenue");
      assert.strictEqual(cells.find((cell) => cell.ref === "C1")?.display, "42");
    }).pipe(Effect.provide(exportLayer(save)));
  });

  it.effect("writes the asked sheet's calculated values to .csv", () => {
    const { saved, save } = recordingSave();
    return Effect.gen(function* () {
      const answer = yield* (yield* WorkbookExport).exportCopy({
        workbook,
        title: "FY27 budget",
        format: "csv",
        sheetId: "s-budget",
      });
      assert.deepStrictEqual(answer, {
        status: "saved",
        fileName: "FY27-budget-Budget.csv",
        warnings: [],
      });
      assert.strictEqual(new TextDecoder().decode(saved[0]?.bytes), "Revenue,40,42");
    }).pipe(Effect.provide(exportLayer(save)));
  });

  it.effect(
    "saves nothing when the dialog is cancelled, and says so calmly when saving fails",
    () =>
      Effect.gen(function* () {
        const cancelled = yield* exportedWith(recordingSave(false).save, "xlsx");
        assert.deepStrictEqual(cancelled, { status: "cancelled" });
        const failed = yield* exportedWith(recordingSave("fail").save, "csv");
        assert.deepStrictEqual(failed, { status: "error", message: workbookNotExported });
      }),
  );

  it.effect("refuses what is not a workbook export, without opening the dialog", () => {
    const { saved, save } = recordingSave();
    return Effect.gen(function* () {
      const exporting = yield* WorkbookExport;
      for (const request of [
        null,
        { workbook, title: "Budget", format: "pdf" },
        { workbook, title: 7, format: "xlsx" },
        { workbook: { sheets: "no" }, title: "Budget", format: "xlsx" },
        { workbook, title: "Budget", format: "csv", sheetId: "s-gone" },
      ]) {
        assert.deepStrictEqual(yield* exporting.exportCopy(request), {
          status: "error",
          message: workbookNotExported,
        });
      }
      assert.strictEqual(saved.length, 0);
    }).pipe(Effect.provide(exportLayer(save)));
  });
});
