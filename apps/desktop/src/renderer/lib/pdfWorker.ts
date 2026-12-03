// The PDF worker's entry, built inline and started by `pdf.ts` as a classic
// worker from a `blob:` address (so it takes the window's Content Security
// Policy), and handed to pdf.js as `GlobalWorkerOptions.workerPort`. Only
// Vite's own line revoking that address runs before these imports.
//
// The order of these imports is the point: `pdfWorkerNetwork.ts` takes
// every way to the network away from this scope (`pdfWorkerGuard.ts`)
// when it runs, and ES modules run in import order, so it runs before any
// of pdf.js's worker code. The imports are static on purpose: pdf.js's
// worker listens for the window's first messages as soon as its module
// runs, and a dynamic `import()` would leave the window's first messages
// with no listener.
import { networkLeft } from "./pdfWorkerNetwork.ts";
import { WorkerMessageHandler } from "pdfjs-dist/build/pdf.worker.mjs";
import { pdfWorkerRefused } from "./pdfWorkerSignal.ts";

// pdf.js's worker module starts listening by itself when it runs in a
// worker (`WorkerMessageHandler`'s static block): nothing to call here.
// A scope that kept a way out tells the window, which terminates this
// worker and fails the opens on it (`makePdfSession` in `pdf.ts`), and
// closes itself so pdf.js answers nothing meanwhile.
if (networkLeft.length > 0 || typeof WorkerMessageHandler !== "function") {
  postMessage(pdfWorkerRefused);
  close();
}
