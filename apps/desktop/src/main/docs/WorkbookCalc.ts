import {
  sheetNamesToIdRefs,
  shortestFormulaLength,
  type WorkbookSheetName,
} from "@zeke/doc-format/workbookEditing";
import {
  hasControlChars,
  isPlainSheetRecord,
  parseA1Ref,
  type StudioSheetsValidationResult,
  studioMaxSheetFormulaLength,
  studioMaxSheetNameLength,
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
 * The longest a formula typed within Studio's limit can read once its
 * sheets are renamed: each typed character at most a reference to a
 * one-character name, which can become a quoted 31-character name with
 * every character a doubled quote.
 */
const maxRenamedFormulaLength = studioMaxSheetFormulaLength * (2 * studioMaxSheetNameLength + 2);

/**
 * Whether `text`, longer than Studio's formula limit, is one the window's
 * copy reads (`readWorkbookFromYDoc`): a formula typed within the limit
 * over sheets someone renamed since to longer names. Its length is
 * measured as the reader measures it, with every sheet of `names` given a
 * one-character name.
 */
const isRenamedFormula = (text: unknown, names: ReadonlyArray<WorkbookSheetName>): text is string =>
  typeof text === "string" &&
  text.length > studioMaxSheetFormulaLength &&
  text.length <= maxRenamedFormulaLength &&
  text.isWellFormed() &&
  !hasControlChars(text) &&
  shortestFormulaLength(sheetNamesToIdRefs(text, names), studioMaxSheetFormulaLength) <=
    studioMaxSheetFormulaLength;

/** What stands in for a renamed formula while the rest of the workbook is checked. */
const standIn = "=0";

/**
 * `input` checked as a whole workbook (`validateStudioSheetsWorkbook`),
 * except that a cell input or named range formula past Studio's formula
 * limit is allowed when sheet renames alone took it there
 * ({@link isRenamedFormula}). Such a text is checked with a short stand-in
 * in its place, then put back.
 */
export const validateWorkbookCalcInput = (input: unknown): StudioSheetsValidationResult => {
  if (!isPlainSheetRecord(input) || !Array.isArray(input.sheets)) {
    return validateStudioSheetsWorkbook(input);
  }
  const names: Array<WorkbookSheetName> = [];
  for (const sheet of input.sheets) {
    if (
      isPlainSheetRecord(sheet) &&
      typeof sheet.sheetId === "string" &&
      typeof sheet.name === "string"
    ) {
      names.push({ sheetId: sheet.sheetId, name: sheet.name });
    }
  }
  const renamedCells = new Map<number, Map<string, string>>();
  const sheets = input.sheets.map((sheet: unknown, index) => {
    if (!isPlainSheetRecord(sheet) || !isPlainSheetRecord(sheet.cells)) return sheet;
    let cells: Record<string, unknown> | null = null;
    for (const [address, cell] of Object.entries(sheet.cells)) {
      if (!isPlainSheetRecord(cell) || !isRenamedFormula(cell.input, names)) continue;
      const canonical = parseA1Ref(address)?.canonical;
      if (canonical === undefined) continue;
      cells ??= { ...sheet.cells };
      cells[address] = { ...cell, input: standIn };
      const renamed = renamedCells.get(index) ?? new Map<string, string>();
      renamed.set(canonical, cell.input);
      renamedCells.set(index, renamed);
    }
    return cells === null ? sheet : { ...sheet, cells };
  });
  const renamedRanges = new Map<number, string>();
  const namedRanges = Array.isArray(input.namedRanges)
    ? input.namedRanges.map((range: unknown, index) => {
        if (!isPlainSheetRecord(range) || !isRenamedFormula(range.formula, names)) return range;
        renamedRanges.set(index, range.formula);
        return { ...range, formula: standIn };
      })
    : input.namedRanges;
  if (renamedCells.size === 0 && renamedRanges.size === 0) {
    return validateStudioSheetsWorkbook(input);
  }
  const valid = validateStudioSheetsWorkbook({
    ...input,
    sheets,
    ...(namedRanges !== undefined ? { namedRanges } : {}),
  });
  if (!valid.ok) return valid;
  // A valid workbook keeps every sheet and named range in the order sent.
  return {
    ok: true,
    value: {
      ...valid.value,
      sheets: valid.value.sheets.map((sheet, index) => {
        const renamed = renamedCells.get(index);
        if (renamed === undefined) return sheet;
        const cells = { ...sheet.cells };
        for (const [address, text] of renamed) {
          const cell = cells[address];
          if (cell !== undefined) cells[address] = { ...cell, input: text };
        }
        return { ...sheet, cells };
      }),
      ...(valid.value.namedRanges !== undefined
        ? {
            namedRanges: valid.value.namedRanges.map((range, index) => {
              const text = renamedRanges.get(index);
              return text === undefined ? range : { ...range, formula: text };
            }),
          }
        : {}),
    },
  };
};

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
