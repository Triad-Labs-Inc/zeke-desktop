import { ChevronLeftIcon, ChevronRightIcon, LoaderCircleIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  clampedPageSize,
  type PdfDocument,
  PdfNotOpened,
  PdfOpenFailed,
  type PdfPageSize,
  pdfWork,
} from "../../lib/pdf.ts";
import { Button } from "../ui/button.tsx";

const clearCanvasBitmap = (canvas: HTMLCanvasElement) => {
  canvas.width = 0;
  canvas.height = 0;
};

/**
 * Embedded read-only PDF viewer for the shared File Preview Shell.
 * Reuses `lib/pdf.ts` (`pdfWork`, network-blocked `blob:` pdf.js worker) and
 * never imports `pdfjs-dist` directly. Draws onto a fresh `<canvas>` per render
 * to avoid pdf.js concurrent-canvas collisions, zeroes GPU bitmaps on cleanup,
 * and applies `.pdf-text-layer` for native text selection.
 */
export function PdfPreview({
  bytes,
  zoom,
  onOpenExternal,
}: {
  readonly bytes: Uint8Array;
  readonly zoom: number;
  readonly onOpenExternal?: (() => Promise<void>) | undefined;
}) {
  const [prevBytes, setPrevBytes] = useState(bytes);
  const [state, setState] = useState<
    | { readonly status: "loading" }
    | { readonly status: "ready"; readonly doc: PdfDocument; readonly pageCount: number }
    | { readonly status: "error"; readonly message: string }
  >({ status: "loading" });
  const [pageNumber, setPageNumber] = useState(1);
  const [pageSize, setPageSize] = useState<PdfPageSize | null>(null);
  const canvasHostRef = useRef<HTMLDivElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);

  if (prevBytes !== bytes) {
    setPrevBytes(bytes);
    setState({ status: "loading" });
    setPageNumber(1);
    setPageSize(null);
  }

  useEffect(() => {
    let cancelled = false;

    // Pass a copy because pdf.js transfers the buffer to its worker.
    const opening = pdfWork.open(bytes.slice());
    let openedDoc: PdfDocument | null = null;

    opening.document
      .then((doc) => {
        if (cancelled) {
          void doc.close().catch(() => undefined);
          return;
        }
        openedDoc = doc;
        setState({ status: "ready", doc, pageCount: doc.pageCount });
      })
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }
        const message =
          error instanceof PdfOpenFailed
            ? error.message
            : "This PDF could not be previewed right now.";
        setState({ status: "error", message });
      });

    return () => {
      cancelled = true;
      opening.cancel();
      if (openedDoc !== null) {
        const toClose = openedDoc;
        openedDoc = null;
        void toClose.close().catch(() => undefined);
      }
    };
  }, [bytes]);

  const activeDoc = state.status === "ready" ? state.doc : null;

  // Release a page's pdf.js resources ONLY when turning pages or closing, not on zoom steps.
  useEffect(() => {
    if (activeDoc === null) {
      return undefined;
    }
    return () => {
      activeDoc.release(pageNumber);
    };
  }, [activeDoc, pageNumber]);

  useEffect(() => {
    if (activeDoc === null) {
      return undefined;
    }
    let cancelled = false;
    let drawTask: ReturnType<PdfDocument["draw"]> | null = null;
    let textTask: ReturnType<PdfDocument["drawText"]> | null = null;
    let scratchCanvas: HTMLCanvasElement | null = null;

    const renderPage = async () => {
      try {
        const rawSize = await activeDoc.pageSize(pageNumber);
        if (cancelled) {
          return;
        }
        const sized = clampedPageSize(rawSize.width, rawSize.height);
        setPageSize(sized);

        const host = canvasHostRef.current;
        if (host !== null) {
          const nextCanvas = document.createElement("canvas");
          nextCanvas.setAttribute("aria-label", `PDF page ${pageNumber}`);
          nextCanvas.className = "block size-full";
          scratchCanvas = nextCanvas;

          const dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 2) : 1;
          drawTask = activeDoc.draw(pageNumber, nextCanvas, zoom, dpr);
          const outcome = await drawTask.done;
          if (cancelled || outcome !== "drawn") {
            clearCanvasBitmap(nextCanvas);
            return;
          }
          for (const existing of Array.from(host.querySelectorAll("canvas"))) {
            clearCanvasBitmap(existing);
          }
          host.replaceChildren(nextCanvas);
          scratchCanvas = null;
        }

        if (cancelled) {
          return;
        }
        const textEl = textLayerRef.current;
        if (textEl !== null) {
          textEl.replaceChildren();
          textTask = activeDoc.drawText(pageNumber, textEl, zoom);
          await textTask.done;
        }
      } catch (error) {
        if (scratchCanvas !== null) {
          clearCanvasBitmap(scratchCanvas);
          scratchCanvas = null;
        }
        if (!cancelled && error instanceof PdfNotOpened) {
          setState({
            status: "error",
            message: "The PDF viewer stopped unexpectedly. Reopen the file or open externally.",
          });
        }
      }
    };

    void renderPage();

    return () => {
      cancelled = true;
      drawTask?.cancel();
      textTask?.cancel();
      if (scratchCanvas !== null) {
        clearCanvasBitmap(scratchCanvas);
        scratchCanvas = null;
      }
    };
  }, [activeDoc, pageNumber, zoom]);

  // Zero GPU canvas bitmaps and clear text layer on doc swap, error transition, or unmount.
  // Scoped to `activeDoc` because `canvasHostRef` / `textLayerRef` only mount once ready.
  useEffect(() => {
    if (activeDoc === null) {
      return undefined;
    }
    const host = canvasHostRef.current;
    const text = textLayerRef.current;
    return () => {
      if (host !== null) {
        for (const existing of Array.from(host.querySelectorAll("canvas"))) {
          clearCanvasBitmap(existing);
        }
        host.replaceChildren();
      }
      text?.replaceChildren();
    };
  }, [activeDoc]);

  if (state.status === "loading") {
    return (
      <div className="flex flex-1 items-center justify-center bg-pdf-stage p-8 text-[13px]/5 text-muted-foreground">
        <LoaderCircleIcon aria-hidden="true" className="mr-2 size-4 animate-spin" />
        Rendering PDF…
      </div>
    );
  }

  if (state.status === "error") {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 bg-pdf-stage p-8 text-center">
        <p className="max-w-sm text-[13px]/5 text-muted-foreground">{state.message}</p>
        {onOpenExternal !== undefined ? (
          <Button
            type="button"
            variant="outline"
            size="md"
            onClick={() => {
              void onOpenExternal();
            }}
          >
            Open in app
          </Button>
        ) : null}
      </div>
    );
  }

  const displayWidth = pageSize !== null ? Math.round(pageSize.width * zoom) : undefined;
  const displayHeight = pageSize !== null ? Math.round(pageSize.height * zoom) : undefined;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-pdf-stage">
      {state.pageCount > 1 ? (
        <div className="flex items-center justify-center gap-2 border-b border-border bg-card px-3 py-1.5 text-[12px]/4">
          <Button
            type="button"
            variant="ghost"
            size="md"
            aria-label="Previous PDF page"
            disabled={pageNumber <= 1}
            onClick={() => setPageNumber((p) => Math.max(1, p - 1))}
            className="h-6 px-1.5 [&_svg]:size-3.5"
          >
            <ChevronLeftIcon aria-hidden="true" />
          </Button>
          <span className="tabular-nums text-muted-foreground">
            Page {pageNumber} of {state.pageCount}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="md"
            aria-label="Next PDF page"
            disabled={pageNumber >= state.pageCount}
            onClick={() => setPageNumber((p) => Math.min(state.pageCount, p + 1))}
            className="h-6 px-1.5 [&_svg]:size-3.5"
          >
            <ChevronRightIcon aria-hidden="true" />
          </Button>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-auto p-6">
        <div
          className="relative mx-auto overflow-hidden rounded-md border border-border bg-white shadow-sm"
          style={
            displayWidth !== undefined && displayHeight !== undefined
              ? { width: `${displayWidth}px`, height: `${displayHeight}px` }
              : { minHeight: "480px", maxWidth: "100%" }
          }
        >
          <div ref={canvasHostRef} className="size-full" />
          <div ref={textLayerRef} className="pdf-text-layer" />
        </div>
      </div>
    </div>
  );
}
