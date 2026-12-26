import {
  type CsvCellInput,
  csvToStudioSheetsWorkbook,
  type ParseCsvOptions,
  sanitizeCsvSheetName,
  sanitizeDocumentFileStem,
  studioMaxDocumentTitleLength,
  type StudioLibraryFile,
  type StudioScope,
  type StudioSheetsWorkbook,
} from "@zeke/shared";
import { Effect } from "effect";
import path from "node:path";
import { inspectXlsxFidelity, type XlsxFidelityReport } from "../../office/inspectXlsxFidelity.ts";
import { isOfficeLimit, OfficeParseError } from "../../office/ooxmlZip.ts";
import type { StudioAnswer, StudioImportSpreadsheetCopyResult } from "../../studioIpc.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import { readFileBytesNoFollowAsync, resolveContainedLibraryFile } from "./studioContainedFile.ts";
import { projectBeside, type StudioDocumentOpsService } from "./studioDocumentOps.ts";
import type { StudioSheetsEngineError, StudioSheetsEngineService } from "./studioSheetsEngine.ts";

/**
 * Immutable `.xlsx` and `.csv` -> editable native `.sheets.json` copy importer.
 *
 * Security & immutability invariants:
 * - Reads the source library file strictly read-only (`O_NOFOLLOW`, containment
 *   verified inside the active scope) and NEVER overwrites, renames, or mutates
 *   the original `.xlsx` or `.csv` file or its version snapshots.
 * - Splits work into three phases so heavy OOXML inspection and IronCalc WASM
 *   recalculation run OUTSIDE `scopeSyncMutex`:
 *     1. `prepareSpreadsheetImport` (inside `withActiveScope`): resolves and
 *        reads the scoped source bytes.
 *     2. `convertSpreadsheetToWorkbook` (outside `scopeSyncMutex`): runs
 *        `inspectXlsxFidelity` + `sheetsEngine.importXlsx` (for `.xlsx`) or
 *        `csvToStudioSheetsWorkbook` (for `.csv`).
 *     3. `commitImportedSheetsCopy` (inside `withActiveScope`): picks a
 *        collision-free `.sheets.json` `relativePath` in the same scope and
 *        creates the new native Sheets document via `docOps.createDocument`.
 */

const maxImportXlsxBytes = 32 * 1024 * 1024;
const maxImportCsvBytes = 10 * 1024 * 1024;

export type SpreadsheetSourceFormat = "xlsx" | "csv";

export interface PreparedSpreadsheetImport {
  readonly scope: StudioScope;
  readonly sourceFile: StudioLibraryFile;
  readonly format: SpreadsheetSourceFormat;
  readonly bytes: Uint8Array;
}

export interface ConvertedSpreadsheetWorkbook {
  readonly title: string;
  readonly stem: string;
  readonly workbook: StudioSheetsWorkbook;
  readonly warnings: ReadonlyArray<string>;
  /** What an `.xlsx` holds beside its cells; `null` for a `.csv`. */
  readonly fidelity: XlsxFidelityReport | null;
  /** The sheets the file hides, which `workbook` has like the others, by their `sheetId`. */
  readonly hiddenSheetIds: ReadonlyArray<string>;
}

/** How a caller who looked at a whole CSV file has it read. */
export interface CsvReading {
  readonly delimiter: NonNullable<ParseCsvOptions["delimiter"]>;
  readonly inputOf: (value: string, column: number) => CsvCellInput | null;
}

/** Why a file could not be converted, for a caller with words of its own. */
export type SpreadsheetNotConvertedReason = "too-large" | "old-dates" | "unreadable" | "engine";

type ConvertSpreadsheetAnswer =
  | { readonly ok: true; readonly data: ConvertedSpreadsheetWorkbook }
  | (Extract<StudioAnswer<never>, { readonly ok: false }> & {
      readonly reason: SpreadsheetNotConvertedReason;
    });

/** A failure of the sheets engine as an answer. */
const engineRefusal = (failure: StudioSheetsEngineError) =>
  ({
    ok: false,
    error:
      failure.code === "limit_exceeded" || failure.code === "evaluation_failed"
        ? "invalid_request"
        : "storage_error",
    message: failure.message,
    reason:
      failure.code === "limit_exceeded"
        ? "too-large"
        : failure.code === "evaluation_failed"
          ? "unreadable"
          : "engine",
  }) as const;

const detectSpreadsheetFormat = (
  file: Pick<StudioLibraryFile, "relativePath" | "displayName" | "mimeType">,
): SpreadsheetSourceFormat | null => {
  const ext = (path.extname(file.relativePath) || path.extname(file.displayName)).toLowerCase();
  const mime = file.mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
  if (
    ext === ".xlsx" ||
    mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  ) {
    return "xlsx";
  }
  if (ext === ".csv" || mime === "text/csv") {
    return "csv";
  }
  return null;
};

const stripSpreadsheetExtension = (name: string): string => {
  const base = path.posix.basename(name);
  const ext = path.posix.extname(base);
  const stem = (ext.length > 0 ? base.slice(0, -ext.length) : base)
    .trim()
    .slice(0, studioMaxDocumentTitleLength)
    .trim();
  return stem.length > 0 ? stem : "Imported Sheet";
};

const pickCollisionFreeSheetsPathViaStore = (args: {
  readonly store: StudioStoreService;
  readonly scope: StudioScope;
  readonly sourceChatId: string | null;
  readonly stem: string;
  readonly onStoreError?: (error: StudioStoreError) => void;
}): Effect.Effect<string> =>
  Effect.gen(function* () {
    const safeStem = sanitizeDocumentFileStem(args.stem);
    const chatId = args.sourceChatId;

    if (chatId !== null) {
      const isTakenInChat = (candidate: string): Effect.Effect<boolean> =>
        args.store.getLibraryFileByChatPath(args.scope, chatId, candidate).pipe(
          Effect.map((existing) => existing !== undefined && existing.deletedAt === null),
          Effect.catch((err) => {
            args.onStoreError?.(err);
            return Effect.succeed(false);
          }),
        );

      const first = `${safeStem}.sheets.json`;
      if (!(yield* isTakenInChat(first))) {
        return first;
      }
      for (let i = 2; i <= 1_000; i += 1) {
        const candidate = `${safeStem}-copy-${i}.sheets.json`;
        if (!(yield* isTakenInChat(candidate))) {
          return candidate;
        }
      }
      return `${safeStem}-${Date.now()}.sheets.json`;
    }

    const existingFiles = yield* args.store.listLibraryFiles(args.scope, { limit: 1_000 }).pipe(
      Effect.catch((err) => {
        args.onStoreError?.(err);
        return Effect.succeed([] as ReadonlyArray<StudioLibraryFile>);
      }),
    );
    const taken = new Set<string>();
    for (const file of existingFiles) {
      if (file.deletedAt === null) {
        taken.add(file.relativePath.toLowerCase());
      }
    }
    const first = `${safeStem}.sheets.json`;
    if (!taken.has(first.toLowerCase())) {
      return first;
    }
    for (let i = 2; i <= 1_000; i += 1) {
      const candidate = `${safeStem}-copy-${i}.sheets.json`;
      if (!taken.has(candidate.toLowerCase())) {
        return candidate;
      }
    }
    return `${safeStem}-${Date.now()}.sheets.json`;
  });

const deduplicateWarnings = (warnings: ReadonlyArray<string>): ReadonlyArray<string> => {
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const w of warnings) {
    const trimmed = w.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
};

export const prepareSpreadsheetImport = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly fileId: string;
  readonly versionNumber?: number;
  readonly onStoreError?: (error: StudioStoreError) => void;
}): Effect.Effect<StudioAnswer<PreparedSpreadsheetImport>> =>
  Effect.gen(function* () {
    const resolved = yield* resolveContainedLibraryFile({
      store: args.store,
      directories: args.directories,
      scope: args.scope,
      fileId: args.fileId,
      ...(args.versionNumber !== undefined ? { versionNumber: args.versionNumber } : {}),
      ...(args.onStoreError !== undefined ? { onStoreError: args.onStoreError } : {}),
    });
    if (!resolved.ok) {
      return resolved;
    }
    const { file, absolutePath } = resolved.data;
    const format = detectSpreadsheetFormat(file);
    if (format === null) {
      return {
        ok: false as const,
        error: "invalid_request" as const,
        message: "Only .xlsx and .csv files can be imported as an editable Studio Sheet.",
      };
    }

    const maxBytes = format === "xlsx" ? maxImportXlsxBytes : maxImportCsvBytes;
    const read = yield* Effect.promise(() =>
      readFileBytesNoFollowAsync(absolutePath, maxBytes, args.directories.studioRoot),
    );
    if (!read.ok) {
      if (read.reason === "too_large") {
        return {
          ok: false as const,
          error: "invalid_request" as const,
          message: "This spreadsheet is too large to import into an editable Studio Sheet.",
        };
      }
      return {
        ok: false as const,
        error: "not_found" as const,
        message: "This spreadsheet file is missing or unavailable on disk.",
      };
    }

    return {
      ok: true as const,
      data: {
        scope: args.scope,
        sourceFile: file,
        format,
        bytes: read.bytes,
      },
    };
  });

export const convertSpreadsheetToWorkbook = (args: {
  readonly prepared: Pick<PreparedSpreadsheetImport, "format" | "bytes"> & {
    readonly sourceFile: Pick<StudioLibraryFile, "displayName" | "relativePath">;
    readonly csv?: CsvReading;
  };
  readonly sheetsEngine: StudioSheetsEngineService;
}): Effect.Effect<ConvertSpreadsheetAnswer> =>
  Effect.gen(function* () {
    const { sourceFile, format, bytes, csv } = args.prepared;
    const title = stripSpreadsheetExtension(sourceFile.displayName || sourceFile.relativePath);

    if (format === "csv") {
      const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      const imported = csvToStudioSheetsWorkbook(text, {
        sheetName: sanitizeCsvSheetName(title),
        ...(csv === undefined
          ? {}
          : { parseOptions: { delimiter: csv.delimiter }, inputOf: csv.inputOf }),
      });
      if (!imported.ok) {
        return {
          ok: false as const,
          error: "invalid_request" as const,
          message: imported.message,
          reason:
            imported.code === "limit_exceeded" ? ("too-large" as const) : ("unreadable" as const),
        };
      }
      // Pre-evaluate outside `scopeSyncMutex` so Phase 3 document commit never
      // stalls the global scope mutex on IronCalc WASM work.
      const evaluated = yield* args.sheetsEngine
        .evaluateWorkbook({
          workbook: imported.workbook,
          verifySnapshot: false,
          includeSnapshot: true,
        })
        .pipe(
          Effect.map((res) => ({ ok: true as const, workbook: res.workbook })),
          Effect.catch((err) => Effect.succeed(engineRefusal(err))),
        );
      if (!evaluated.ok) {
        return evaluated;
      }
      return {
        ok: true as const,
        data: {
          title,
          stem: title,
          workbook: evaluated.workbook,
          warnings: imported.warnings,
          fidelity: null,
          hiddenSheetIds: [],
        },
      };
    }

    // Phase 2a: Safe OOXML ZIP/XML security validation & fidelity inspection BEFORE
    // handing untrusted bytes to IronCalc WASM (blocks zip bombs, XXE, and captures
    // uncached formulas, charts, comments, data validations, pivot tables, macros, etc.).
    const inspected = yield* Effect.tryPromise({
      try: () => inspectXlsxFidelity(bytes),
      catch: (err) =>
        err instanceof OfficeParseError
          ? { message: err.message, isLimit: isOfficeLimit(err) }
          : {
              message: "This .xlsx file could not be read as a valid OOXML workbook.",
              isLimit: false,
            },
    }).pipe(
      Effect.map((report) => ({ ok: true as const, report })),
      Effect.catch(({ message, isLimit }) =>
        Effect.succeed({
          ok: false as const,
          error: "invalid_request" as const,
          message,
          reason: isLimit ? ("too-large" as const) : ("unreadable" as const),
        }),
      ),
    );
    if (!inspected.ok) {
      return inspected;
    }
    if (inspected.report.usesDate1904) {
      return {
        ok: false as const,
        error: "invalid_request" as const,
        message:
          "This .xlsx workbook uses the legacy 1904 date system, which is not supported for editable Sheets import. Read-only preview displays its dates accurately, and the original .xlsx file is preserved untouched.",
        reason: "old-dates" as const,
      };
    }

    // Phase 2b: Load & recalculate formulas inside the isolated IronCalc WASM worker,
    // then run a final `evaluateWorkbook` pass OUTSIDE `scopeSyncMutex` so the
    // trusted evaluated digest + snapshot are ready before Phase 3 commit.
    const workerWorkbookName = (sourceFile.displayName.trim() || title).slice(0, 255);
    const imported = yield* args.sheetsEngine
      .importXlsx({ name: workerWorkbookName, xlsxBytes: bytes })
      .pipe(
        Effect.map((result) => ({ ok: true as const, result })),
        Effect.catch((err) => Effect.succeed(engineRefusal(err))),
      );
    if (!imported.ok) {
      return imported;
    }

    const evaluated = yield* args.sheetsEngine
      .evaluateWorkbook({
        workbook: imported.result.workbook,
        verifySnapshot: false,
        includeSnapshot: true,
      })
      .pipe(
        Effect.map((res) => ({ ok: true as const, workbook: res.workbook })),
        Effect.catch((err) => Effect.succeed(engineRefusal(err))),
      );
    if (!evaluated.ok) {
      return evaluated;
    }

    const warnings = deduplicateWarnings([
      ...inspected.report.importWarnings,
      ...imported.result.warnings,
    ]);

    return {
      ok: true as const,
      data: {
        title,
        stem: title,
        workbook: evaluated.workbook,
        warnings,
        fidelity: inspected.report,
        hiddenSheetIds: imported.result.hiddenSheetIds,
      },
    };
  });

export const commitImportedSheetsCopy = (args: {
  readonly store: StudioStoreService;
  readonly docOps: StudioDocumentOpsService;
  readonly scope: StudioScope;
  readonly sourceFile: StudioLibraryFile;
  readonly converted: ConvertedSpreadsheetWorkbook;
  readonly onStoreError?: (error: StudioStoreError) => void;
}): Effect.Effect<StudioAnswer<StudioImportSpreadsheetCopyResult>> =>
  Effect.gen(function* () {
    const relativePath = yield* pickCollisionFreeSheetsPathViaStore({
      store: args.store,
      scope: args.scope,
      sourceChatId: args.sourceFile.sourceChatId,
      stem: args.converted.stem,
      ...(args.onStoreError !== undefined ? { onStoreError: args.onStoreError } : {}),
    });

    // Read again: the file may have been moved, or deleted, while it was converted.
    const found = yield* Effect.gen(function* () {
      const file = yield* args.store.getLibraryFile(args.scope, args.sourceFile.fileId);
      return file === undefined || file.deletedAt !== null
        ? {
            ok: false as const,
            error: "not_found" as const,
            message: "This file is no longer in Studio.",
          }
        : { ok: true as const, place: yield* projectBeside(args.store, args.scope, file) };
    }).pipe(
      Effect.catch((error) => {
        args.onStoreError?.(error);
        return Effect.succeed({
          ok: false as const,
          error: "storage_error" as const,
          message: "Could not make an editable copy of this spreadsheet. Try again.",
        });
      }),
    );
    if (!found.ok) {
      return found;
    }

    const created = yield* args.docOps.createDocument(
      {
        scope: args.scope,
        chatId: args.sourceFile.sourceChatId,
      },
      {
        kind: "sheets",
        title: args.converted.title,
        relativePath,
        initialBody: {
          workbook: args.converted.workbook,
        },
      },
      found.place,
    );
    if (!created.ok) {
      return {
        ok: false as const,
        error:
          created.error === "not_found"
            ? ("not_found" as const)
            : created.error === "invalid_payload" ||
                created.error === "limit_exceeded" ||
                created.error === "unsupported_format"
              ? ("invalid_request" as const)
              : ("storage_error" as const),
        message: created.message,
      };
    }

    return {
      ok: true as const,
      data: {
        file: created.data.file,
        version: created.data.version,
        warnings: args.converted.warnings,
      },
    };
  });
