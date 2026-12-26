import { formulaFitsAfterRenames } from "@zeke/doc-format/workbookEditing";
import {
  type StudioSheetsValidationResult,
  type StudioSheetsWorkbook,
  validateStudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";
import type { ParseCsvOptions } from "@zeke/shared";
import { Context, Effect, Layer } from "effect";
import { type WorkbookCalcAnswer, workbookNotCalculated } from "../../workbookIpc.ts";
import {
  makeStudioSheetsEngine,
  type SheetsWorkerFactory,
  type StudioSheetsEngineError,
} from "../studio/studioSheetsEngine.ts";
import {
  convertSpreadsheetToWorkbook,
  type SpreadsheetSourceFormat,
} from "../studio/studioSheetsImport.ts";

/**
 * A Space workbook's calculation: the window sends the inputs its copy of
 * the workbook reads as (`workbookIpc.ts`), and IronCalc works out every
 * value, in a worker of its own (`studioSheetsWorker.ts`, the engine Studio
 * Sheets uses), so two people with the same inputs see the same results.
 * Nothing is stored: calculated values never go into the Yjs copy.
 *
 * The window is not trusted: what it sends is checked as a whole workbook
 * first ({@link validateWorkbookCalcInput}), and a refusal or a failed
 * calculation answers one calm sentence. Nothing here logs a cell.
 * "Export a copy" builds on it (`WorkbookExport.ts`).
 */

/**
 * `input` checked as a whole workbook, allowing a cell input or named range
 * formula past Studio's formula limit only when the window's copy reads it
 * (`formulaFitsAfterRenames`, the rule `readWorkbookFromYDoc` reads by).
 */
export const validateWorkbookCalcInput = (input: unknown): StudioSheetsValidationResult =>
  validateStudioSheetsWorkbook(input, { longFormulas: { fits: formulaFitsAfterRenames } });

export class WorkbookCalc extends Context.Service<
  WorkbookCalc,
  {
    calculate(workbook: unknown): Effect.Effect<WorkbookCalcAnswer>;
    /** `workbook`'s values, already checked (`validateWorkbookCalcInput`). */
    evaluate(
      workbook: StudioSheetsWorkbook,
    ): Effect.Effect<StudioSheetsWorkbook, StudioSheetsEngineError>;
    /**
     * `workbook` written as an `.xlsx` file's bytes, named `name` inside,
     * with what the file leaves out (its charts), in the engine's words.
     */
    exportXlsx(
      name: string,
      workbook: StudioSheetsWorkbook,
    ): Effect.Effect<
      { readonly bytes: Uint8Array; readonly warnings: ReadonlyArray<string> },
      StudioSheetsEngineError
    >;
    /** An `.xlsx` or `.csv` file as a workbook, checked and calculated as Studio's own import. */
    importSpreadsheet(file: {
      readonly name: string;
      readonly format: SpreadsheetSourceFormat;
      readonly bytes: Uint8Array;
      readonly csvDelimiter?: ParseCsvOptions["delimiter"];
    }): ReturnType<typeof convertSpreadsheetToWorkbook>;
  }
>()("@zeke/desktop/WorkbookCalc") {
  /**
   * The calculation over a worker from `workerFactory` (Electron's utility
   * process in the app, a Node worker in tests and by default); the worker
   * stops with the layer.
   */
  static readonly layer = (workerFactory?: SheetsWorkerFactory) =>
    Layer.effect(
      WorkbookCalc,
      Effect.gen(function* () {
        const engine = yield* Effect.acquireRelease(
          Effect.sync(() =>
            makeStudioSheetsEngine(workerFactory === undefined ? undefined : { workerFactory }),
          ),
          (made) => Effect.sync(() => made.dispose()),
        );
        const evaluate = (workbook: StudioSheetsWorkbook) =>
          engine
            .evaluateWorkbook({ workbook, verifySnapshot: false, includeSnapshot: false })
            .pipe(Effect.map((evaluated) => evaluated.workbook));
        return WorkbookCalc.of({
          evaluate,
          exportXlsx: (name, workbook) =>
            engine.exportXlsx({ name, workbook }).pipe(
              Effect.map((exported) => ({
                bytes: exported.xlsxBytes,
                warnings: exported.warnings,
              })),
            ),
          importSpreadsheet: ({ name, ...file }) =>
            convertSpreadsheetToWorkbook({
              prepared: { sourceFile: { displayName: name, relativePath: name }, ...file },
              sheetsEngine: engine,
            }),
          calculate: (input) => {
            const valid = validateWorkbookCalcInput(input);
            if (!valid.ok) {
              return Effect.succeed({ status: "error", message: workbookNotCalculated } as const);
            }
            return evaluate(valid.value).pipe(
              Effect.map((value): WorkbookCalcAnswer => ({ status: "done", value })),
              Effect.catch((failure) =>
                Effect.logWarning(`A Space workbook could not be calculated: ${failure.code}`).pipe(
                  Effect.as({ status: "error", message: workbookNotCalculated } as const),
                ),
              ),
            );
          },
        });
      }),
    );
}
