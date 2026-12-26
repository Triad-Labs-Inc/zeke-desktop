import { Schema } from "effect";
import {
  studioMaxSheetCols,
  studioMaxSheetFormulaLength,
  studioMaxSheetNumberFormatLength,
  studioMaxSheetRows,
  studioSheetCellAligns,
  studioSheetsSchemaVersion,
  type StudioSheetsWorkbook,
} from "./studioSheetsTypes.ts";

/**
 * Effect 4 `Schema` wire contract between Electron Main (`studioSheetsEngine.ts`)
 * and the isolated IronCalc WASM worker (`studioSheetsWorker.ts`).
 */

export const SheetsWorkerErrorCodeSchema = Schema.Literals([
  "corrupt_snapshot",
  "evaluation_failed",
  "invalid_request",
  "limit_exceeded",
]);
export type SheetsWorkerErrorCode = typeof SheetsWorkerErrorCodeSchema.Type;

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const NonNegativeFinite = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

export const StudioSheetCellStyleWireSchema = Schema.Struct({
  bold: Schema.optionalKey(Schema.Boolean),
  italic: Schema.optionalKey(Schema.Boolean),
  align: Schema.optionalKey(Schema.Literals(studioSheetCellAligns)),
  bgColor: Schema.optionalKey(Schema.String),
  textColor: Schema.optionalKey(Schema.String),
});

export const StudioSheetCellDeltaSchema = Schema.Struct({
  sheetIndex: NonNegativeInt,
  row: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(studioMaxSheetRows),
  ),
  col: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(studioMaxSheetCols),
  ),
  input: Schema.String.check(Schema.isMaxLength(studioMaxSheetFormulaLength)),
  cleared: Schema.Boolean,
  numberFormat: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(studioMaxSheetNumberFormatLength))),
  ),
  style: Schema.optionalKey(Schema.NullOr(StudioSheetCellStyleWireSchema)),
});

/**
 * Lightweight structural guard for `StudioSheetsWorkbook` crossing the
 * Main <-> Worker `postMessage` boundary without re-walking 40k+ cells on
 * every IPC hop (full bounded IR validation runs via `validateStudioSheetsWorkbook`).
 */
export const StudioSheetsWorkbookWireSchema = Schema.declare<StudioSheetsWorkbook>(
  (input): input is StudioSheetsWorkbook =>
    typeof input === "object" &&
    input !== null &&
    !Array.isArray(input) &&
    "schemaVersion" in input &&
    input.schemaVersion === studioSheetsSchemaVersion &&
    "sheets" in input &&
    Array.isArray(input.sheets) &&
    "charts" in input &&
    Array.isArray(input.charts),
  { title: "StudioSheetsWorkbook" },
);

export const studioMaxSheetsWorkerXlsxBytes = 32 * 1024 * 1024;

const Uint8ArrayWireSchema = Schema.declare<Uint8Array>(
  (input): input is Uint8Array =>
    ArrayBuffer.isView(input) &&
    (input instanceof Uint8Array ||
      Object.prototype.toString.call(input) === "[object Uint8Array]") &&
    input.byteLength <= studioMaxSheetsWorkerXlsxBytes,
  { title: "Uint8Array" },
);

export const SheetsWorkerEvaluateRequestSchema = Schema.Struct({
  id: NonNegativeInt,
  op: Schema.Literal("evaluate_workbook"),
  workbook: StudioSheetsWorkbookWireSchema,
  verifySnapshot: Schema.optionalKey(Schema.Boolean),
  includeSnapshot: Schema.optionalKey(Schema.Boolean),
  baseSnapshotBase64: Schema.optionalKey(Schema.String),
  cellDeltas: Schema.optionalKey(Schema.Array(StudioSheetCellDeltaSchema)),
});
export type SheetsWorkerEvaluateRequest = typeof SheetsWorkerEvaluateRequestSchema.Type;

export const SheetsWorkerImportXlsxRequestSchema = Schema.Struct({
  id: NonNegativeInt,
  op: Schema.Literal("import_xlsx"),
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  xlsxBytes: Uint8ArrayWireSchema,
});
export type SheetsWorkerImportXlsxRequest = typeof SheetsWorkerImportXlsxRequestSchema.Type;

export const SheetsWorkerExportXlsxRequestSchema = Schema.Struct({
  id: NonNegativeInt,
  op: Schema.Literal("export_xlsx"),
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  workbook: StudioSheetsWorkbookWireSchema,
});
export type SheetsWorkerExportXlsxRequest = typeof SheetsWorkerExportXlsxRequestSchema.Type;

export const SheetsWorkerPingRequestSchema = Schema.Struct({
  id: NonNegativeInt,
  op: Schema.Literal("ping"),
});
export type SheetsWorkerPingRequest = typeof SheetsWorkerPingRequestSchema.Type;

export const SheetsWorkerRequestSchema = Schema.Union([
  SheetsWorkerEvaluateRequestSchema,
  SheetsWorkerImportXlsxRequestSchema,
  SheetsWorkerExportXlsxRequestSchema,
  SheetsWorkerPingRequestSchema,
]);
export type SheetsWorkerRequest = typeof SheetsWorkerRequestSchema.Type;

export const SheetsWorkerTimingSchema = Schema.Struct({
  hydrateMs: NonNegativeFinite,
  evaluateMs: NonNegativeFinite,
  readbackMs: NonNegativeFinite,
  totalMs: NonNegativeFinite,
  usedSnapshotFastPath: Schema.Boolean,
});
export type SheetsWorkerTiming = typeof SheetsWorkerTimingSchema.Type;

export const SheetsWorkerEvaluateSuccessSchema = Schema.Struct({
  id: NonNegativeInt,
  ok: Schema.Literal(true),
  op: Schema.Literal("evaluate_workbook"),
  workbook: StudioSheetsWorkbookWireSchema,
  timingMs: SheetsWorkerTimingSchema,
});
export type SheetsWorkerEvaluateSuccess = typeof SheetsWorkerEvaluateSuccessSchema.Type;

export const SheetsWorkerImportXlsxSuccessSchema = Schema.Struct({
  id: NonNegativeInt,
  ok: Schema.Literal(true),
  op: Schema.Literal("import_xlsx"),
  workbook: StudioSheetsWorkbookWireSchema,
  warnings: Schema.Array(Schema.String),
  /** The sheets the file hides, by their `sheetId` in `workbook`, which has them all. */
  hiddenSheetIds: Schema.Array(Schema.String),
});
export type SheetsWorkerImportXlsxSuccess = typeof SheetsWorkerImportXlsxSuccessSchema.Type;

export const SheetsWorkerExportXlsxSuccessSchema = Schema.Struct({
  id: NonNegativeInt,
  ok: Schema.Literal(true),
  op: Schema.Literal("export_xlsx"),
  xlsxBytes: Uint8ArrayWireSchema,
  warnings: Schema.Array(Schema.String),
});
export type SheetsWorkerExportXlsxSuccess = typeof SheetsWorkerExportXlsxSuccessSchema.Type;

export const SheetsWorkerPingSuccessSchema = Schema.Struct({
  id: NonNegativeInt,
  ok: Schema.Literal(true),
  op: Schema.Literal("ping"),
  wasmReady: Schema.Boolean,
});
export type SheetsWorkerPingSuccess = typeof SheetsWorkerPingSuccessSchema.Type;

export const SheetsWorkerFailureSchema = Schema.Struct({
  id: NonNegativeInt,
  ok: Schema.Literal(false),
  code: SheetsWorkerErrorCodeSchema,
  message: Schema.String,
  /** True when WebAssembly panicked/trapped and the worker should be recycled. */
  fatal: Schema.optionalKey(Schema.Boolean),
});
export type SheetsWorkerFailure = typeof SheetsWorkerFailureSchema.Type;

export const SheetsWorkerResponseSchema = Schema.Union([
  SheetsWorkerEvaluateSuccessSchema,
  SheetsWorkerImportXlsxSuccessSchema,
  SheetsWorkerExportXlsxSuccessSchema,
  SheetsWorkerPingSuccessSchema,
  SheetsWorkerFailureSchema,
]);
export type SheetsWorkerResponse = typeof SheetsWorkerResponseSchema.Type;

export const isSheetsWorkerRequest = Schema.is(SheetsWorkerRequestSchema);
export const isSheetsWorkerResponse = Schema.is(SheetsWorkerResponseSchema);
