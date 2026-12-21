import {
  AlertTriangleIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  LoaderCircleIcon,
  Maximize2Icon,
  Minimize2Icon,
  StickyNoteIcon,
} from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useState } from "react";
import { OfficeParseError } from "../../../office/ooxmlZip.ts";
import type {
  ParsedPptxDeck,
  ParsedPptxSlide,
  ParsedSlideElement,
  PptxFidelityWarning,
  PptxUnsupportedElementKind,
} from "../../../office/parsePptx.ts";
import { officeWork } from "../../lib/office/officeClient.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogContent } from "../ui/dialog.tsx";
import { PdfPreview } from "./pdf-preview.tsx";

const warningKindLabels: Readonly<Record<PptxUnsupportedElementKind, readonly [string, string]>> = {
  chart: ["chart", "charts"],
  smartart: ["SmartArt diagram", "SmartArt diagrams"],
  ole: ["embedded object", "embedded objects"],
  media: ["media clip", "media clips"],
  unsupported_image: ["non-raster image", "non-raster images"],
  unsupported_graphic: ["complex graphic", "complex graphics"],
  group_depth_exceeded: ["nested group", "nested groups"],
};

const summarizeFidelityWarnings = (warnings: ReadonlyArray<PptxFidelityWarning>): string => {
  const counts = new Map<PptxUnsupportedElementKind, number>();
  for (const w of warnings) {
    counts.set(w.kind, (counts.get(w.kind) ?? 0) + 1);
  }
  const parts: Array<string> = [];
  for (const [kind, count] of counts) {
    const [singular, plural] = warningKindLabels[kind];
    parts.push(`${count} ${count === 1 ? singular : plural}`);
  }
  return parts.join(", ");
};

function SlideElementView({
  element,
  imageUrl,
  compact,
}: {
  readonly element: ParsedSlideElement;
  readonly imageUrl: string | undefined;
  readonly compact: boolean;
}) {
  const positionedStyle =
    element.box !== null
      ? {
          position: "absolute" as const,
          left: `${element.box.xPct}%`,
          top: `${element.box.yPct}%`,
          width: `${Math.max(element.box.wPct, 6)}%`,
          height: `${Math.max(element.box.hPct, 6)}%`,
          overflow: "hidden" as const,
        }
      : undefined;

  if (element.kind === "image") {
    if (imageUrl === undefined) {
      return null;
    }
    return (
      <div style={positionedStyle} className={positionedStyle === undefined ? "my-1" : undefined}>
        <img
          src={imageUrl}
          alt={compact ? "" : element.alt}
          className="size-full object-contain"
          draggable={false}
        />
      </div>
    );
  }

  if (element.kind === "table") {
    return (
      <div
        style={positionedStyle}
        className={cn(
          "overflow-auto rounded border border-neutral-200 bg-white/95",
          positionedStyle === undefined ? "my-2" : "",
        )}
      >
        <table className="w-full border-collapse text-left text-neutral-900">
          <tbody>
            {element.rows.map((row, rIdx) => (
              <tr
                key={rIdx}
                className={
                  rIdx === 0 ? "bg-neutral-100 font-semibold" : "border-t border-neutral-200"
                }
              >
                {row.map((cell, cIdx) => (
                  <td
                    key={cIdx}
                    className={cn(
                      "border-r border-neutral-200 last:border-r-0",
                      compact ? "px-1 py-0.5 text-[7px]/2.5" : "px-2 py-1 text-[11px]/4",
                    )}
                  >
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  const roleClass =
    element.role === "title"
      ? compact
        ? "text-[9px]/3 font-semibold text-neutral-950"
        : "text-[20px]/6 font-semibold tracking-tight text-neutral-950"
      : element.role === "subtitle"
        ? compact
          ? "text-[7px]/2.5 text-neutral-600"
          : "text-[14px]/5 text-neutral-600"
        : compact
          ? "text-[7px]/2.5 text-neutral-800"
          : "text-[13px]/5 text-neutral-800";

  return (
    <div style={positionedStyle} className={cn("flex flex-col gap-1", roleClass)}>
      {element.paragraphs.map((para, pIdx) => (
        <p
          key={pIdx}
          style={{
            paddingLeft: para.level > 0 ? `${para.level * (compact ? 6 : 16)}px` : undefined,
          }}
          className={cn(
            para.align === "center"
              ? "text-center"
              : para.align === "right"
                ? "text-right"
                : "text-left",
          )}
        >
          {para.bullet ? <span className="mr-1.5 text-neutral-400">•</span> : null}
          {para.runs.map((run, rIdx) => (
            <span
              key={rIdx}
              className={cn(run.bold ? "font-semibold" : "", run.italic ? "italic" : "")}
            >
              {run.text}
            </span>
          ))}
        </p>
      ))}
    </div>
  );
}

function SlideCanvas({
  slide,
  aspectRatio,
  imageUrls,
  compact,
  className,
}: {
  readonly slide: ParsedPptxSlide;
  readonly aspectRatio: number;
  readonly imageUrls: ReadonlyMap<Uint8Array, string>;
  readonly compact: boolean;
  readonly className?: string;
}) {
  const hasPositionedElements = slide.elements.some((el) => el.box !== null);
  return (
    <div
      style={{ aspectRatio: String(aspectRatio) }}
      className={cn(
        "relative w-full overflow-hidden rounded-md border border-border bg-white shadow-sm",
        hasPositionedElements
          ? ""
          : compact
            ? "flex flex-col gap-1 p-2"
            : "flex flex-col gap-3 p-6",
        className,
      )}
    >
      {slide.elements.map((el, idx) => (
        <SlideElementView
          key={idx}
          element={el}
          imageUrl={el.kind === "image" ? imageUrls.get(el.bytes) : undefined}
          compact={compact}
        />
      ))}
      {slide.elements.length === 0 ? (
        <div className="flex size-full items-center justify-center px-4 text-center text-[12px] text-neutral-400">
          {slide.warnings.length > 0 && !compact
            ? `Slide ${slide.index} contains elements not rendered in preview (${summarizeFidelityWarnings(slide.warnings)}).`
            : `Slide ${slide.index}`}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Sandboxed read-only imported `.pptx` viewer:
 * - Parses `.pptx` archives inside a network-blocked `blob:` Web Worker.
 * - Preserves the imported original file untouched on disk and surfaces calm,
 *   clear fidelity warnings whenever unsupported elements (charts, SmartArt,
 *   OLE objects, audio/video media, or non-raster images) are present.
 * - Supports optional verified companion PDF tier when provided.
 */
export function PptxViewer({
  bytes,
  companionPdfBytes,
  zoom,
  onOpenExternal,
}: {
  readonly bytes: Uint8Array;
  readonly companionPdfBytes?: Uint8Array | undefined;
  readonly zoom: number;
  readonly onOpenExternal?: (() => Promise<void>) | undefined;
}) {
  const [state, setState] = useState<
    | { readonly status: "loading" }
    | { readonly status: "ready"; readonly deck: ParsedPptxDeck }
    | { readonly status: "error"; readonly message: string }
  >({ status: "loading" });
  const [slideIdx, setSlideIdx] = useState(0);
  const [showNotes, setShowNotes] = useState(true);
  const [tierMode, setTierMode] = useState<"slides" | "pdf">("slides");
  const [presenting, setPresenting] = useState(false);
  const [imageUrls, setImageUrls] = useState<ReadonlyMap<Uint8Array, string>>(() => new Map());

  useEffect(() => {
    let cancelled = false;

    officeWork
      .parsePptx(bytes)
      .then((deck) => {
        if (!cancelled) {
          setState({ status: "ready", deck });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          const message =
            error instanceof OfficeParseError
              ? error.message
              : "This presentation could not be previewed.";
          setState({ status: "error", message });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [bytes]);

  const loadedDeck = state.status === "ready" ? state.deck : null;

  // Allocate and revoke raster `blob:` URLs strictly inside `useEffect` so
  // React 19 `<StrictMode>` remounts never leave slide images pointing to revoked URLs.
  useEffect(() => {
    if (loadedDeck === null || typeof URL.createObjectURL !== "function") {
      return undefined;
    }
    let cancelled = false;
    const created = new Map<Uint8Array, string>();
    void Promise.resolve().then(() => {
      if (cancelled) {
        return;
      }
      for (const slide of loadedDeck.slides) {
        for (const el of slide.elements) {
          if (el.kind === "image" && !created.has(el.bytes)) {
            const copy = new Uint8Array(el.bytes.byteLength);
            copy.set(el.bytes);
            created.set(el.bytes, URL.createObjectURL(new Blob([copy], { type: el.mimeType })));
          }
        }
      }
      setImageUrls(created);
    });

    return () => {
      cancelled = true;
      if (typeof URL.revokeObjectURL === "function") {
        for (const url of created.values()) {
          URL.revokeObjectURL(url);
        }
      }
    };
  }, [loadedDeck]);

  const slideCount = loadedDeck?.slides.length ?? 0;

  const stepSlide = useCallback(
    (delta: number) => {
      setSlideIdx((prev) => {
        if (slideCount <= 0) return 0;
        const base = Math.max(0, Math.min(slideCount - 1, prev));
        return Math.max(0, Math.min(slideCount - 1, base + delta));
      });
    },
    [slideCount],
  );

  const deckWarningSummary = useMemo(
    () =>
      loadedDeck !== null && loadedDeck.warnings.length > 0
        ? summarizeFidelityWarnings(loadedDeck.warnings)
        : null,
    [loadedDeck],
  );

  const handleStageKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (presenting || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }
    if (event.key === "ArrowRight" || event.key === "ArrowDown" || event.key === "PageDown") {
      event.preventDefault();
      stepSlide(1);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp" || event.key === "PageUp") {
      event.preventDefault();
      stepSlide(-1);
    }
  };

  const handlePresentKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }
    if (event.key === " ") {
      if (
        event.target instanceof Element &&
        event.target.closest("button, a, input, textarea, select") !== null
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      stepSlide(1);
    } else if (
      event.key === "ArrowRight" ||
      event.key === "ArrowDown" ||
      event.key === "PageDown"
    ) {
      event.preventDefault();
      event.stopPropagation();
      stepSlide(1);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp" || event.key === "PageUp") {
      event.preventDefault();
      event.stopPropagation();
      stepSlide(-1);
    }
  };

  if (tierMode === "pdf" && companionPdfBytes !== undefined) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex items-center justify-between border-b border-border bg-card px-3 py-1.5 text-[12px]/4">
          <span className="text-muted-foreground">Companion PDF</span>
          <div
            role="group"
            aria-label="Preview mode"
            className="inline-flex rounded-md border border-border p-0.5"
          >
            <button
              type="button"
              aria-pressed={false}
              onClick={() => setTierMode("slides")}
              className="rounded px-2 py-0.5 text-[11px] font-medium text-muted-foreground hover:text-foreground"
            >
              Slides
            </button>
            <button
              type="button"
              aria-pressed={true}
              onClick={() => setTierMode("pdf")}
              className="rounded bg-muted px-2 py-0.5 text-[11px] font-medium text-foreground"
            >
              PDF
            </button>
          </div>
        </div>
        <PdfPreview
          key="companion-pdf"
          bytes={companionPdfBytes}
          zoom={zoom}
          onOpenExternal={onOpenExternal}
        />
      </div>
    );
  }

  if (state.status === "loading") {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-[13px]/5 text-muted-foreground">
        <LoaderCircleIcon aria-hidden="true" className="mr-2 size-4 animate-spin" />
        Loading presentation…
      </div>
    );
  }

  if (state.status === "error") {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <p className="max-w-sm text-[13px]/5 text-muted-foreground">{state.message}</p>
        {companionPdfBytes !== undefined ? (
          <Button type="button" variant="secondary" size="md" onClick={() => setTierMode("pdf")}>
            View companion PDF
          </Button>
        ) : null}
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

  const safeSlideIdx = slideCount > 0 ? Math.max(0, Math.min(slideCount - 1, slideIdx)) : 0;
  const currentSlide = state.deck.slides[safeSlideIdx] ?? state.deck.slides[0];
  if (currentSlide === undefined) {
    return null;
  }

  return (
    <div
      tabIndex={0}
      aria-label="Presentation viewer"
      onKeyDown={handleStageKeyDown}
      className="flex min-h-0 flex-1 flex-col outline-none"
    >
      {/* Slide navigation, Present, Notes & optional companion PDF switcher bar */}
      <div className="flex items-center justify-between gap-2 border-b border-border bg-card px-3 py-1.5 text-[12px]/4">
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="md"
            aria-label="Previous slide"
            disabled={safeSlideIdx <= 0}
            onClick={() => stepSlide(-1)}
            className="h-6 px-1.5 [&_svg]:size-3.5"
          >
            <ChevronLeftIcon aria-hidden="true" />
          </Button>
          <span className="tabular-nums text-muted-foreground">
            Slide {safeSlideIdx + 1} of {slideCount}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="md"
            aria-label="Next slide"
            disabled={safeSlideIdx >= slideCount - 1}
            onClick={() => stepSlide(1)}
            className="h-6 px-1.5 [&_svg]:size-3.5"
          >
            <ChevronRightIcon aria-hidden="true" />
          </Button>
        </div>

        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="md"
            onClick={() => setPresenting(true)}
            className="h-6 gap-1 px-2 text-[11px] [&_svg]:size-3"
          >
            <Maximize2Icon aria-hidden="true" />
            Present
          </Button>
          <Button
            type="button"
            variant={showNotes ? "secondary" : "ghost"}
            size="md"
            onClick={() => setShowNotes((v) => !v)}
            className="h-6 gap-1 px-2 text-[11px] [&_svg]:size-3"
          >
            <StickyNoteIcon aria-hidden="true" />
            Notes
          </Button>
          {companionPdfBytes !== undefined ? (
            <div
              role="group"
              aria-label="Preview mode"
              className="inline-flex rounded-md border border-border p-0.5"
            >
              <button
                type="button"
                aria-pressed={true}
                onClick={() => setTierMode("slides")}
                className="rounded bg-muted px-2 py-0.5 text-[11px] font-medium text-foreground"
              >
                Slides
              </button>
              <button
                type="button"
                aria-pressed={false}
                onClick={() => {
                  setPresenting(false);
                  setTierMode("pdf");
                }}
                className="rounded px-2 py-0.5 text-[11px] font-medium text-muted-foreground hover:text-foreground"
              >
                PDF
              </button>
            </div>
          ) : null}
        </div>
      </div>

      {deckWarningSummary !== null ? (
        <div
          role="status"
          data-testid="pptx-fidelity-warning"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-[11.5px]/4 text-amber-900 dark:text-amber-200"
        >
          <span className="flex items-center gap-1.5">
            <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span>
              Some elements aren&apos;t shown in preview ({deckWarningSummary}). Original .pptx is
              preserved unchanged.
            </span>
          </span>
          {onOpenExternal !== undefined ? (
            <button
              type="button"
              onClick={() => {
                void onOpenExternal();
              }}
              className="inline-flex items-center gap-1 font-medium underline underline-offset-2"
            >
              <ExternalLinkIcon aria-hidden="true" className="size-3" />
              Open in app
            </button>
          ) : null}
        </div>
      ) : null}

      {state.deck.truncated ? (
        <div
          role="status"
          className="flex items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-1.5 text-[11px]/4 text-muted-foreground"
        >
          <span>Preview truncated for large presentation.</span>
          {onOpenExternal !== undefined ? (
            <button
              type="button"
              onClick={() => {
                void onOpenExternal();
              }}
              className="font-medium text-foreground underline underline-offset-2"
            >
              Open in app
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Main thumbnail rail + slide stage */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <aside
          aria-label="Slide thumbnails"
          className="w-36 shrink-0 overflow-y-auto border-r border-border bg-muted/20 p-2"
        >
          <div className="flex flex-col gap-2">
            {state.deck.slides.map((slide, idx) => {
              const active = idx === safeSlideIdx;
              return (
                <button
                  key={slide.index}
                  type="button"
                  aria-current={active ? "true" : undefined}
                  aria-label={`Slide ${slide.index}: ${slide.title}`}
                  onClick={() => setSlideIdx(idx)}
                  className={cn(
                    "flex flex-col gap-1 rounded-lg border p-1.5 text-left transition-colors",
                    active
                      ? "border-ring bg-card ring-1 ring-ring"
                      : "border-border bg-card/60 hover:bg-card",
                  )}
                >
                  <SlideCanvas
                    slide={slide}
                    aspectRatio={state.deck.aspectRatio}
                    imageUrls={imageUrls}
                    compact
                  />
                  <span className="flex items-center justify-between gap-1 text-[10px]/3 text-muted-foreground">
                    <span className="truncate">
                      {slide.index}. {slide.title}
                    </span>
                    {slide.warnings.length > 0 ? (
                      <AlertTriangleIcon
                        aria-hidden="true"
                        className="size-2.5 shrink-0 text-amber-600 dark:text-amber-400"
                      />
                    ) : null}
                  </span>
                </button>
              );
            })}
          </div>
        </aside>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-muted/25">
          <div className="min-h-0 flex-1 overflow-auto p-5">
            <div
              data-testid="pptx-slide-zoom-frame"
              className="mx-auto shrink-0"
              style={{
                width: `${Math.round(zoom * 100)}%`,
                maxWidth: `${Math.round(680 * zoom)}px`,
              }}
            >
              <SlideCanvas
                slide={currentSlide}
                aspectRatio={state.deck.aspectRatio}
                imageUrls={imageUrls}
                compact={false}
              />
            </div>
          </div>

          {showNotes ? (
            <section
              aria-label="Speaker notes"
              className="max-h-32 shrink-0 overflow-y-auto border-t border-border bg-card px-4 py-2.5 text-[12px]/5"
            >
              <p className="mb-1 text-[11px]/4 font-medium text-muted-foreground">Speaker notes</p>
              <p className="whitespace-pre-wrap text-foreground">
                {currentSlide.notes.length > 0
                  ? currentSlide.notes
                  : "No speaker notes for this slide."}
              </p>
            </section>
          ) : null}
        </div>
      </div>

      {/* Full-screen presentation mode dialog with focus trap & macOS traffic-light clearance */}
      <Dialog open={presenting} onOpenChange={setPresenting}>
        <DialogContent
          layout="window"
          initialFocus="content"
          aria-label="Presentation mode"
          onKeyDown={handlePresentKeyDown}
          // `ph-no-capture`: never in session replay (`lib/analytics.ts`).
          className="ph-no-capture dark inset-title-bar:pt-(--title-bar-height) flex flex-col bg-reader-stage text-foreground outline-none"
        >
          <div className="window-no-drag flex items-center justify-between px-5 py-3 text-[12px]/4 text-muted-foreground">
            <span>
              Slide {safeSlideIdx + 1} of {slideCount} · {currentSlide.title}
            </span>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                size="md"
                disabled={safeSlideIdx <= 0}
                onClick={() => stepSlide(-1)}
                className="h-7 px-2"
              >
                <ChevronLeftIcon aria-hidden="true" className="size-4" />
                Prev
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="md"
                disabled={safeSlideIdx >= slideCount - 1}
                onClick={() => stepSlide(1)}
                className="h-7 px-2"
              >
                Next
                <ChevronRightIcon aria-hidden="true" className="size-4" />
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="md"
                onClick={() => setPresenting(false)}
                className="h-7 gap-1.5 px-2.5 text-[12px]"
              >
                <Minimize2Icon aria-hidden="true" className="size-3.5" />
                Exit
              </Button>
            </div>
          </div>
          <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4 sm:p-6 [container-type:size]">
            <div
              data-testid="pptx-present-stage"
              className="max-h-full max-w-full"
              style={{
                aspectRatio: String(state.deck.aspectRatio),
                width: `min(100cqw, calc(100cqh * ${state.deck.aspectRatio}))`,
              }}
            >
              <SlideCanvas
                slide={currentSlide}
                aspectRatio={state.deck.aspectRatio}
                imageUrls={imageUrls}
                compact={false}
              />
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
