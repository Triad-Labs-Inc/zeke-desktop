import { formulaFitsAfterRenames } from "@zeke/doc-format/workbookEditing";
import {
  type StudioSheetsValidationResult,
  validateStudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";
import { Context, Effect, Layer } from "effect";
import { type WorkbookCalcAnswer, workbookNotCalculated } from "../../workbookIpc.ts";
import { makeStudioSheetsEngine, type SheetsWorkerFactory } from "../studio/studioSheetsEngine.ts";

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
  { calculate(workbook: unknown): Effect.Effect<WorkbookCalcAnswer> }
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
        return WorkbookCalc.of({
          calculate: (input) => {
            const valid = validateWorkbookCalcInput(input);
            if (!valid.ok) {
              return Effect.succeed({ status: "error", message: workbookNotCalculated } as const);
            }
            return engine
              .evaluateWorkbook({
                workbook: valid.value,
                verifySnapshot: false,
                includeSnapshot: false,
              })
              .pipe(
                Effect.map((evaluated): WorkbookCalcAnswer => ({
                  status: "done",
                  value: evaluated.workbook,
                })),
                Effect.catch((failure) =>
                  Effect.logWarning(
                    `A Space workbook could not be calculated: ${failure.code}`,
                  ).pipe(Effect.as({ status: "error", message: workbookNotCalculated } as const)),
                ),
              );
          },
        });
      }),
    );
}

/** The window's calls about workbooks, without Electron (`index.ts` registers them). */
export const makeWorkbookIpcHandlers = Effect.gen(function* () {
  const calc = yield* WorkbookCalc;
  return {
    "docs:calculate-workbook": (input: unknown) => calc.calculate(input),
  } as const;
});

export type WorkbookIpcHandlers = Effect.Success<typeof makeWorkbookIpcHandlers>;
