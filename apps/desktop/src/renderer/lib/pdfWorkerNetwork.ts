import { removeNetwork } from "./pdfWorkerGuard.ts";

/**
 * Run on import, inside the PDF worker only: `pdfWorker.ts` imports this
 * module before pdf.js's worker code, and modules run in the order they
 * are imported, so the network is gone before any of pdf.js runs. Never
 * import it anywhere else: it would take the network from that scope too.
 *
 * `networkLeft` is the names a refusal left in place (none in Chromium);
 * the worker entry reads it so the import is not a bare side effect.
 */
export const networkLeft: ReadonlyArray<string> = removeNetwork(globalThis);
