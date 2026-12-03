// pdf.js ships no types for its worker module; `pdfWorker.ts` reads one
// export only, to know the module loaded.
declare module "pdfjs-dist/build/pdf.worker.mjs" {
  export const WorkerMessageHandler: unknown;
}
