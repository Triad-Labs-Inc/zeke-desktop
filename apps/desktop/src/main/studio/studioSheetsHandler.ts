import { createHash } from "node:crypto";
import {
  applyStudioSheetPatchOps,
  colIndexToLetters,
  createDefaultStudioSheetsWorkbook,
  extractSheetsWorkbookFromEnvelope,
  formatA1Ref,
  isPrototypePollutingKey,
  parseA1Ref,
  renderStudioChartSvg,
  resolveStudioSheetChartSpec,
  sanitizeDocumentFileStem,
  serializeStudioSheetToCsv,
  type StudioChartSpec,
  studioDefaultPreviewSheetCols,
  studioDefaultPreviewSheetRows,
  type StudioDocumentEnvelope,
  type StudioDocumentOpFailureWire,
  studioMaxDocumentCharts,
  studioMaxDocumentDiagnosticItems,
  studioMaxPreviewSheetCols,
  studioMaxPreviewSheetRows,
  type StudioSheetCellDelta,
  type StudioSheetDefinition,
  type StudioSheetsDiagnostics,
  type StudioSheetsFormulaErrorCell,
  type StudioSheetsPreviewFormulaSample,
  type StudioSheetsPreviewResult,
  type StudioSheetsWorkbook,
  validateStudioSheetsWorkbook,
} from "@zeke/shared";
import { downloadNameOf } from "../docFiles/downloadName.ts";
import { isFormulaInput } from "@zeke/shared/studioSheetsPatch";
import { Effect } from "effect";
import {
  failDocOp,
  formatValidationFailure,
  isPlainRecord,
  type StudioDocumentKindHandler,
} from "./studioDocumentValidation.ts";
import type { StudioSheetsEngineError, StudioSheetsEngineService } from "./studioSheetsEngine.ts";

/**
 * Main-process `StudioDocumentKindHandler` for Native Sheets (`.sheets.json`).
 *
 * - On `create`, synthesizes a clean 1-sheet workbook when `doc.body?.workbook`
 *   is omitted; validates and evaluates caller-supplied workbooks in the
 *   isolated IronCalc WASM worker (`StudioSheetsEngineService`).
 * - On `patch`, replays every `replace_body` op in order, supporting both full
 *   `{ workbook }` replacements and targeted incremental `{ sheetOps: [...] }`
 *   patches (`set_cell`, `set_cells`, `add_sheet`, `rename_sheet`,
 *   `delete_sheet`, `reorder_sheets`, `set_freeze`, `set_column_width`,
 *   `set_row_height`, `set_named_range`, `remove_named_range`,
 *   `upsert_sheet_chart`, `remove_sheet_chart`) while preserving stable
 *   `sheetId`s and keeping bound charts synced with live evaluated numbers.
 * - Maps validation, corrupt-snapshot, limit, and engine errors to typed
 *   `StudioDocumentFailureCode`s so the last good version is always preserved.
 */

export interface StudioSheetsHandlerOptions {
  readonly engine: StudioSheetsEngineService;
}

const sheetsGuideHint =
  'Call studio_document_guide({ kind: "sheets" }) for the exact workbook schema, sheetOps, and working JSON examples.';

const mapValidationFailure = (
  issues: ReadonlyArray<{
    readonly path: string;
    readonly code: "invalid_payload" | "limit_exceeded";
    readonly message: string;
  }>,
  fallback: string,
): StudioDocumentOpFailureWire => formatValidationFailure(issues, fallback, sheetsGuideHint);

const collectWorkbookFormulaDiagnostics = (
  workbook: StudioSheetsWorkbook,
): {
  readonly diagnostics: StudioSheetsDiagnostics;
  readonly perSheetErrors: ReadonlyMap<string, number>;
} => {
  const orderedSheets = [...workbook.sheets].toSorted((a, b) => a.index - b.index);
  const formulaErrors: Array<StudioSheetsFormulaErrorCell> = [];
  const perSheetErrors = new Map<string, number>();
  let totalCells = 0;
  let totalErrors = 0;

  for (const sheet of orderedSheets) {
    let sheetErrs = 0;
    const refs = Object.keys(sheet.cells)
      .map((addr) => ({ addr, parsed: parseA1Ref(addr) }))
      .toSorted((a, b) => {
        if (a.parsed !== null && b.parsed !== null) {
          return a.parsed.row !== b.parsed.row
            ? a.parsed.row - b.parsed.row
            : a.parsed.col - b.parsed.col;
        }
        return a.addr.localeCompare(b.addr);
      });
    for (const { addr } of refs) {
      const cell = sheet.cells[addr];
      if (cell === undefined) continue;
      totalCells += 1;
      if (typeof cell.error === "string" && cell.error.length > 0) {
        totalErrors += 1;
        sheetErrs += 1;
        if (formulaErrors.length < studioMaxDocumentDiagnosticItems) {
          formulaErrors.push({
            sheetId: sheet.sheetId,
            sheetName: sheet.name,
            cell: addr,
            input: cell.input,
            error: cell.error,
          });
        }
      }
    }
    perSheetErrors.set(sheet.sheetId, sheetErrs);
  }

  return {
    diagnostics: {
      kind: "sheets",
      sheetCount: orderedSheets.length,
      cellCount: totalCells,
      formulaErrorCount: totalErrors,
      formulaErrors,
    },
    perSheetErrors,
  };
};

const escapeMarkdownCell = (value: string): string => {
  const singleLine = value.replaceAll(/\r?\n/g, " ").replaceAll("|", "\\|").trim();
  return singleLine.length > 80 ? `${singleLine.slice(0, 79)}…` : singleLine;
};

const formatCellDisplayValue = (
  cell: StudioSheetDefinition["cells"][string] | undefined,
): string => {
  if (cell === undefined) {
    return "";
  }
  if (typeof cell.error === "string" && cell.error.length > 0) {
    return cell.error;
  }
  if (typeof cell.formatted === "string" && cell.formatted.length > 0) {
    return cell.formatted;
  }
  if (cell.value !== undefined && cell.value !== null) {
    return String(cell.value);
  }
  return cell.input;
};

const buildSheetsPreviewResult = (args: {
  readonly fileId: string;
  readonly versionId: string;
  readonly versionNumber: number;
  readonly title: string;
  readonly workbook: StudioSheetsWorkbook;
  readonly sheetId?: string;
  readonly maxRows?: number;
  readonly maxCols?: number;
}):
  { readonly ok: true; readonly data: StudioSheetsPreviewResult } | StudioDocumentOpFailureWire => {
  const orderedSheets = [...args.workbook.sheets].toSorted((a, b) => a.index - b.index);
  const selected =
    args.sheetId !== undefined
      ? (orderedSheets.find((sheet) => sheet.sheetId === args.sheetId) ??
        orderedSheets.find((sheet) => sheet.name.toLowerCase() === args.sheetId!.toLowerCase()))
      : orderedSheets[0];
  if (selected === undefined) {
    return failDocOp(
      "not_found",
      args.sheetId !== undefined
        ? `Worksheet "${args.sheetId}" was not found in workbook.`
        : "Workbook contains no worksheets.",
    );
  }

  const maxRows = Math.min(
    studioMaxPreviewSheetRows,
    Math.max(1, args.maxRows ?? studioDefaultPreviewSheetRows),
  );
  const maxCols = Math.min(
    studioMaxPreviewSheetCols,
    Math.max(1, args.maxCols ?? studioDefaultPreviewSheetCols),
  );

  const formulasSample: Array<StudioSheetsPreviewFormulaSample> = [];
  const populatedRowSet = new Set<number>();
  const populatedColSet = new Set<number>();
  const parsedEntries: Array<{
    readonly addr: string;
    readonly row: number;
    readonly col: number;
  }> = [];

  for (const addr of Object.keys(selected.cells)) {
    const parsed = parseA1Ref(addr);
    if (parsed === null) continue;
    populatedRowSet.add(parsed.row);
    populatedColSet.add(parsed.col);
    parsedEntries.push({ addr, row: parsed.row, col: parsed.col });
  }
  parsedEntries.sort((a, b) => (a.row !== b.row ? a.row - b.row : a.col - b.col));

  for (const entry of parsedEntries) {
    const cell = selected.cells[entry.addr];
    if (cell !== undefined && isFormulaInput(cell.input) && formulasSample.length < 25) {
      formulasSample.push({
        cell: entry.addr,
        input: cell.input,
        formatted: formatCellDisplayValue(cell),
        ...(typeof cell.error === "string" && cell.error.length > 0 ? { error: cell.error } : {}),
      });
    }
  }

  const populatedRows = [...populatedRowSet].toSorted((a, b) => a - b);
  const populatedCols = [...populatedColSet].toSorted((a, b) => a - b);
  const shownRowNums = populatedRows.slice(0, maxRows);
  const shownColNums = populatedCols.slice(0, maxCols);
  const totalRows = populatedRows.length;
  const totalCols = populatedCols.length;
  const shownRows = shownRowNums.length;
  const shownCols = shownColNums.length;

  let markdownTable = "(empty sheet)";
  if (shownRows > 0 && shownCols > 0) {
    const colHeaders = shownColNums.map((col) => colIndexToLetters(col));
    const lines: Array<string> = [
      `| Row | ${colHeaders.join(" | ")} |`,
      `| --- | ${colHeaders.map(() => "---").join(" | ")} |`,
    ];
    for (const r of shownRowNums) {
      const cells = shownColNums.map((c) => {
        const ref = formatA1Ref(r, c);
        return escapeMarkdownCell(formatCellDisplayValue(selected.cells[ref]));
      });
      lines.push(`| ${r} | ${cells.join(" | ")} |`);
    }
    markdownTable = lines.join("\n");
  }

  const { diagnostics, perSheetErrors } = collectWorkbookFormulaDiagnostics(args.workbook);
  return {
    ok: true,
    data: {
      kind: "sheets",
      fileId: args.fileId,
      versionId: args.versionId,
      versionNumber: args.versionNumber,
      title: args.title,
      sheets: orderedSheets.map((sheet) => ({
        sheetId: sheet.sheetId,
        name: sheet.name,
        index: sheet.index,
        cellCount: Object.keys(sheet.cells).length,
        formulaErrorCount: perSheetErrors.get(sheet.sheetId) ?? 0,
      })),
      selectedSheet: {
        sheetId: selected.sheetId,
        name: selected.name,
        totalRows,
        totalCols,
        shownRows,
        shownCols,
        truncated: totalRows > shownRows || totalCols > shownCols,
        markdownTable,
        formulasSample,
      },
      formulaErrorCount: diagnostics.formulaErrorCount,
      formulaErrors: diagnostics.formulaErrors,
      charts: args.workbook.charts.map((binding) => ({
        id: binding.id,
        sheetId: binding.sheetId,
        kind: binding.kind,
        ...(binding.title !== undefined ? { title: binding.title } : {}),
        resolved: (binding.spec ?? resolveStudioSheetChartSpec(args.workbook, binding)) !== null,
      })),
    },
  };
};

const mapEngineFailure = (error: StudioSheetsEngineError): StudioDocumentOpFailureWire => {
  if (error.code === "limit_exceeded") {
    return failDocOp("limit_exceeded", error.message);
  }
  if (error.code === "corrupt_snapshot" || error.code === "evaluation_failed") {
    return failDocOp("invalid_payload", error.message);
  }
  return failDocOp("storage_error", error.message);
};

const maxVerifiedSnapshots = 256;

const hasForbiddenBodyKey = (record: Readonly<Record<string, unknown>>): boolean =>
  Object.prototype.hasOwnProperty.call(record, "__proto__") ||
  Object.keys(record).some((key) => isPrototypePollutingKey(key));

/**
 * Computes a deterministic digest binding a workbook's authoritative sheet/cell
 * inputs and styles to an IronCalc binary snapshot. Only digests emitted by our
 * own worker are trusted for the incremental snapshot fast-path, so externally
 * edited or untrusted `.sheets.json` snapshots always rebuild cleanly from IR.
 */
const computeTrustedSnapshotDigest = (
  workbook: StudioSheetsWorkbook,
  snapshotBase64: string,
): string => {
  const hash = createHash("sha256");
  hash.update(
    JSON.stringify({
      schemaVersion: workbook.schemaVersion,
      sheets: workbook.sheets.map((s) => ({
        sheetId: s.sheetId,
        name: s.name,
        index: s.index,
        frozenRows: s.frozenRows ?? null,
        frozenCols: s.frozenCols ?? null,
        columnWidths:
          s.columnWidths !== undefined
            ? Object.keys(s.columnWidths)
                .toSorted()
                .map((k) => [k, s.columnWidths![k]] as const)
            : [],
        rowHeights:
          s.rowHeights !== undefined
            ? Object.keys(s.rowHeights)
                .toSorted()
                .map((k) => [k, s.rowHeights![k]] as const)
            : [],
        cells: Object.keys(s.cells)
          .toSorted()
          .map((addr) => {
            const c = s.cells[addr]!;
            return [addr, c.input, c.numberFormat ?? null, c.style ?? null] as const;
          }),
      })),
      namedRanges: workbook.namedRanges ?? [],
    }),
  );
  hash.update("\0");
  hash.update(snapshotBase64);
  return hash.digest("hex");
};

const syncWorkbookChartsIntoEnvelope = (
  document: StudioDocumentEnvelope,
  workbook: StudioSheetsWorkbook,
  removedChartIds: ReadonlySet<string>,
):
  | { readonly ok: true; readonly charts: ReadonlyArray<StudioChartSpec> }
  | StudioDocumentOpFailureWire => {
  const boundChartIds = new Set<string>();
  const boundSpecs = new Map<string, StudioChartSpec>();
  for (const binding of workbook.charts) {
    boundChartIds.add(binding.id);
    const spec = binding.spec ?? resolveStudioSheetChartSpec(workbook, binding);
    if (spec !== null) {
      boundSpecs.set(binding.id, spec);
    }
  }

  const nextCharts: Array<StudioChartSpec> = [];
  const placed = new Set<string>();
  for (const existing of document.charts) {
    if (removedChartIds.has(existing.id)) {
      continue;
    }
    const updated = boundSpecs.get(existing.id);
    if (updated !== undefined) {
      nextCharts.push(updated);
      placed.add(existing.id);
    } else if (boundChartIds.has(existing.id)) {
      // Bound chart became unresolvable (e.g., negative value in a pie chart):
      // drop the stale spec instead of keeping outdated numbers.
      continue;
    } else {
      nextCharts.push(existing);
      placed.add(existing.id);
    }
  }

  for (const [id, spec] of boundSpecs.entries()) {
    if (!placed.has(id)) {
      nextCharts.push(spec);
      placed.add(id);
    }
  }

  if (nextCharts.length > studioMaxDocumentCharts) {
    return failDocOp(
      "limit_exceeded",
      `Sheets document exceeds maximum of ${studioMaxDocumentCharts} charts.`,
    );
  }
  return { ok: true, charts: nextCharts };
};

const findWorkbookChartSpec = (
  document: StudioDocumentEnvelope,
  chartId?: string,
): StudioChartSpec | undefined => {
  const workbook = extractSheetsWorkbookFromEnvelope(document);
  if (workbook === null) {
    return undefined;
  }
  for (const binding of workbook.charts) {
    if (chartId !== undefined && binding.id !== chartId) {
      continue;
    }
    const spec = binding.spec ?? resolveStudioSheetChartSpec(workbook, binding);
    if (spec !== null) {
      return spec;
    }
  }
  return undefined;
};

export const makeStudioSheetsHandler = (
  options: StudioSheetsHandlerOptions,
): StudioDocumentKindHandler => {
  const { engine } = options;
  const verifiedSnapshots = new Set<string>();

  const rememberTrustedSnapshot = (workbook: StudioSheetsWorkbook): void => {
    if (workbook.ironCalcSnapshotBase64 === undefined) {
      return;
    }
    const digest = computeTrustedSnapshotDigest(workbook, workbook.ironCalcSnapshotBase64);
    if (verifiedSnapshots.has(digest)) {
      verifiedSnapshots.delete(digest);
    } else if (verifiedSnapshots.size >= maxVerifiedSnapshots) {
      const oldest = verifiedSnapshots.values().next().value;
      if (oldest !== undefined) {
        verifiedSnapshots.delete(oldest);
      }
    }
    verifiedSnapshots.add(digest);
  };

  const isTrustedSnapshot = (
    workbook: StudioSheetsWorkbook,
    snapshotBase64: string | undefined,
  ): boolean => {
    if (snapshotBase64 === undefined) {
      return false;
    }
    return verifiedSnapshots.has(computeTrustedSnapshotDigest(workbook, snapshotBase64));
  };

  return {
    kind: "sheets",

    prepareEnvelope: ({ document }) =>
      Effect.gen(function* () {
        if (document.body !== undefined && hasForbiddenBodyKey(document.body)) {
          return failDocOp(
            "invalid_payload",
            "Sheets document body contains a forbidden prototype-polluting key.",
          );
        }
        const hasWorkbook =
          document.body !== undefined &&
          "workbook" in document.body &&
          document.body.workbook !== undefined;

        let workbook: StudioSheetsWorkbook;
        let verifySnapshot = false;
        if (hasWorkbook) {
          const validated = validateStudioSheetsWorkbook(document.body?.workbook);
          if (!validated.ok) {
            return mapValidationFailure(validated.issues, "Invalid sheets workbook payload.");
          }
          workbook = validated.value;
          verifySnapshot = workbook.ironCalcSnapshotBase64 !== undefined;
        } else {
          workbook = createDefaultStudioSheetsWorkbook(document.title);
        }

        // If the workbook was already evaluated by this IronCalc engine (e.g.
        // during off-lock Phase 2 of `importSpreadsheetCopy`), reuse it directly
        // without repeating WASM evaluation under `scopeSyncMutex`. The digest
        // binds both inputs/outputs AND `ironCalcSnapshotBase64` (including `null`
        // for large snapshot-omitted workbooks), so untrusted inputs cannot bypass it.
        let evaluatedWorkbook: StudioSheetsWorkbook;
        if (hasWorkbook && engine.isEvaluatedWorkbookTrusted(workbook)) {
          evaluatedWorkbook = workbook;
        } else {
          const evaluated = yield* engine.evaluateWorkbook({ workbook, verifySnapshot }).pipe(
            Effect.map((res) => ({ ok: true as const, workbook: res.workbook })),
            Effect.catch((err) => Effect.succeed(mapEngineFailure(err))),
          );
          if (!evaluated.ok) {
            return evaluated;
          }
          evaluatedWorkbook = evaluated.workbook;
        }
        rememberTrustedSnapshot(evaluatedWorkbook);

        const syncedCharts = syncWorkbookChartsIntoEnvelope(document, evaluatedWorkbook, new Set());
        if (!syncedCharts.ok) {
          return syncedCharts;
        }

        return {
          ok: true as const,
          document: {
            ...document,
            charts: syncedCharts.charts,
            body: {
              ...document.body,
              workbook: evaluatedWorkbook,
            },
          },
        };
      }),

    applyKindPatch: ({ base, next, ops }) =>
      Effect.gen(function* () {
        const replaceBodyOps = ops.filter(
          (
            op,
          ): op is {
            readonly op: "replace_body";
            readonly body: Readonly<Record<string, unknown>>;
          } => op.op === "replace_body",
        );

        let baseWorkbook: StudioSheetsWorkbook;
        if (
          base.body !== undefined &&
          "workbook" in base.body &&
          base.body.workbook !== undefined
        ) {
          const validatedBase = validateStudioSheetsWorkbook(base.body.workbook);
          if (!validatedBase.ok) {
            return mapValidationFailure(validatedBase.issues, "Stored sheets workbook is invalid.");
          }
          baseWorkbook = validatedBase.value;
        } else {
          baseWorkbook = createDefaultStudioSheetsWorkbook(base.title);
        }

        if (replaceBodyOps.length === 0) {
          // Non-body patch (e.g. set_title, upsert_element, upsert_asset, upsert_chart):
          // preserve the already-evaluated workbook cleanly.
          if (
            next.body === undefined ||
            !("workbook" in next.body) ||
            next.body.workbook === undefined
          ) {
            return {
              ok: true as const,
              document: {
                ...next,
                body: {
                  ...next.body,
                  workbook: baseWorkbook,
                },
              },
            };
          }
          return { ok: true as const, document: next };
        }

        let workingWorkbook = baseWorkbook;
        let verifySnapshot = false;
        let canUseSnapshotFastPath = baseWorkbook.ironCalcSnapshotBase64 !== undefined;
        const baseSnapshotForDelta = baseWorkbook.ironCalcSnapshotBase64;
        const collectedCellDeltas: Array<StudioSheetCellDelta> = [];
        const removedChartIds = new Set<string>();
        let extraBodyFields: Record<string, unknown> = {};

        for (const bodyOp of replaceBodyOps) {
          const rawBody = bodyOp.body;
          if (!isPlainRecord(rawBody)) {
            return failDocOp("invalid_payload", "Sheets replace_body payload must be an object.");
          }
          if (hasForbiddenBodyKey(rawBody)) {
            return failDocOp(
              "invalid_payload",
              "Sheets replace_body payload contains a forbidden prototype-polluting key.",
            );
          }
          const hasWorkbook = "workbook" in rawBody && rawBody.workbook !== undefined;
          const hasSheetOps = "sheetOps" in rawBody && rawBody.sheetOps !== undefined;
          if (!hasWorkbook && !hasSheetOps) {
            return failDocOp(
              "invalid_payload",
              "Sheets document body must contain a workbook or sheetOps.",
            );
          }

          // Preserve non-transient extra keys so `validateDocumentStructureAndSerialize`
          // still scans them for smuggled URLs, paths, or unauthorized asset refs.
          const rest: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(rawBody)) {
            if (k !== "workbook" && k !== "sheetOps") {
              rest[k] = v;
            }
          }
          extraBodyFields = rest;

          if (hasWorkbook) {
            const validated = validateStudioSheetsWorkbook(rawBody.workbook);
            if (!validated.ok) {
              return mapValidationFailure(validated.issues, "Invalid sheets workbook payload.");
            }
            const previousChartIds = new Set(workingWorkbook.charts.map((c) => c.id));
            const nextChartIds = new Set(validated.value.charts.map((c) => c.id));
            for (const oldId of previousChartIds) {
              if (!nextChartIds.has(oldId)) {
                removedChartIds.add(oldId);
              }
            }
            for (const newId of nextChartIds) {
              removedChartIds.delete(newId);
            }
            workingWorkbook = validated.value;
            verifySnapshot = workingWorkbook.ironCalcSnapshotBase64 !== undefined;
            canUseSnapshotFastPath = false;
          }

          if (hasSheetOps) {
            const applied = applyStudioSheetPatchOps(workingWorkbook, rawBody.sheetOps);
            if (!applied.ok) {
              return failDocOp(applied.code, `${applied.message} ${sheetsGuideHint}`);
            }
            workingWorkbook = applied.workbook;
            for (const removedId of applied.removedChartIds) {
              removedChartIds.add(removedId);
            }
            if (applied.structuralChange) {
              canUseSnapshotFastPath = false;
            } else {
              for (const delta of applied.cellDeltas) {
                collectedCellDeltas.push(delta);
              }
            }
          }
        }

        const useFastPath =
          canUseSnapshotFastPath &&
          baseSnapshotForDelta !== undefined &&
          collectedCellDeltas.length > 0 &&
          isTrustedSnapshot(baseWorkbook, baseSnapshotForDelta);

        const evaluated = yield* engine
          .evaluateWorkbook({
            workbook: workingWorkbook,
            verifySnapshot,
            ...(useFastPath
              ? { baseSnapshotBase64: baseSnapshotForDelta, cellDeltas: collectedCellDeltas }
              : {}),
          })
          .pipe(
            Effect.map((res) => ({ ok: true as const, workbook: res.workbook })),
            Effect.catch((err) => Effect.succeed(mapEngineFailure(err))),
          );
        if (!evaluated.ok) {
          return evaluated;
        }
        rememberTrustedSnapshot(evaluated.workbook);

        const syncedCharts = syncWorkbookChartsIntoEnvelope(
          next,
          evaluated.workbook,
          removedChartIds,
        );
        if (!syncedCharts.ok) {
          return syncedCharts;
        }

        return {
          ok: true as const,
          document: {
            ...next,
            charts: syncedCharts.charts,
            body: {
              ...extraBodyFields,
              workbook: evaluated.workbook,
            },
          },
        };
      }),

    validateEnvelope: (document) => {
      if (
        document.body === undefined ||
        !("workbook" in document.body) ||
        document.body.workbook === undefined
      ) {
        return failDocOp("invalid_payload", "Sheets document body must contain a workbook.");
      }

      const validated = validateStudioSheetsWorkbook(document.body.workbook);
      if (!validated.ok) {
        return mapValidationFailure(validated.issues, "Invalid sheets workbook payload.");
      }

      const seenChartIds = new Set<string>();
      for (const chart of document.charts) {
        seenChartIds.add(chart.id);
      }
      for (const element of document.elements) {
        if (element.chart !== undefined) {
          seenChartIds.add(element.chart.id);
        }
      }
      for (const binding of validated.value.charts) {
        seenChartIds.add(binding.id);
      }
      if (seenChartIds.size > studioMaxDocumentCharts) {
        return failDocOp(
          "limit_exceeded",
          `Sheets document exceeds maximum of ${studioMaxDocumentCharts} charts.`,
        );
      }

      return { ok: true as const };
    },

    computeDiagnostics: (document) => {
      const workbook = extractSheetsWorkbookFromEnvelope(document);
      if (workbook === null) {
        return undefined;
      }
      return collectWorkbookFormulaDiagnostics(workbook).diagnostics;
    },

    preparePreview: ({ document, file, version, request }) => {
      const workbook = extractSheetsWorkbookFromEnvelope(document);
      if (workbook === null) {
        return Effect.succeed(() =>
          Effect.succeed(
            failDocOp("invalid_payload", "Sheets document does not contain a valid workbook."),
          ),
        );
      }
      return Effect.succeed(() =>
        Effect.gen(function* () {
          let previewWorkbook = workbook;
          if (!engine.isEvaluatedWorkbookTrusted(workbook)) {
            const evaluated = yield* engine
              .evaluateWorkbook({
                workbook,
                verifySnapshot: false,
                includeSnapshot: false,
              })
              .pipe(
                Effect.map((res) => ({ ok: true as const, workbook: res.workbook })),
                Effect.catch((err) => Effect.succeed(mapEngineFailure(err))),
              );
            if (!evaluated.ok) {
              return evaluated;
            }
            previewWorkbook = evaluated.workbook;
          }
          return buildSheetsPreviewResult({
            fileId: file.fileId,
            versionId: version.versionId,
            versionNumber: version.versionNumber,
            title: document.title,
            workbook: previewWorkbook,
            ...(request.sheetId !== undefined ? { sheetId: request.sheetId } : {}),
            ...(request.maxRows !== undefined ? { maxRows: request.maxRows } : {}),
            ...(request.maxCols !== undefined ? { maxCols: request.maxCols } : {}),
          });
        }),
      );
    },

    prepareExport: ({ document, file, version, format, sheetId }) => {
      if (format !== "xlsx" && format !== "csv") {
        return Effect.succeed(undefined);
      }
      const workbook = extractSheetsWorkbookFromEnvelope(document);
      if (workbook === null) {
        return Effect.succeed(() =>
          Effect.succeed(
            failDocOp("invalid_payload", "Sheets document does not contain a valid workbook."),
          ),
        );
      }
      const { title } = document;
      const totalChartCount = Math.max(workbook.charts.length, document.charts.length);

      if (format === "csv") {
        return Effect.succeed(() =>
          Effect.gen(function* () {
            // Re-evaluate externally edited or otherwise untrusted `.sheets.json`
            // workbooks before CSV export so stale cached values are never exported.
            let exportWorkbook = workbook;
            if (!engine.isEvaluatedWorkbookTrusted(workbook)) {
              const evaluated = yield* engine
                .evaluateWorkbook({
                  workbook,
                  verifySnapshot: false,
                  includeSnapshot: false,
                })
                .pipe(
                  Effect.map((res) => ({ ok: true as const, workbook: res.workbook })),
                  Effect.catch((err) => Effect.succeed(mapEngineFailure(err))),
                );
              if (!evaluated.ok) {
                return evaluated;
              }
              exportWorkbook = evaluated.workbook;
            }
            const serialized = serializeStudioSheetToCsv(exportWorkbook, {
              ...(sheetId !== undefined ? { sheetId } : {}),
              extraChartCount: totalChartCount,
            });
            if (!serialized.ok) {
              return failDocOp(serialized.code, serialized.message);
            }
            const fileName = downloadNameOf(
              exportWorkbook.sheets.length > 1 ? `${title} - ${serialized.sheet.name}` : title,
              "csv",
            );
            return {
              ok: true as const,
              data: {
                fileId: file.fileId,
                versionId: version.versionId,
                versionNumber: version.versionNumber,
                format: "csv" as const,
                mimeType: "text/csv; charset=utf-8",
                fileName,
                encoding: "utf8" as const,
                contentUtf8: serialized.csv,
                byteLength: Buffer.byteLength(serialized.csv, "utf8"),
                warnings: serialized.warnings,
              },
            };
          }),
        );
      }

      return Effect.succeed(() =>
        engine.exportXlsx({ name: document.title, workbook }).pipe(
          Effect.map((exported) => {
            const warnings = exported.warnings.filter(
              (w) => !w.includes("Studio-native") || totalChartCount <= workbook.charts.length,
            );
            if (totalChartCount > workbook.charts.length) {
              warnings.push(
                `${totalChartCount} Studio-native ${totalChartCount === 1 ? "chart" : "charts"} cannot be embedded as OOXML charts in .xlsx exports and ${totalChartCount === 1 ? "was" : "were"} not included.`,
              );
            }
            const contentBase64 = Buffer.from(exported.xlsxBytes).toString("base64");
            return {
              ok: true as const,
              data: {
                fileId: file.fileId,
                versionId: version.versionId,
                versionNumber: version.versionNumber,
                format: "xlsx" as const,
                mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                fileName: downloadNameOf(title, "xlsx"),
                encoding: "base64" as const,
                contentBase64,
                byteLength: exported.xlsxBytes.byteLength,
                ...(warnings.length > 0 ? { warnings } : {}),
              },
            };
          }),
          Effect.catch((err) => Effect.succeed(mapEngineFailure(err))),
        ),
      );
    },

    exportDocument: ({ document, file, version, format, chartId }) => {
      if (format !== "svg") {
        return Effect.undefined;
      }
      // Let top-level / element charts serve first; fall back to workbook-bound chart specs.
      const hasTopLevel =
        chartId !== undefined
          ? document.charts.some((c) => c.id === chartId) ||
            document.elements.some((e) => e.chart?.id === chartId)
          : document.charts.length > 0 || document.elements.some((e) => e.chart !== undefined);
      if (hasTopLevel) {
        return Effect.undefined;
      }
      const chart = findWorkbookChartSpec(document, chartId);
      if (chart === undefined) {
        return Effect.undefined;
      }
      const svg = renderStudioChartSvg(chart);
      const stem = sanitizeDocumentFileStem(document.title);
      const safeChartStem = sanitizeDocumentFileStem(chart.id);
      return Effect.succeed({
        ok: true as const,
        data: {
          fileId: file.fileId,
          versionId: version.versionId,
          versionNumber: version.versionNumber,
          format: "svg" as const,
          mimeType: "image/svg+xml",
          fileName: `${stem}-${safeChartStem}.svg`,
          encoding: "utf8" as const,
          contentUtf8: svg,
          byteLength: Buffer.byteLength(svg, "utf8"),
        },
      });
    },
  };
};
