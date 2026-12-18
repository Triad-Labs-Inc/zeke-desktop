import { formulaFitsAfterRenames } from "@zeke/doc-format/workbookEditing";
import { sanitizeDocumentFileStem, serializeStudioSheetToCsv } from "@zeke/shared";
import {
  type StudioSheetsValidationResult,
  validateStudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";
import { Context, Data, Effect, Layer, Predicate } from "effect";
import {
  type WorkbookCalcAnswer,
  type WorkbookExportAnswer,
  workbookNotCalculated,
  workbookNotExported,
} from "../../workbookIpc.ts";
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
 *
 * "Export a copy" calculates the inputs the same way, then writes them with
 * Studio Sheets' writers (IronCalc's `.xlsx`, `serializeStudioSheetToCsv`)
 * and hands the bytes to {@link WorkbookSaveCopy}: Electron's save dialog
 * in the app. It reads the window's inputs only, never the doc.
 */

/** A copy that could not be saved: no dialog here, or the file could not be written. */
export class WorkbookCopyNotSaved extends Data.TaggedError("WorkbookCopyNotSaved")<{}> {}

/**
 * Saves `bytes` where the person picks, offering `fileName`: `true` once
 * saved, `false` when they cancel.
 */
export type WorkbookSaveCopy = (
  fileName: string,
  bytes: Uint8Array,
) => Effect.Effect<boolean, WorkbookCopyNotSaved>;

const noSaveDialog: WorkbookSaveCopy = () => Effect.fail(new WorkbookCopyNotSaved());

/** The longest title the file name is taken from, past which it is cut. */
const exportTitleMaxLength = 1000;

/** The export request `input` names, or `null` when it is not one. */
const exportRequestOf = (input: unknown) => {
  if (!Predicate.isObject(input)) return null;
  const { workbook, title, format, sheetId } = input;
  if (format !== "xlsx" && format !== "csv") return null;
  if (typeof title !== "string") return null;
  if (sheetId !== undefined && typeof sheetId !== "string") return null;
  const valid = validateWorkbookCalcInput(workbook);
  if (!valid.ok) return null;
  return {
    workbook: valid.value,
    stem: sanitizeDocumentFileStem(title.slice(0, exportTitleMaxLength)),
    format,
    sheetId,
  } as const;
};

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
    /** Calculates, writes and saves a copy (`WorkbookExportRequest`). */
    exportCopy(request: unknown): Effect.Effect<WorkbookExportAnswer>;
  }
>()("@zeke/desktop/WorkbookCalc") {
  /**
   * The calculation over a worker from `workerFactory` (Electron's utility
   * process in the app, a Node worker in tests and by default); the worker
   * stops with the layer. Copies are saved through `saveCopy`.
   */
  static readonly layer = (
    workerFactory?: SheetsWorkerFactory,
    saveCopy: WorkbookSaveCopy = noSaveDialog,
  ) =>
    Layer.effect(
      WorkbookCalc,
      Effect.gen(function* () {
        const engine = yield* Effect.acquireRelease(
          Effect.sync(() =>
            makeStudioSheetsEngine(workerFactory === undefined ? undefined : { workerFactory }),
          ),
          (made) => Effect.sync(() => made.dispose()),
        );
        const notExported = { status: "error", message: workbookNotExported } as const;
        const exportCopy = (input: unknown) =>
          Effect.gen(function* () {
            const request = exportRequestOf(input);
            if (request === null) {
              return notExported;
            }
            const evaluated = yield* engine.evaluateWorkbook({
              workbook: request.workbook,
              verifySnapshot: false,
              includeSnapshot: false,
            });
            const workbook = evaluated.workbook;
            let file: { readonly name: string; readonly bytes: Uint8Array };
            if (request.format === "xlsx") {
              const exported = yield* engine.exportXlsx({ name: request.stem, workbook });
              file = { name: `${request.stem}.xlsx`, bytes: exported.xlsxBytes };
            } else {
              const serialized = serializeStudioSheetToCsv(
                workbook,
                request.sheetId === undefined ? {} : { sheetId: request.sheetId },
              );
              if (!serialized.ok) {
                return notExported;
              }
              const name =
                workbook.sheets.length > 1
                  ? `${request.stem}-${sanitizeDocumentFileStem(serialized.sheet.name)}.csv`
                  : `${request.stem}.csv`;
              file = { name, bytes: new TextEncoder().encode(serialized.csv) };
            }
            const saved = yield* saveCopy(file.name, file.bytes);
            return saved
              ? ({ status: "saved", fileName: file.name } as const)
              : ({ status: "cancelled" } as const);
          }).pipe(
            Effect.catch((failure) =>
              // The engine's code only: its messages and a path may name what the sheet holds.
              Effect.logWarning(
                `A copy of a Space workbook was not exported: ${
                  "code" in failure ? failure.code : "the save failed"
                }`,
              ).pipe(Effect.as(notExported)),
            ),
          );
        return WorkbookCalc.of({
          exportCopy,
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
    "docs:export-workbook-copy": (input: unknown) => calc.exportCopy(input),
  } as const;
});

export type WorkbookIpcHandlers = Effect.Success<typeof makeWorkbookIpcHandlers>;
