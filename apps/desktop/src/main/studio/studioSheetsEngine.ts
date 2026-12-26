import {
  isSheetsWorkerResponse,
  type SheetsWorkerEvaluateSuccess,
  type SheetsWorkerRequest,
  type SheetsWorkerResponse,
  type StudioSheetCellDelta,
  type StudioSheetsWorkbook,
} from "@zeke/shared";
import { Data, Effect } from "effect";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";

/**
 * Isolated Effect 4 client managing the IronCalc WASM worker process
 * (`utilityProcess.fork` in Electron; `node:worker_threads` in Node / Vitest).
 *
 * Lifecycle & resilience invariants:
 * - Per-request hard timeout (default 15s) recycles wedged workers so poison-pill
 *   workbooks can never block Electron Main or subsequent operations.
 * - Bounded in-flight queue (`maxPendingRequests = 64`) prevents unbounded memory
 *   growth under bursty agent loops.
 * - Crash detection (`onExit` / `error`) fails all in-flight requests cleanly
 *   with `StudioSheetsEngineError({ code: "worker_crashed" })` and automatically
 *   spawns a fresh stateless worker on the next request.
 * - Idle shutdown terminates the worker cleanly after inactivity without holding
 *   open timers (`unref()`).
 */

const defaultSheetsWorkerTimeoutMs = 15_000;
const defaultSheetsWorkerIdleMs = 30_000;
const maxPendingSheetsRequests = 64;

export type StudioSheetsEngineErrorCode =
  | "worker_crashed"
  | "timeout"
  | "corrupt_snapshot"
  | "limit_exceeded"
  | "evaluation_failed"
  | "queue_full"
  | "disposed";

export class StudioSheetsEngineError extends Data.TaggedError("StudioSheetsEngineError")<{
  readonly code: StudioSheetsEngineErrorCode;
  readonly message: string;
}> {}

export interface SheetsWorkerHandle {
  readonly send: (message: unknown) => void;
  readonly onMessage: (handler: (message: unknown) => void) => () => void;
  readonly onExit: (handler: (code: number | null) => void) => () => void;
  readonly terminate: () => void;
}

export type SheetsWorkerFactory = () => SheetsWorkerHandle;

export interface EvaluateWorkbookOptions {
  readonly workbook: StudioSheetsWorkbook;
  readonly verifySnapshot?: boolean;
  readonly includeSnapshot?: boolean;
  readonly baseSnapshotBase64?: string;
  readonly cellDeltas?: ReadonlyArray<StudioSheetCellDelta>;
}

export interface EvaluateWorkbookResult {
  readonly workbook: StudioSheetsWorkbook;
  readonly timingMs: SheetsWorkerEvaluateSuccess["timingMs"];
}

export interface ImportXlsxOptions {
  readonly name: string;
  readonly xlsxBytes: Uint8Array;
}

export interface ImportXlsxResult {
  readonly workbook: StudioSheetsWorkbook;
  readonly warnings: ReadonlyArray<string>;
  /** The sheets the file hides, by their `sheetId` in `workbook`. */
  readonly hiddenSheetIds: ReadonlyArray<string>;
}

export interface ExportXlsxOptions {
  readonly name: string;
  readonly workbook: StudioSheetsWorkbook;
}

export interface ExportXlsxResult {
  readonly xlsxBytes: Uint8Array;
  readonly warnings: ReadonlyArray<string>;
}

export interface StudioSheetsEngineService {
  readonly evaluateWorkbook: (
    options: EvaluateWorkbookOptions,
  ) => Effect.Effect<EvaluateWorkbookResult, StudioSheetsEngineError>;
  readonly importXlsx: (
    options: ImportXlsxOptions,
  ) => Effect.Effect<ImportXlsxResult, StudioSheetsEngineError>;
  readonly exportXlsx: (
    options: ExportXlsxOptions,
  ) => Effect.Effect<ExportXlsxResult, StudioSheetsEngineError>;
  readonly ping: () => Effect.Effect<{ readonly wasmReady: boolean }, StudioSheetsEngineError>;
  /**
   * Returns true only when `workbook`'s authoritative inputs AND cached
   * calculated outputs (`value`, `formatted`, `error`, `evaluationSummary`)
   * match a digest produced by this IronCalc engine in the current process.
   * Externally edited `.sheets.json` files therefore miss and re-evaluate.
   */
  readonly isEvaluatedWorkbookTrusted: (workbook: StudioSheetsWorkbook) => boolean;
  readonly restart: () => void;
  readonly dispose: () => void;
}

export interface StudioSheetsEngineOptions {
  readonly workerFactory?: SheetsWorkerFactory;
  readonly timeoutMs?: number;
  readonly idleShutdownMs?: number;
  readonly maxPending?: number;
}

const resolveNodeSheetsWorkerPath = (): string | null => {
  const builtJs = path.join(import.meta.dirname, "studioSheetsWorker.js");
  if (existsSync(builtJs)) {
    return builtJs;
  }
  const sourceTs = path.join(import.meta.dirname, "studioSheetsWorker.ts");
  if (existsSync(sourceTs)) {
    return sourceTs;
  }
  return null;
};

export const makeNodeSheetsWorkerFactory = (): SheetsWorkerFactory => () => {
  const workerPath = resolveNodeSheetsWorkerPath();
  if (workerPath === null) {
    throw new Error("Studio IronCalc worker entrypoint not found.");
  }
  const spawned = new Worker(workerPath);
  spawned.unref();
  let exited = false;
  return {
    send: (message) => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node Worker.postMessage has no targetOrigin
      spawned.postMessage(message);
    },
    onMessage: (handler) => {
      spawned.on("message", handler);
      return () => spawned.off("message", handler);
    },
    onExit: (handler) => {
      const notifyOnce = (code: number | null) => {
        if (exited) {
          return;
        }
        exited = true;
        handler(code);
      };
      const onError = () => notifyOnce(1);
      spawned.on("error", onError);
      spawned.on("exit", notifyOnce);
      return () => {
        spawned.off("error", onError);
        spawned.off("exit", notifyOnce);
      };
    },
    terminate: () => {
      spawned.removeAllListeners();
      spawned.on("error", () => undefined);
      void spawned.terminate().catch(() => undefined);
    },
  };
};

const maxTrustedEvaluatedDigests = 512;

/**
 * Computes a deterministic digest binding both the authoritative inputs/layout
 * AND the cached calculated outputs (`value`, `formatted`, `error`,
 * `evaluationSummary`) of an evaluated `StudioSheetsWorkbook`.
 */
const computeTrustedEvaluatedWorkbookDigest = (workbook: StudioSheetsWorkbook): string => {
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
            return [
              addr,
              c.input,
              c.value ?? null,
              c.formatted ?? null,
              c.error ?? null,
              c.numberFormat ?? null,
              c.style ?? null,
            ] as const;
          }),
      })),
      namedRanges: workbook.namedRanges ?? [],
      charts: workbook.charts,
      ironCalcSnapshotBase64: workbook.ironCalcSnapshotBase64 ?? null,
      evaluationSummary: workbook.evaluationSummary ?? null,
    }),
  );
  return hash.digest("hex");
};

export const makeStudioSheetsEngine = (
  options?: StudioSheetsEngineOptions,
): StudioSheetsEngineService => {
  const trustedEvaluatedDigests = new Set<string>();
  const rememberTrustedEvaluated = (workbook: StudioSheetsWorkbook): void => {
    const digest = computeTrustedEvaluatedWorkbookDigest(workbook);
    if (trustedEvaluatedDigests.has(digest)) {
      trustedEvaluatedDigests.delete(digest);
    } else if (trustedEvaluatedDigests.size >= maxTrustedEvaluatedDigests) {
      const oldest = trustedEvaluatedDigests.values().next().value;
      if (oldest !== undefined) {
        trustedEvaluatedDigests.delete(oldest);
      }
    }
    trustedEvaluatedDigests.add(digest);
  };
  const factory = options?.workerFactory ?? makeNodeSheetsWorkerFactory();
  const timeoutMs = Math.max(50, options?.timeoutMs ?? defaultSheetsWorkerTimeoutMs);
  const idleShutdownMs = Math.max(100, options?.idleShutdownMs ?? defaultSheetsWorkerIdleMs);
  const maxPending = Math.max(1, options?.maxPending ?? maxPendingSheetsRequests);

  let activeWorker: SheetsWorkerHandle | null = null;
  let offMessage: (() => void) | null = null;
  let offExit: (() => void) | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let nextRequestId = 1;
  let disposed = false;

  const pending = new Map<
    number,
    {
      readonly settle: (
        result:
          | { readonly ok: true; readonly response: SheetsWorkerResponse }
          | { readonly ok: false; readonly error: StudioSheetsEngineError },
      ) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();

  const clearIdleTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const resetWorker = (errorCode: StudioSheetsEngineErrorCode, message: string) => {
    clearIdleTimer();
    const worker = activeWorker;
    activeWorker = null;
    offMessage?.();
    offMessage = null;
    offExit?.();
    offExit = null;
    if (worker !== null) {
      try {
        worker.terminate();
      } catch {
        // Best-effort worker cleanup.
      }
    }
    const inflight = Array.from(pending.values());
    pending.clear();
    const error = new StudioSheetsEngineError({ code: errorCode, message });
    for (const entry of inflight) {
      clearTimeout(entry.timer);
      entry.settle({ ok: false, error });
    }
  };

  const scheduleIdleShutdown = () => {
    clearIdleTimer();
    if (disposed || activeWorker === null || pending.size > 0) {
      return;
    }
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (pending.size === 0) {
        resetWorker("worker_crashed", "Sheets worker shut down after idle timeout.");
      }
    }, idleShutdownMs);
    idleTimer.unref?.();
  };

  const ensureWorker = (): SheetsWorkerHandle | null => {
    if (disposed) {
      return null;
    }
    if (activeWorker !== null) {
      clearIdleTimer();
      return activeWorker;
    }
    let worker: SheetsWorkerHandle | null = null;
    try {
      worker = factory();
      const attachedOffMessage = worker.onMessage((raw) => {
        if (!isSheetsWorkerResponse(raw)) {
          return;
        }
        const entry = pending.get(raw.id);
        if (entry === undefined) {
          return;
        }
        pending.delete(raw.id);
        clearTimeout(entry.timer);
        if (!raw.ok && raw.fatal === true) {
          resetWorker("worker_crashed", "Sheets worker encountered a fatal WebAssembly error.");
        } else {
          scheduleIdleShutdown();
        }
        entry.settle({ ok: true, response: raw });
      });
      const spawned = worker;
      const attachedOffExit = worker.onExit((code) => {
        if (activeWorker === spawned) {
          resetWorker(
            "worker_crashed",
            `Sheets calculation worker exited unexpectedly (code ${code ?? "null"}).`,
          );
        }
      });
      activeWorker = worker;
      offMessage = attachedOffMessage;
      offExit = attachedOffExit;
      return worker;
    } catch {
      try {
        worker?.terminate();
      } catch {
        // Best-effort cleanup of half-initialized worker.
      }
      return null;
    }
  };

  const sendRequest = (
    buildRequest: (id: number) => SheetsWorkerRequest,
  ): Effect.Effect<SheetsWorkerResponse, StudioSheetsEngineError> =>
    Effect.callback<SheetsWorkerResponse, StudioSheetsEngineError>((resume) => {
      if (disposed) {
        resume(
          Effect.fail(
            new StudioSheetsEngineError({
              code: "disposed",
              message: "Sheets calculation engine has been shut down.",
            }),
          ),
        );
        return undefined;
      }
      if (pending.size >= maxPending) {
        resume(
          Effect.fail(
            new StudioSheetsEngineError({
              code: "queue_full",
              message: "Too many concurrent spreadsheet calculations are in flight.",
            }),
          ),
        );
        return undefined;
      }
      const worker = ensureWorker();
      if (worker === null) {
        resume(
          Effect.fail(
            new StudioSheetsEngineError({
              code: "worker_crashed",
              message: "Could not start the spreadsheet calculation worker.",
            }),
          ),
        );
        return undefined;
      }

      const id = nextRequestId++;
      const request = buildRequest(id);

      const settle = (
        result:
          | { readonly ok: true; readonly response: SheetsWorkerResponse }
          | { readonly ok: false; readonly error: StudioSheetsEngineError },
      ) => {
        if (result.ok) {
          resume(Effect.succeed(result.response));
        } else {
          resume(Effect.fail(result.error));
        }
      };

      const timer = setTimeout(() => {
        const entry = pending.get(id);
        if (entry === undefined) {
          return;
        }
        pending.delete(id);
        resetWorker(
          "timeout",
          `Spreadsheet calculation timed out after ${timeoutMs}ms; worker recycled.`,
        );
        settle({
          ok: false,
          error: new StudioSheetsEngineError({
            code: "timeout",
            message: `Spreadsheet calculation timed out after ${timeoutMs}ms.`,
          }),
        });
      }, timeoutMs);
      timer.unref?.();

      pending.set(id, { settle, timer });
      try {
        worker.send(request);
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        resetWorker("worker_crashed", "Failed to send request to spreadsheet calculation worker.");
        settle({
          ok: false,
          error: new StudioSheetsEngineError({
            code: "worker_crashed",
            message: err instanceof Error ? err.message : "Failed to dispatch sheets worker call.",
          }),
        });
      }

      return Effect.sync(() => {
        const entry = pending.get(id);
        if (entry !== undefined) {
          pending.delete(id);
          clearTimeout(entry.timer);
          scheduleIdleShutdown();
        }
      });
    });

  return {
    evaluateWorkbook: (evalOptions) =>
      sendRequest((id) => ({
        id,
        op: "evaluate_workbook",
        workbook: evalOptions.workbook,
        ...(evalOptions.verifySnapshot !== undefined
          ? { verifySnapshot: evalOptions.verifySnapshot }
          : {}),
        ...(evalOptions.includeSnapshot !== undefined
          ? { includeSnapshot: evalOptions.includeSnapshot }
          : {}),
        ...(evalOptions.baseSnapshotBase64 !== undefined
          ? { baseSnapshotBase64: evalOptions.baseSnapshotBase64 }
          : {}),
        ...(evalOptions.cellDeltas !== undefined ? { cellDeltas: evalOptions.cellDeltas } : {}),
      })).pipe(
        Effect.flatMap((response) => {
          if (!response.ok) {
            return Effect.fail(
              new StudioSheetsEngineError({
                code:
                  response.code === "corrupt_snapshot"
                    ? "corrupt_snapshot"
                    : response.code === "limit_exceeded"
                      ? "limit_exceeded"
                      : "evaluation_failed",
                message: response.message,
              }),
            );
          }
          if (response.op !== "evaluate_workbook") {
            return Effect.fail(
              new StudioSheetsEngineError({
                code: "evaluation_failed",
                message: "Unexpected worker response type for evaluate_workbook.",
              }),
            );
          }
          rememberTrustedEvaluated(response.workbook);
          return Effect.succeed({
            workbook: response.workbook,
            timingMs: response.timingMs,
          });
        }),
      ),

    importXlsx: (importOptions) =>
      sendRequest((id) => ({
        id,
        op: "import_xlsx",
        name: importOptions.name,
        xlsxBytes: importOptions.xlsxBytes,
      })).pipe(
        Effect.flatMap((response) => {
          if (!response.ok) {
            return Effect.fail(
              new StudioSheetsEngineError({
                code: response.code === "limit_exceeded" ? "limit_exceeded" : "evaluation_failed",
                message: response.message,
              }),
            );
          }
          if (response.op !== "import_xlsx") {
            return Effect.fail(
              new StudioSheetsEngineError({
                code: "evaluation_failed",
                message: "Unexpected worker response type for import_xlsx.",
              }),
            );
          }
          return Effect.succeed({
            workbook: response.workbook,
            warnings: response.warnings,
            hiddenSheetIds: response.hiddenSheetIds,
          });
        }),
      ),

    exportXlsx: (exportOptions) =>
      sendRequest((id) => ({
        id,
        op: "export_xlsx",
        name: exportOptions.name,
        workbook: exportOptions.workbook,
      })).pipe(
        Effect.flatMap((response) => {
          if (!response.ok) {
            return Effect.fail(
              new StudioSheetsEngineError({
                code: response.code === "limit_exceeded" ? "limit_exceeded" : "evaluation_failed",
                message: response.message,
              }),
            );
          }
          if (response.op !== "export_xlsx") {
            return Effect.fail(
              new StudioSheetsEngineError({
                code: "evaluation_failed",
                message: "Unexpected worker response type for export_xlsx.",
              }),
            );
          }
          return Effect.succeed({
            xlsxBytes: response.xlsxBytes,
            warnings: response.warnings,
          });
        }),
      ),

    ping: () =>
      sendRequest((id) => ({ id, op: "ping" })).pipe(
        Effect.flatMap((response) => {
          if (!response.ok) {
            return Effect.fail(
              new StudioSheetsEngineError({
                code: "evaluation_failed",
                message: response.message,
              }),
            );
          }
          if (response.op !== "ping") {
            return Effect.fail(
              new StudioSheetsEngineError({
                code: "evaluation_failed",
                message: "Unexpected worker response type for ping.",
              }),
            );
          }
          return Effect.succeed({ wasmReady: response.wasmReady });
        }),
      ),

    isEvaluatedWorkbookTrusted: (workbook) =>
      workbook.evaluationSummary !== undefined &&
      trustedEvaluatedDigests.has(computeTrustedEvaluatedWorkbookDigest(workbook)),

    restart: () => {
      if (!disposed) {
        resetWorker("worker_crashed", "Spreadsheet calculation worker was manually restarted.");
      }
    },

    dispose: () => {
      disposed = true;
      resetWorker("disposed", "Spreadsheet calculation engine disposed.");
    },
  };
};
