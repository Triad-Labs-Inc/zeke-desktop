/**
 * What the PDF worker's entry (`pdfWorker.ts`) posts when its guard
 * failed; `pdf.ts` terminates the worker on it. Its own module, so the
 * worker imports no more of the window's code than this string. pdf.js's
 * own message handler ignores it: it carries none of pdf.js's names.
 */
export const pdfWorkerRefused = "zeke-pdf-worker-refused";
