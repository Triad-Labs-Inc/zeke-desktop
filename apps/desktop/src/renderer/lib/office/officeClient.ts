import { OfficeParseError } from "../../../office/ooxmlZip.ts";
import type { ParsedPptxDeck } from "../../../office/parsePptx.ts";
import type { ParsedXlsxWorkbook } from "../../../office/parseXlsx.ts";
import { officeWorkerRefused, type OfficeWorkerResponse } from "./officeWorkerProtocol.ts";

/**
 * Browser client for the sandboxed `blob:` Office Web Worker (`officeWorker.ts`).
 *
 * Isolates all `.xlsx` and `.pptx` ZIP/XML parsing off the main UI thread inside
 * a network-blocked `blob:` worker inheriting the window's CSP. Hung, crashed, or
 * refused workers are terminated immediately and transparently respawned on the
 * next parse so a malformed document can never poison future previews.
 */

export const officeParseTimeoutMs = 15_000;

interface PendingRequest {
  readonly worker: OfficeWorkerLike;
  readonly resolve: (response: OfficeWorkerResponse) => void;
  readonly reject: (error: OfficeParseError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface OfficeWorkerMessageEvent {
  readonly data: unknown;
}

interface OfficeWorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: "message", listener: (event: OfficeWorkerMessageEvent) => void): void;
  addEventListener(type: "error", listener: () => void): void;
  terminate(): void;
}

const isOfficeWorkerResponse = (value: unknown): value is OfficeWorkerResponse =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "id") === "number" &&
  typeof Reflect.get(value, "ok") === "boolean";

export const makeOfficeSession = (options: {
  readonly makeWorker: () => Promise<OfficeWorkerLike>;
  readonly timeoutMs?: number;
}) => {
  const timeoutMs = options.timeoutMs ?? officeParseTimeoutMs;
  let workerPromise: Promise<OfficeWorkerLike> | null = null;
  let liveWorker: OfficeWorkerLike | null = null;
  let spawnGeneration = 0;
  let nextId = 0;
  const pending = new Map<number, PendingRequest>();

  const failWorkerAndReset = (worker: OfficeWorkerLike | null, error: OfficeParseError) => {
    // Ignore stale events from a previously terminated worker after a respawn.
    if (worker !== null && worker !== liveWorker) {
      return;
    }
    spawnGeneration += 1;
    const targetWorker = worker ?? liveWorker;
    liveWorker = null;
    workerPromise = null;
    if (targetWorker !== null) {
      try {
        targetWorker.terminate();
      } catch {
        // Already terminated.
      }
    }
    for (const [id, entry] of Array.from(pending.entries())) {
      if (targetWorker === null || entry.worker === targetWorker) {
        clearTimeout(entry.timer);
        pending.delete(id);
        entry.reject(error);
      }
    }
  };

  const ensureWorker = (): Promise<OfficeWorkerLike> => {
    if (workerPromise !== null) {
      return workerPromise;
    }
    const gen = (spawnGeneration += 1);
    const created = options
      .makeWorker()
      .then((worker) => {
        if (gen !== spawnGeneration) {
          try {
            worker.terminate();
          } catch {
            // Already terminated.
          }
          throw new OfficeParseError("worker_failed", "Office preview worker was disposed.");
        }
        liveWorker = worker;
        worker.addEventListener("message", (event: OfficeWorkerMessageEvent) => {
          if (worker !== liveWorker) {
            return;
          }
          if (event.data === officeWorkerRefused) {
            failWorkerAndReset(
              worker,
              new OfficeParseError(
                "worker_refused",
                "Office preview worker refused to start because network isolation failed.",
              ),
            );
            return;
          }
          if (!isOfficeWorkerResponse(event.data)) {
            return;
          }
          const data = event.data;
          const entry = pending.get(data.id);
          if (entry === undefined || entry.worker !== worker) {
            return;
          }
          clearTimeout(entry.timer);
          pending.delete(data.id);
          entry.resolve(data);
        });
        worker.addEventListener("error", () => {
          failWorkerAndReset(
            worker,
            new OfficeParseError("worker_failed", "The Office preview worker crashed."),
          );
        });
        return worker;
      })
      .catch((error) => {
        if (gen === spawnGeneration) {
          workerPromise = null;
          liveWorker = null;
        }
        throw error instanceof OfficeParseError
          ? error
          : new OfficeParseError("worker_failed", "Could not start the Office preview worker.");
      });
    workerPromise = created;
    return created;
  };

  const run = async (kind: "xlsx" | "pptx", bytes: Uint8Array): Promise<OfficeWorkerResponse> => {
    const worker = await ensureWorker();
    if (worker !== liveWorker) {
      throw new OfficeParseError("worker_failed", "Office preview worker was reset.");
    }
    const id = (nextId += 1);
    const copy = bytes.slice();
    return await new Promise<OfficeWorkerResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = pending.get(id);
        if (entry === undefined || entry.worker !== worker) {
          return;
        }
        const timeoutError = new OfficeParseError(
          "timeout",
          "Preview timed out while parsing this file. Use Open externally to view it.",
        );
        if (worker === liveWorker) {
          failWorkerAndReset(worker, timeoutError);
        } else {
          pending.delete(id);
          entry.reject(timeoutError);
        }
      }, timeoutMs);
      pending.set(id, { worker, resolve, reject, timer });
      try {
        worker.postMessage({ id, kind, bytes: copy }, [copy.buffer]);
      } catch {
        clearTimeout(timer);
        pending.delete(id);
        failWorkerAndReset(
          worker,
          new OfficeParseError("worker_failed", "Could not transfer file bytes to preview worker."),
        );
        reject(
          new OfficeParseError("worker_failed", "Could not transfer file bytes to preview worker."),
        );
      }
    });
  };

  return {
    parseXlsx: async (bytes: Uint8Array): Promise<ParsedXlsxWorkbook> => {
      const response = await run("xlsx", bytes);
      if (!response.ok) {
        throw new OfficeParseError(response.code, response.message);
      }
      if (response.kind !== "xlsx") {
        throw new OfficeParseError("worker_failed", "Unexpected worker response for spreadsheet.");
      }
      return response.workbook;
    },
    parsePptx: async (bytes: Uint8Array): Promise<ParsedPptxDeck> => {
      const response = await run("pptx", bytes);
      if (!response.ok) {
        throw new OfficeParseError(response.code, response.message);
      }
      if (response.kind !== "pptx") {
        throw new OfficeParseError("worker_failed", "Unexpected worker response for presentation.");
      }
      return response.deck;
    },
    dispose: () => {
      failWorkerAndReset(
        null,
        new OfficeParseError("worker_failed", "Office preview worker was disposed."),
      );
    },
  };
};

const browserOfficeSession = makeOfficeSession({
  makeWorker: async () => {
    const { default: OfficeWorker } = await import("./officeWorker.ts?worker&inline");
    return new OfficeWorker({ name: "office" });
  },
});

/**
 * Browser Office parser entry point; tests may replace `parseXlsx` / `parsePptx`
 * (just like `pdfWork` in `lib/pdf.ts`) because jsdom has no Web Workers.
 */
export const officeWork: {
  parseXlsx: (bytes: Uint8Array) => Promise<ParsedXlsxWorkbook>;
  parsePptx: (bytes: Uint8Array) => Promise<ParsedPptxDeck>;
} = {
  parseXlsx: (bytes) => browserOfficeSession.parseXlsx(bytes),
  parsePptx: (bytes) => browserOfficeSession.parsePptx(bytes),
};
