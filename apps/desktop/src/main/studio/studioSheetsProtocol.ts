import type { StudioSheetCellDelta, StudioSheetsWorkbook } from "@zeke/shared/studioSheets";

/**
 * Typed wire protocol between `studioSheetsEngine.ts` (Electron Main) and
 * `studioSheetsWorker.ts` (isolated Electron `utilityProcess` / Node worker).
 */

export type SheetsWorkerErrorCode = "corrupt_snapshot" | "evaluation_failed" | "invalid_request";

export interface SheetsWorkerEvaluateRequest {
  readonly id: number;
  readonly op: "evaluate_workbook";
  readonly workbook: StudioSheetsWorkbook;
  readonly verifySnapshot?: boolean;
  readonly includeSnapshot?: boolean;
  readonly baseSnapshotBase64?: string;
  readonly cellDeltas?: ReadonlyArray<StudioSheetCellDelta>;
}

export interface SheetsWorkerPingRequest {
  readonly id: number;
  readonly op: "ping";
}

export type SheetsWorkerRequest = SheetsWorkerEvaluateRequest | SheetsWorkerPingRequest;

export interface SheetsWorkerEvaluateSuccess {
  readonly id: number;
  readonly ok: true;
  readonly op: "evaluate_workbook";
  readonly workbook: StudioSheetsWorkbook;
  readonly timingMs: {
    readonly hydrateMs: number;
    readonly evaluateMs: number;
    readonly readbackMs: number;
    readonly totalMs: number;
    readonly usedSnapshotFastPath: boolean;
  };
}

export interface SheetsWorkerPingSuccess {
  readonly id: number;
  readonly ok: true;
  readonly op: "ping";
  readonly wasmReady: boolean;
}

export interface SheetsWorkerFailure {
  readonly id: number;
  readonly ok: false;
  readonly code: SheetsWorkerErrorCode;
  readonly message: string;
  /** True when WebAssembly panicked/trapped and the worker should be recycled. */
  readonly fatal?: boolean;
}

export type SheetsWorkerResponse =
  SheetsWorkerEvaluateSuccess | SheetsWorkerPingSuccess | SheetsWorkerFailure;

export const isSheetsWorkerRequest = (value: unknown): value is SheetsWorkerRequest => {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  if (
    !("id" in value) ||
    typeof value.id !== "number" ||
    !("op" in value) ||
    typeof value.op !== "string"
  ) {
    return false;
  }
  if (value.op === "ping") {
    return true;
  }
  return (
    value.op === "evaluate_workbook" &&
    "workbook" in value &&
    typeof value.workbook === "object" &&
    value.workbook !== null
  );
};

export const isSheetsWorkerResponse = (value: unknown): value is SheetsWorkerResponse => {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  if (
    !("id" in value) ||
    typeof value.id !== "number" ||
    !("ok" in value) ||
    typeof value.ok !== "boolean"
  ) {
    return false;
  }
  if (value.ok) {
    return (
      "op" in value &&
      (value.op === "ping" ||
        (value.op === "evaluate_workbook" &&
          "workbook" in value &&
          typeof value.workbook === "object" &&
          value.workbook !== null))
    );
  }
  return (
    "code" in value &&
    typeof value.code === "string" &&
    "message" in value &&
    typeof value.message === "string"
  );
};
