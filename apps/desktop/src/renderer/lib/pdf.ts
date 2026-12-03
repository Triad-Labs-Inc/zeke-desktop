import type { PdfUnopenableReason } from "@zeke/shared";
import type { PDFDocumentProxy, PDFPageProxy, PageViewport } from "pdfjs-dist";
import { pdfWorkerRefused } from "./pdfWorkerSignal.ts";

/**
 * The one module of the window that uses pdf.js (`pdfjs-dist`, a lint
 * rule keeps it here and in the worker's entry, `pdfWorker.ts`): it opens
 * a PDF from its bytes, says its pages' sizes, draws a page on a canvas
 * and lays its text over it for selection. The reader (`pdf-reader.tsx`)
 * and the message box's preview of an attached PDF (`imagePreviews.ts`)
 * go through {@link pdfWork}, which tests replace: jsdom has no canvas
 * and no workers.
 *
 * What keeps a PDF from doing anything but being drawn:
 *
 * - pdf.js gets the bytes whole and never an address
 *   (`getDocument({ data })`), with no address for fonts, character maps,
 *   colour profiles or WebAssembly either, and range, stream and
 *   prefetching off: it has nothing to fetch. The cost: a font the PDF
 *   does not embed falls back to a system font, text in Chinese, Japanese
 *   or Korean that needs Adobe's character maps can show wrong, and an
 *   image in JPEG 2000 or JBIG2 (decoded by WebAssembly) is left blank.
 * - No forms, no XFA, no scripts: `enableXfa` and `enableScripting` off,
 *   and no AnnotationLayer at all. Annotations are drawn on the canvas
 *   (`AnnotationMode.ENABLE`) as pictures, so a link shows and never
 *   opens. `isEvalSupported` is off too: pdf.js 6.5 no longer reads it,
 *   but a version that does stays safe. The text layer is spans of
 *   transparent text for selection only; it holds no link.
 * - Images are bounded (`maxImageSize`, `canvasMaxAreaInBytes`), and so is
 *   every canvas the window draws a page on ({@link canvasSizeOf}).
 * - pdf.js parses in a worker of our own (`pdfWorker.ts`), handed over as
 *   `GlobalWorkerOptions.workerPort`. It starts from a `blob:` address
 *   (`browserLibrary`), so it takes the window's Content Security Policy:
 *   nothing to connect to but `'self'`, and `script-src 'self'` blocks a
 *   dynamic `import()` of anything else. A worker loaded from its own
 *   file would take none in the packaged app (`file:`). The second wall:
 *   its scope has the network taken away before pdf.js's worker code runs
 *   (`pdfWorkerGuard.ts`), against pdf.js itself asking for something it
 *   should not. Rendering stays in the window (`disableWorkerRendering`):
 *   no second worker is started.
 *
 * A dead or hung worker never breaks PDFs for the run: an open (with page
 * 1's size) has {@link pdfOpenTimeLimitMillis}; past it, on the worker's
 * `error`, or when the worker posts that its guard failed, the worker is
 * terminated, what was open on it fails (the reader offers Try again),
 * and the next open starts a new one ({@link makePdfSession}). Only pdf.js's own verdict on the bytes (a
 * password, an invalid PDF) is {@link PdfOpenFailed}; every other failure
 * is {@link PdfNotOpened}, which the reader offers to try again.
 *
 * pdf.js is loaded the first time a PDF is opened (its own chunk), and
 * the worker then lives until it breaks, shared by every document.
 */

/** pdf.js's own verdict on the bytes: `locked` with a password, else `broken`. */
export class PdfOpenFailed extends Error {
  readonly reason: PdfUnopenableReason;
  constructor(reason: PdfUnopenableReason) {
    super(
      reason === "locked" ? "The PDF is locked with a password." : "The PDF could not be read.",
    );
    this.name = "PdfOpenFailed";
    this.reason = reason;
  }
}

/**
 * Work that failed for anything but the bytes: pdf.js's chunk or the
 * worker could not load, the worker broke or hung, the open was
 * cancelled, or a page was measured, drawn or given its text after the
 * worker its document was opened on broke. It says nothing of the file.
 */
export class PdfNotOpened extends Error {
  constructor() {
    super("The PDF could not be opened now.");
    this.name = "PdfNotOpened";
  }
}

/** A page's size at 100%, in CSS pixels (a PDF's point is 96/72 of one). */
export interface PdfPageSize {
  readonly width: number;
  readonly height: number;
}

/**
 * Work on a page under way: `done` answers `drawn` or `cancelled` (after
 * `cancel`), and fails only when the page could not be drawn.
 */
export interface PdfTask {
  readonly done: Promise<"drawn" | "cancelled">;
  cancel(): void;
}

/** An open PDF. */
export interface PdfDocument {
  readonly pageCount: number;
  /** Page `pageNumber`'s (1 to `pageCount`) size at 100%, held to {@link maxPageSide}. */
  pageSize(pageNumber: number): Promise<PdfPageSize>;
  /**
   * Draws page `pageNumber` on `canvas` at `scale` (1 is 100%), its
   * bitmap `pixelRatio` times sharper, within {@link maxCanvasPixels}.
   * The caller sizes the canvas's box; this sets only its bitmap.
   */
  draw(pageNumber: number, canvas: HTMLCanvasElement, scale: number, pixelRatio: number): PdfTask;
  /** Lays page `pageNumber`'s text in `container` at `scale`, transparent, for selection. */
  drawText(pageNumber: number, container: HTMLElement, scale: number): PdfTask;
  /** Lets page `pageNumber`'s resources go while it is far from view. */
  release(pageNumber: number): void;
  /** Destroys the document and its loading task; its bytes go with them. */
  close(): Promise<void>;
}

/** An open under way: `document`, or `cancel` to stop it and let the bytes go. */
export interface PdfOpening {
  readonly document: Promise<PdfDocument>;
  cancel(): void;
}

/** How long an open, with page 1's size, may take before the worker counts as hung. */
export const pdfOpenTimeLimitMillis = 20_000;

/**
 * The largest side a page is taken to have, in CSS pixels at 100%: a PDF
 * says its own sizes, and the spec's largest page is 200 inches.
 */
export const maxPageSide = 19_200;

/**
 * The most pixels one page's canvas holds: past it the bitmap is drawn
 * less sharp, never larger (a page zoomed far on a 2x display would take
 * hundreds of megabytes). 4096 by 4096.
 */
export const maxCanvasPixels = 4096 * 4096;

/** The longest side of a page's canvas, whatever its area. */
export const maxCanvasSide = 16_384;

/** The largest image pdf.js decodes, in pixels: past it the image is left out. */
const maxImagePixels = 50_000_000;

/** A page's size as a PDF says it, held between 1 and {@link maxPageSide} (and 1 for nonsense). */
export const clampedPageSize = (width: number, height: number): PdfPageSize => ({
  width: clampedSide(width),
  height: clampedSide(height),
});

const clampedSide = (value: number) =>
  Number.isFinite(value) ? Math.min(maxPageSide, Math.max(1, value)) : 1;

/**
 * The bitmap of a page shown `width` by `height` CSS pixels on a display
 * of `pixelRatio`: as sharp as the display, but never past
 * {@link maxCanvasPixels} or {@link maxCanvasSide}, at least 1 by 1.
 * `ratio` is the scale of the bitmap to the box.
 */
export function canvasSizeOf(
  width: number,
  height: number,
  pixelRatio: number,
): { readonly width: number; readonly height: number; readonly ratio: number } {
  const shownWidth = Math.max(1, width);
  const shownHeight = Math.max(1, height);
  const wanted = Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : 1;
  const ratio = Math.min(
    wanted,
    Math.sqrt(maxCanvasPixels / (shownWidth * shownHeight)),
    maxCanvasSide / shownWidth,
    maxCanvasSide / shownHeight,
  );
  return {
    width: Math.max(1, Math.floor(shownWidth * ratio)),
    height: Math.max(1, Math.floor(shownHeight * ratio)),
    ratio,
  };
}

/** CSS pixels per PDF point. */
const cssUnitsPerPoint = 96 / 72;

type PdfJs = typeof import("pdfjs-dist");

/** pdf.js's own verdict on the bytes, from the error its open rejected with; `null` for anything else. */
const verdictOf = (error: unknown): PdfUnopenableReason | null => {
  const name: unknown =
    typeof error === "object" && error !== null ? Reflect.get(error, "name") : null;
  return name === "PasswordException" ? "locked" : name === "InvalidPDFException" ? "broken" : null;
};

const isCancelled = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  Reflect.get(error, "name") === "RenderingCancelledException";

/** `page`'s viewport at `scale`, 1 being 100% in CSS pixels. */
const viewportOf = (page: PDFPageProxy, scale: number): PageViewport =>
  page.getViewport({ scale: scale * cssUnitsPerPoint });

function documentOf(
  pdfJs: PdfJs,
  proxy: PDFDocumentProxy,
  destroy: () => Promise<void>,
): PdfDocument {
  const pages = new Map<number, Promise<PDFPageProxy>>();
  const pageOf = (pageNumber: number) => {
    let page = pages.get(pageNumber);
    if (page === undefined) {
      page = proxy.getPage(pageNumber);
      pages.set(pageNumber, page);
      page.catch(() => pages.delete(pageNumber));
    }
    return page;
  };
  return {
    pageCount: proxy.numPages,
    pageSize: async (pageNumber) => {
      const viewport = viewportOf(await pageOf(pageNumber), 1);
      return clampedPageSize(viewport.width, viewport.height);
    },
    draw: (pageNumber, canvas, scale, pixelRatio) => {
      let cancelled = false;
      let cancelRender: (() => void) | null = null;
      const done = (async () => {
        const page = await pageOf(pageNumber);
        if (cancelled) {
          return "cancelled" as const;
        }
        const shown = viewportOf(page, scale);
        const bitmap = canvasSizeOf(shown.width, shown.height, pixelRatio);
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const task = page.render({
          canvas,
          viewport: viewportOf(page, scale * bitmap.ratio),
          annotationMode: pdfJs.AnnotationMode.ENABLE,
        });
        cancelRender = () => task.cancel();
        try {
          await task.promise;
          return "drawn" as const;
        } catch (error) {
          if (cancelled || isCancelled(error)) {
            return "cancelled" as const;
          }
          throw error;
        }
      })();
      return {
        done,
        cancel: () => {
          cancelled = true;
          cancelRender?.();
        },
      };
    },
    drawText: (pageNumber, container, scale) => {
      let cancelled = false;
      let cancelLayer: (() => void) | null = null;
      const done = (async () => {
        const page = await pageOf(pageNumber);
        if (cancelled) {
          return "cancelled" as const;
        }
        const viewport = viewportOf(page, scale);
        container.replaceChildren();
        container.style.setProperty(
          "--total-scale-factor",
          String(viewport.scale * viewport.userUnit),
        );
        container.style.setProperty("--scale-round-x", "1px");
        container.style.setProperty("--scale-round-y", "1px");
        const layer = new pdfJs.TextLayer({
          textContentSource: page.streamTextContent(),
          container,
          viewport,
        });
        cancelLayer = () => layer.cancel();
        try {
          await layer.render();
          return cancelled ? ("cancelled" as const) : ("drawn" as const);
        } catch (error) {
          if (cancelled) {
            return "cancelled" as const;
          }
          throw error;
        }
      })();
      return {
        done,
        cancel: () => {
          cancelled = true;
          cancelLayer?.();
        },
      };
    },
    release: (pageNumber) => {
      const page = pages.get(pageNumber);
      page?.then((loaded) => loaded.cleanup()).catch(() => undefined);
    },
    close: async () => {
      pages.clear();
      await destroy();
    },
  };
}

/** The part of a worker {@link makePdfSession} uses. */
export interface PdfWorkerLike {
  addEventListener(type: "message" | "error", listener: (event: { data?: unknown }) => void): void;
  terminate(): void;
}

/** One open of pdf.js under way: its document, or `destroy` to stop it. */
export interface PdfLoading {
  readonly promise: Promise<PdfDocument>;
  destroy(): Promise<void>;
}

/** The part of pdf.js {@link makePdfSession} uses, over a worker of type `W`. */
export interface PdfLibrary<W> {
  /** Starts the worker pdf.js parses in. */
  makeWorker(): W;
  /** Hands pdf.js the worker every open goes to (`GlobalWorkerOptions.workerPort`). */
  setWorkerPort(worker: W | null): void;
  /** Starts opening `bytes` (taken over: they move to the worker). */
  startOpen(bytes: Uint8Array): PdfLoading;
}

/**
 * The window's pdf.js and its one worker, which it starts again whenever
 * it breaks: an open (with page 1's size) taking past `timeLimitMillis`,
 * the worker's `error`, or its message that its guard failed
 * ({@link pdfWorkerRefused}) terminates the worker and the next open
 * loads afresh. Everything on the broken worker fails with
 * {@link PdfNotOpened}: opens under way, and every later or pending
 * `pageSize`, `draw` and `drawText` of the documents opened on it, so the
 * reader shows Try again, never blank pages.
 *
 * Only an open (and page 1's size, read with it) is held to the time
 * limit: a page drawn or measured later can take long on a large page,
 * which says nothing of the worker. Cancelling an open settles it at once
 * and resets nothing: pdf.js's `destroy()` never settles an open already
 * under way, and its time limit must not then count as a hang.
 */
export function makePdfSession<W extends PdfWorkerLike>(parts: {
  readonly loadLibrary: () => Promise<PdfLibrary<W>>;
  readonly timeLimitMillis: number;
}): { open: (bytes: Uint8Array) => PdfOpening } {
  let loading: Promise<{ readonly library: PdfLibrary<W>; readonly worker: W }> | null = null;
  let current: { readonly library: PdfLibrary<W>; readonly worker: W } | null = null;
  const brokenWorkers = new WeakSet<W>();
  // What fails each piece of work waiting on a worker, should it break.
  const waiting = new Set<{ readonly worker: W; readonly fail: () => void }>();

  const reset = (worker: W) => {
    if (current?.worker === worker) {
      current.library.setWorkerPort(null);
      current = null;
      loading = null;
    }
    brokenWorkers.add(worker);
    worker.terminate();
    for (const entry of waiting) {
      if (entry.worker === worker) {
        entry.fail();
      }
    }
  };

  const load = () => {
    loading ??= parts
      .loadLibrary()
      .then((library) => ({ library, worker: library.makeWorker() }))
      .then(
        ({ library, worker }) => {
          worker.addEventListener("error", () => reset(worker));
          worker.addEventListener("message", (event) => {
            if (event.data === pdfWorkerRefused) {
              reset(worker);
            }
          });
          library.setWorkerPort(worker);
          current = { library, worker };
          return current;
        },
        () => {
          loading = null;
          throw new PdfNotOpened();
        },
      );
    return loading;
  };

  /**
   * `work` on `worker`, failed with {@link PdfNotOpened} if the worker
   * breaks (or broke already), or by `stop`. With `limitMillis`, taking
   * longer fails it too and breaks the worker: it hung.
   */
  const guarded = <T>(
    worker: W,
    work: Promise<T>,
    limitMillis?: number,
  ): { readonly promise: Promise<T>; readonly stop: () => void } => {
    if (brokenWorkers.has(worker)) {
      work.catch(() => undefined);
      return { promise: Promise.reject(new PdfNotOpened()), stop: () => undefined };
    }
    const stopped = Promise.withResolvers<never>();
    const fail = () => stopped.reject(new PdfNotOpened());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const entry = { worker, fail };
    waiting.add(entry);
    if (limitMillis !== undefined) {
      timer = setTimeout(() => {
        fail();
        reset(worker);
      }, limitMillis);
    }
    const settle = () => {
      clearTimeout(timer);
      waiting.delete(entry);
    };
    const promise = Promise.race([work, stopped.promise]).finally(settle);
    return {
      promise,
      stop: () => {
        settle();
        fail();
      },
    };
  };

  /** `opened`, every page's work failing once `worker` breaks; page 1's size is `first`, read already. */
  const documentOn = (worker: W, opened: PdfDocument, first: PdfPageSize): PdfDocument => {
    const onWorker = (task: PdfTask): PdfTask => {
      const done = guarded(worker, task.done);
      // A broken worker answers nothing: let the task go too.
      done.promise.catch(() => task.cancel());
      // A cancel is the task's own: it settles as `cancelled`, which a
      // broken worker never makes a failure.
      return { done: done.promise, cancel: () => task.cancel() };
    };
    return {
      pageCount: opened.pageCount,
      pageSize: (pageNumber) =>
        pageNumber === 1 && !brokenWorkers.has(worker)
          ? Promise.resolve(first)
          : guarded(worker, opened.pageSize(pageNumber)).promise,
      draw: (pageNumber, canvas, scale, pixelRatio) =>
        onWorker(opened.draw(pageNumber, canvas, scale, pixelRatio)),
      drawText: (pageNumber, container, scale) =>
        onWorker(opened.drawText(pageNumber, container, scale)),
      release: (pageNumber) => opened.release(pageNumber),
      close: () => opened.close(),
    };
  };

  return {
    open: (bytes) => {
      let cancelled = false;
      let started: PdfLoading | null = null;
      let stopOpen: (() => void) | null = null;
      const document = (async () => {
        const { library, worker } = await load();
        if (cancelled) {
          throw new PdfNotOpened();
        }
        const opening = library.startOpen(bytes);
        started = opening;
        const read = (async () => {
          const opened = await opening.promise.catch((error: unknown) => {
            const verdict = verdictOf(error);
            throw verdict === null ? new PdfNotOpened() : new PdfOpenFailed(verdict);
          });
          try {
            return { opened, first: await opened.pageSize(1) };
          } catch {
            void opened.close().catch(() => undefined);
            throw new PdfNotOpened();
          }
        })();
        const limited = guarded(worker, read, parts.timeLimitMillis);
        stopOpen = limited.stop;
        try {
          const { opened, first } = await limited.promise;
          return documentOn(worker, opened, first);
        } catch (error) {
          // An open that went on after this one gave up is let go once it ends.
          read
            .then(
              ({ opened }) => opened.close(),
              () => undefined,
            )
            .catch(() => undefined);
          void opening.destroy().catch(() => undefined);
          throw error;
        }
      })();
      return {
        document,
        cancel: () => {
          cancelled = true;
          stopOpen?.();
          void started?.destroy().catch(() => undefined);
        },
      };
    },
  };
}

/**
 * pdf.js in the browser, its document options as the header says, and
 * its worker. The worker is built inline (`?worker&inline`, its own
 * chunk, loaded with pdf.js) and started from a `blob:` address, which a
 * dedicated worker takes its creator's Content Security Policy from: the
 * window's `script-src 'self'` then holds inside it too, so not even a
 * dynamic `import()` reaches anything. A worker loaded from its own file
 * (`file:` in the packaged app) would take no policy at all. The policy
 * allows `worker-src blob:`, which this is the only code to use, and the
 * one place the window makes an object address for code. (The `blob:`
 * start is the built app's; the dev server may serve the worker from an
 * address, and the dev window has no policy to keep.)
 */
async function browserLibrary(): Promise<PdfLibrary<Worker>> {
  const [pdfJs, { default: PdfWorker }] = await Promise.all([
    import("pdfjs-dist"),
    import("./pdfWorker.ts?worker&inline"),
  ]);
  return {
    makeWorker: () => new PdfWorker({ name: "pdf" }),
    setWorkerPort: (worker) => {
      pdfJs.GlobalWorkerOptions.workerPort = worker;
    },
    startOpen: (bytes) => {
      // A variable, so an option this version no longer reads
      // (`isEvalSupported`) stays set for a version that does.
      const options = {
        data: bytes,
        isEvalSupported: false,
        enableScripting: false,
        enableXfa: false,
        disableAutoFetch: true,
        disableStream: true,
        disableRange: true,
        disableWorkerRendering: true,
        stopAtErrors: false,
        useWasm: false,
        useWorkerFetch: false,
        maxImageSize: maxImagePixels,
        canvasMaxAreaInBytes: maxCanvasPixels * 4,
        verbosity: pdfJs.VerbosityLevel.ERRORS,
      };
      const task = pdfJs.getDocument(options);
      return {
        promise: task.promise.then((proxy) => documentOf(pdfJs, proxy, () => task.destroy())),
        destroy: () => task.destroy(),
      };
    },
  };
}

const browserSession = makePdfSession({
  loadLibrary: browserLibrary,
  timeLimitMillis: pdfOpenTimeLimitMillis,
});

/**
 * The browser's PDF work; tests replace `open`. `open` takes the bytes
 * over (they move to the worker): pass a copy when the caller still needs
 * them. Its document fails with {@link PdfOpenFailed} or {@link PdfNotOpened}.
 */
export const pdfWork: { open: (bytes: Uint8Array) => PdfOpening } = {
  open: (bytes) => browserSession.open(bytes),
};
