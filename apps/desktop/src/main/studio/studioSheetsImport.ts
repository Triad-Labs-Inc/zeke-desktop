import {
  csvToStudioSheetsWorkbook,
  sanitizeCsvSheetName,
  sanitizeDocumentFileStem,
  studioMaxDocumentTitleLength,
  type StudioLibraryFile,
  type StudioScope,
  type StudioSheetsWorkbook,
} from "@zeke/shared";
import { Effect } from "effect";
import path from "node:path";
import { inspectXlsxFidelity } from "../../office/inspectXlsxFidelity.ts";
import { OfficeParseError } from "../../office/ooxmlZip.ts";
import type { StudioAnswer, StudioImportSpreadsheetCopyResult } from "../../studioIpc.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import { readFileBytesNoFollowAsync, resolveContainedLibraryFile } from "./studioContainedFile.ts";
import type { StudioDocumentOpsService } from "./studioDocumentOps.ts";
import type { StudioSheetsEngineService } from "./studioSheetsEngine.ts";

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
}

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

const pickCollisionFreeSheetsPath = (
  stem: string,
  existingFiles: ReadonlyArray<StudioLibraryFile>,
): string => {
  const taken = new Set<string>();
  for (const file of existingFiles) {
    if (file.deletedAt === null) {
      taken.add(file.relativePath.toLowerCase());
    }
  }
  const safeStem = sanitizeDocumentFileStem(stem);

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
};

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
  readonly prepared: PreparedSpreadsheetImport;
  readonly sheetsEngine: StudioSheetsEngineService;
}): Effect.Effect<StudioAnswer<ConvertedSpreadsheetWorkbook>> =>
  Effect.gen(function* () {
    const { sourceFile, format, bytes } = args.prepared;
    const title = stripSpreadsheetExtension(sourceFile.displayName || sourceFile.relativePath);

    if (format === "csv") {
      const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      const imported = csvToStudioSheetsWorkbook(text, {
        sheetName: sanitizeCsvSheetName(title),
      });
      if (!imported.ok) {
        return {
          ok: false as const,
          error: "invalid_request" as const,
          message: imported.message,
        };
      }
      return {
        ok: true as const,
        data: {
          title,
          stem: title,
          workbook: imported.workbook,
          warnings: imported.warnings,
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
          ? err.message
          : "This .xlsx file could not be read as a valid OOXML workbook.",
    }).pipe(
      Effect.map((report) => ({ ok: true as const, report })),
      Effect.catch((message) =>
        Effect.succeed({
          ok: false as const,
          error: "invalid_request" as const,
          message,
        }),
      ),
    );
    if (!inspected.ok) {
      return inspected;
    }

    // Phase 2b: Load & recalculate formulas inside the isolated IronCalc WASM worker.
    const workerWorkbookName = (sourceFile.displayName.trim() || title).slice(0, 255);
    const imported = yield* args.sheetsEngine
      .importXlsx({ name: workerWorkbookName, xlsxBytes: bytes })
      .pipe(
        Effect.map((result) => ({ ok: true as const, result })),
        Effect.catch((err) =>
          Effect.succeed({
            ok: false as const,
            error:
              err.code === "limit_exceeded" || err.code === "evaluation_failed"
                ? ("invalid_request" as const)
                : ("storage_error" as const),
            message: err.message,
          }),
        ),
      );
    if (!imported.ok) {
      return imported;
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
        workbook: imported.result.workbook,
        warnings,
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
    const existingFiles = yield* args.store
      .listLibraryFiles(args.scope, {
        limit: 1_000,
        ...(args.sourceFile.sourceChatId !== null
          ? { sourceChatId: args.sourceFile.sourceChatId }
          : {}),
      })
      .pipe(
        Effect.catch((err) => {
          args.onStoreError?.(err);
          return Effect.succeed([] as ReadonlyArray<StudioLibraryFile>);
        }),
      );

    const relativePath = pickCollisionFreeSheetsPath(args.converted.stem, existingFiles);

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
