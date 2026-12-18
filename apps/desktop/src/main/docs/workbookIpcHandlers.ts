import { Effect } from "effect";
import { WorkbookCalc } from "./WorkbookCalc.ts";
import { WorkbookExport } from "./WorkbookExport.ts";

/** The window's calls about workbooks, without Electron (`index.ts` registers them). */
export const makeWorkbookIpcHandlers = Effect.gen(function* () {
  const calc = yield* WorkbookCalc;
  const exporting = yield* WorkbookExport;
  return {
    "docs:calculate-workbook": (input: unknown) => calc.calculate(input),
    "docs:export-workbook-copy": (input: unknown) => exporting.exportCopy(input),
  } as const;
});

export type WorkbookIpcHandlers = Effect.Success<typeof makeWorkbookIpcHandlers>;
