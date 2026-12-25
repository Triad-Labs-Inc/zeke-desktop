import { serializeStudioSheetToCsv } from "@zeke/shared";
import { Context, Data, Effect, Layer, Schema } from "effect";
import { downloadNameOf, downloadStemOf } from "../docFiles/downloadName.ts";
import { type WorkbookExportAnswer, workbookNotExported } from "../../workbookIpc.ts";
import { validateWorkbookCalcInput, WorkbookCalc } from "./WorkbookCalc.ts";

/**
 * "Export a copy" of a Space workbook: the window's inputs are checked as a
 * whole workbook (`validateWorkbookCalcInput`), calculated by IronCalc
 * (`WorkbookCalc`), written with Studio Sheets' writers (IronCalc's
 * `.xlsx`, `serializeStudioSheetToCsv`) and handed to {@link WorkbookSaveCopy}:
 * Electron's save dialog in the app. It reads the window's inputs only,
 * never the doc. Every failure answers one calm sentence; the log names
 * only its kind, never what the sheet holds.
 */

/** A copy that could not be saved: no dialog here, or the file could not be written. */
export class WorkbookCopyNotSaved extends Data.TaggedError("WorkbookCopyNotSaved")<{}> {}

/** The window asked for something that is not a workbook to export. */
class WorkbookExportInvalid extends Data.TaggedError("WorkbookExportInvalid")<{}> {}

/** The CSV writer found no sheet to write (the asked one is not in the workbook). */
class WorkbookCsvNotWritten extends Data.TaggedError("WorkbookCsvNotWritten")<{}> {}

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

/** What the window says when an .xlsx copy left the workbook's charts out. */
export const xlsxChartsLeftOut = "This .xlsx copy doesn't include charts.";

/** IronCalc's export note for charts it could not write (`studioSheetsWorkerXlsx.ts`). */
const engineChartsLeftOut = /^\d+ Studio-native charts? cannot be embedded as OOXML charts/;

/**
 * The engine's export notes in the window's words: a note it has no words
 * for is logged by count and dropped, so engine jargon never reaches the
 * window.
 */
const productWarnings = (engineWarnings: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const said = engineWarnings.some((warning) => engineChartsLeftOut.test(warning))
      ? [xlsxChartsLeftOut]
      : [];
    const unknown = engineWarnings.filter((warning) => !engineChartsLeftOut.test(warning)).length;
    if (unknown > 0) {
      yield* Effect.logWarning(
        `A Space workbook copy dropped ${unknown} unrecognized export note(s)`,
      );
    }
    return said;
  });

/** What the window sends (`WorkbookExportRequest`); its workbook is checked after. */
const ExportRequest = Schema.Struct({
  workbook: Schema.Unknown,
  title: Schema.String,
  format: Schema.Literals(["xlsx", "csv"]),
  sheetId: Schema.optional(Schema.String),
});
const decodeExportRequest = Schema.decodeUnknownEffect(ExportRequest);

export class WorkbookExport extends Context.Service<
  WorkbookExport,
  {
    /** Calculates, writes and saves a copy (`WorkbookExportRequest`). */
    exportCopy(request: unknown): Effect.Effect<WorkbookExportAnswer>;
  }
>()("@zeke/desktop/WorkbookExport") {
  /** Copies are saved through `saveCopy` (none when left out: every export fails). */
  static readonly layer = (saveCopy: WorkbookSaveCopy = noSaveDialog) =>
    Layer.effect(
      WorkbookExport,
      Effect.gen(function* () {
        const calc = yield* WorkbookCalc;
        const notExported = { status: "error", message: workbookNotExported } as const;
        const refused = (kind: string) =>
          Effect.logWarning(`A copy of a Space workbook was not exported: ${kind}`).pipe(
            Effect.as(notExported),
          );
        const exportCopy = (input: unknown) =>
          Effect.gen(function* () {
            const request = yield* decodeExportRequest(input).pipe(
              Effect.mapError(() => new WorkbookExportInvalid()),
            );
            const valid = validateWorkbookCalcInput(request.workbook);
            if (!valid.ok) {
              return yield* new WorkbookExportInvalid();
            }
            const title = request.title.slice(0, exportTitleMaxLength);
            const workbook = yield* calc.evaluate(valid.value);
            let file: {
              readonly name: string;
              readonly bytes: Uint8Array;
              readonly warnings: ReadonlyArray<string>;
            };
            if (request.format === "xlsx") {
              const written = yield* calc.exportXlsx(downloadStemOf(title), workbook);
              file = {
                name: downloadNameOf(title, "xlsx"),
                bytes: written.bytes,
                warnings: yield* productWarnings(written.warnings),
              };
            } else {
              const serialized = serializeStudioSheetToCsv(
                workbook,
                request.sheetId === undefined ? {} : { sheetId: request.sheetId },
              );
              if (!serialized.ok) {
                return yield* new WorkbookCsvNotWritten();
              }
              const name =
                workbook.sheets.length > 1
                  ? downloadNameOf(`${title} - ${serialized.sheet.name}`, "csv")
                  : downloadNameOf(title, "csv");
              // The CSV writer's notes describe every CSV (one sheet of values),
              // so showing them would repeat at each export.
              file = { name, bytes: new TextEncoder().encode(serialized.csv), warnings: [] };
            }
            const saved = yield* saveCopy(file.name, file.bytes);
            return saved
              ? ({ status: "saved", fileName: file.name, warnings: file.warnings } as const)
              : ({ status: "cancelled" } as const);
          }).pipe(
            Effect.catchTags({
              WorkbookExportInvalid: () => refused("not a workbook"),
              WorkbookCsvNotWritten: () => refused("no sheet to write"),
              // The engine's code only: its message may name what the sheet holds.
              StudioSheetsEngineError: (failure) => refused(failure.code),
              WorkbookCopyNotSaved: () => refused("the save failed"),
            }),
          );
        return WorkbookExport.of({ exportCopy });
      }),
    );
}
