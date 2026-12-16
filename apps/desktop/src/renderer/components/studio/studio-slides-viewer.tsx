import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import type { StudioSlideOverflowIssue, StudioSlidesDeck } from "@zeke/shared/studioSlides";
import {
  AlertTriangleIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  Maximize2Icon,
  Minimize2Icon,
  StickyNoteIcon,
} from "lucide-react";
import { type KeyboardEvent, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { StudioResolvedPreviewAsset } from "../../../studioIpc.ts";
import { cn } from "../../lib/utils.ts";
import { PdfPreview } from "../file-preview/pdf-preview.tsx";
import { Button } from "../ui/button.tsx";
import { StudioSlideCanvas } from "./studio-slide-canvas.tsx";

export interface StudioSlidesViewerProps {
  readonly deck: StudioSlidesDeck;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly overflowIssues: ReadonlyArray<StudioSlideOverflowIssue>;
  readonly resolvedAssets: Readonly<Record<string, StudioResolvedPreviewAsset>>;
  readonly title?: string;
  readonly companionPdfBytes?: Uint8Array | undefined;
  readonly onOpenExternal?: (() => Promise<void>) | undefined;
  readonly exporting?: boolean;
  readonly onExportPdf?: (() => Promise<void>) | undefined;
  readonly onExportPptx?: (() => Promise<void>) | undefined;
}

const isEditableTarget = (target: EventTarget | null): boolean =>
  (target instanceof HTMLElement && target.isContentEditable) ||
  (target instanceof Element &&
    target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]') !==
      null);

const isButtonOrLinkTarget = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest("button, a") !== null;

const focusableSelector =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const getFocusableElements = (container: HTMLElement): ReadonlyArray<HTMLElement> =>
  Array.from(container.querySelectorAll<HTMLElement>(focusableSelector)).filter(
    (el) => !el.hasAttribute("disabled") && el.getAttribute("aria-hidden") !== "true",
  );

/**
 * Read-only Native Slides viewer:
 * - 16:9 vector SVG stage (`1280×720`) with Prev/Next navigation and slide counter
 * - Clickable thumbnail rail
 * - Collapsible speaker notes panel
 * - Calm layout-overflow indicator popover (hidden in Present Mode)
 * - Full-screen Present Mode (`requestFullscreen` with clean overlay fallback)
 *   and full keyboard navigation (`ArrowRight`, `ArrowLeft`, `PageDown`,
 *   `PageUp`, `Space`, `Home`, `End`, `Escape`).
 */
export const StudioSlidesViewer = memo(function StudioSlidesViewer({
  deck,
  charts,
  overflowIssues,
  resolvedAssets,
  title,
  companionPdfBytes,
  onOpenExternal,
  exporting = false,
  onExportPdf,
  onExportPptx,
}: StudioSlidesViewerProps) {
  const [slideIdx, setSlideIdx] = useState(0);
  const [viewMode, setViewMode] = useState<"slides" | "pdf">("slides");
  const [showNotes, setShowNotes] = useState(true);
  const [showOverflowPopover, setShowOverflowPopover] = useState(false);
  const [presenting, setPresenting] = useState(false);
  const presentOverlayRef = useRef<HTMLDivElement | null>(null);
  const presentButtonRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasPresentingRef = useRef(false);

  const slideCount = deck.slides.length;
  const safeSlideIdx = slideCount > 0 ? Math.max(0, Math.min(slideCount - 1, slideIdx)) : 0;
  const currentSlide = deck.slides[safeSlideIdx];
  const isPresenting = presenting && currentSlide !== undefined;

  useEffect(() => {
    setSlideIdx((prev) => {
      if (slideCount <= 0) return 0;
      return prev >= slideCount ? slideCount - 1 : prev < 0 ? 0 : prev;
    });
    if (slideCount <= 0) {
      setPresenting(false);
    }
  }, [slideCount]);

  const selectSlide = useCallback(
    (nextIndex: number) => {
      if (slideCount <= 0) return;
      setSlideIdx(Math.max(0, Math.min(slideCount - 1, nextIndex)));
      setShowOverflowPopover(false);
    },
    [slideCount],
  );

  const stepSlide = useCallback(
    (delta: number) => {
      setSlideIdx((prev) => {
        if (slideCount <= 0) return 0;
        const base = Math.max(0, Math.min(slideCount - 1, prev));
        return Math.max(0, Math.min(slideCount - 1, base + delta));
      });
      setShowOverflowPopover(false);
    },
    [slideCount],
  );

  const exitPresent = useCallback(() => {
    setPresenting(false);
    if (
      typeof document !== "undefined" &&
      document.fullscreenElement !== null &&
      typeof document.exitFullscreen === "function"
    ) {
      void Promise.resolve(document.exitFullscreen()).catch(() => undefined);
    }
  }, []);

  const enterPresent = useCallback(() => {
    setShowOverflowPopover(false);
    const active = typeof document !== "undefined" ? document.activeElement : null;
    if (
      active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement
    ) {
      previousFocusRef.current = active;
    } else {
      previousFocusRef.current = presentButtonRef.current;
    }
    setPresenting(true);
  }, []);

  // Restore focus to the Present trigger (or prior active control) whenever Present Mode closes.
  useEffect(() => {
    if (wasPresentingRef.current && !isPresenting) {
      const target =
        previousFocusRef.current?.isConnected === true
          ? previousFocusRef.current
          : presentButtonRef.current;
      previousFocusRef.current = null;
      target?.focus();
    }
    wasPresentingRef.current = isPresenting;
  }, [isPresenting]);

  // Attempt native fullscreen on Present Mode entry; make background siblings
  // inert while presenting so keyboard/assistive focus stays inside the modal.
  useEffect(() => {
    if (!isPresenting) {
      return undefined;
    }
    let cancelled = false;
    const overlayEl = presentOverlayRef.current;
    const inertRestorers: Array<() => void> = [];
    if (typeof document !== "undefined" && overlayEl !== null) {
      for (const child of Array.from(document.body.children)) {
        if (child === overlayEl || !(child instanceof HTMLElement)) {
          continue;
        }
        const hadInertAttr = child.hasAttribute("inert");
        const prevInert = child.inert || hadInertAttr;
        const prevAriaHidden = child.getAttribute("aria-hidden");
        child.inert = true;
        child.setAttribute("inert", "");
        child.setAttribute("aria-hidden", "true");
        inertRestorers.push(() => {
          child.inert = prevInert;
          if (!hadInertAttr) {
            child.removeAttribute("inert");
          }
          if (prevAriaHidden === null) {
            child.removeAttribute("aria-hidden");
          } else {
            child.setAttribute("aria-hidden", prevAriaHidden);
          }
        });
      }
    }

    overlayEl?.focus();
    if (overlayEl !== null && typeof overlayEl.requestFullscreen === "function") {
      try {
        void Promise.resolve(overlayEl.requestFullscreen())
          .then(() => {
            if (
              cancelled &&
              typeof document !== "undefined" &&
              document.fullscreenElement === overlayEl &&
              typeof document.exitFullscreen === "function"
            ) {
              void Promise.resolve(document.exitFullscreen()).catch(() => undefined);
            }
          })
          .catch(() => undefined);
      } catch {
        // Fallback overlay remains active.
      }
    }

    const onFullscreenChange = () => {
      if (
        typeof document !== "undefined" &&
        overlayEl !== null &&
        document.fullscreenElement === null
      ) {
        // Only exit if we had entered native fullscreen on this element.
        if (overlayEl.dataset.wasNativeFullscreen === "true") {
          overlayEl.dataset.wasNativeFullscreen = "false";
          setPresenting(false);
        }
      } else if (
        typeof document !== "undefined" &&
        overlayEl !== null &&
        document.fullscreenElement === overlayEl
      ) {
        overlayEl.dataset.wasNativeFullscreen = "true";
      }
    };

    const onFocusIn = (event: FocusEvent) => {
      if (overlayEl !== null && event.target instanceof Node && !overlayEl.contains(event.target)) {
        const focusables = getFocusableElements(overlayEl);
        (focusables[0] ?? overlayEl).focus();
      }
    };

    if (typeof document !== "undefined") {
      document.addEventListener("fullscreenchange", onFullscreenChange);
      document.addEventListener("focusin", onFocusIn, true);
      return () => {
        cancelled = true;
        document.removeEventListener("fullscreenchange", onFullscreenChange);
        document.removeEventListener("focusin", onFocusIn, true);
        for (const restore of inertRestorers) {
          restore();
        }
        if (
          overlayEl !== null &&
          document.fullscreenElement === overlayEl &&
          typeof document.exitFullscreen === "function"
        ) {
          void Promise.resolve(document.exitFullscreen()).catch(() => undefined);
        }
      };
    }
    return () => {
      cancelled = true;
    };
  }, [isPresenting]);

  // Global keyboard handler + Tab focus trap while Present Mode is active.
  useEffect(() => {
    if (!isPresenting) {
      return undefined;
    }
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        exitPresent();
        return;
      }
      if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        const overlayEl = presentOverlayRef.current;
        if (overlayEl !== null) {
          const focusables = getFocusableElements(overlayEl);
          event.preventDefault();
          event.stopPropagation();
          if (focusables.length === 0) {
            overlayEl.focus();
            return;
          }
          const active =
            typeof document !== "undefined" && document.activeElement instanceof HTMLElement
              ? document.activeElement
              : null;
          const currentIndex = active !== null ? focusables.indexOf(active) : -1;
          if (event.shiftKey) {
            const nextIdx = currentIndex <= 0 ? focusables.length - 1 : currentIndex - 1;
            focusables[nextIdx]?.focus();
          } else {
            const nextIdx =
              currentIndex < 0 || currentIndex >= focusables.length - 1 ? 0 : currentIndex + 1;
            focusables[nextIdx]?.focus();
          }
        }
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey || isEditableTarget(event.target)) {
        return;
      }
      if (event.key === " " && isButtonOrLinkTarget(event.target)) {
        return;
      }
      if (event.key === "ArrowRight" || event.key === "PageDown" || event.key === " ") {
        event.preventDefault();
        event.stopPropagation();
        stepSlide(1);
      } else if (event.key === "ArrowLeft" || event.key === "PageUp") {
        event.preventDefault();
        event.stopPropagation();
        stepSlide(-1);
      } else if (event.key === "Home") {
        event.preventDefault();
        event.stopPropagation();
        selectSlide(0);
      } else if (event.key === "End") {
        event.preventDefault();
        event.stopPropagation();
        selectSlide(slideCount - 1);
      }
    };
    window.addEventListener("keydown", onWindowKeyDown, true);
    return () => window.removeEventListener("keydown", onWindowKeyDown, true);
  }, [isPresenting, exitPresent, stepSlide, selectSlide, slideCount]);

  const handleStageKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      isPresenting ||
      event.defaultPrevented ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      isEditableTarget(event.target)
    ) {
      return;
    }
    if (event.key === " " && isButtonOrLinkTarget(event.target)) {
      return;
    }
    if (event.key === "ArrowRight" || event.key === "PageDown" || event.key === " ") {
      event.preventDefault();
      stepSlide(1);
    } else if (event.key === "ArrowLeft" || event.key === "PageUp") {
      event.preventDefault();
      stepSlide(-1);
    } else if (event.key === "Home") {
      event.preventDefault();
      selectSlide(0);
    } else if (event.key === "End") {
      event.preventDefault();
      selectSlide(slideCount - 1);
    }
  };

  const overflowBySlideId = useMemo(() => {
    const map = new Map<string, Array<StudioSlideOverflowIssue>>();
    for (const issue of overflowIssues) {
      const list = map.get(issue.slideId);
      if (list !== undefined) {
        list.push(issue);
      } else {
        map.set(issue.slideId, [issue]);
      }
    }
    return map;
  }, [overflowIssues]);

  const currentSlideOverflow = useMemo(
    () => (currentSlide !== undefined ? (overflowBySlideId.get(currentSlide.id) ?? []) : []),
    [currentSlide, overflowBySlideId],
  );

  useEffect(() => {
    if (companionPdfBytes === undefined && viewMode === "pdf") {
      setViewMode("slides");
    }
  }, [companionPdfBytes, viewMode]);

  if (viewMode === "pdf" && companionPdfBytes !== undefined) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
        <div className="flex shrink-0 items-center justify-between border-b border-border bg-card px-3 py-1.5 text-[12px]/4">
          <span className="text-muted-foreground">Companion PDF</span>
          <div
            role="group"
            aria-label="Preview mode"
            className="inline-flex rounded-md border border-border p-0.5"
          >
            <button
              type="button"
              aria-pressed={false}
              onClick={() => setViewMode("slides")}
              className="rounded px-2 py-0.5 text-[11px] font-medium text-muted-foreground hover:text-foreground"
            >
              Slides
            </button>
            <button
              type="button"
              aria-pressed={true}
              onClick={() => setViewMode("pdf")}
              className="rounded bg-muted px-2 py-0.5 text-[11px] font-medium text-foreground"
            >
              PDF
            </button>
          </div>
        </div>
        <PdfPreview
          key="slides-companion-pdf"
          bytes={companionPdfBytes}
          zoom={1}
          onOpenExternal={onOpenExternal}
        />
      </div>
    );
  }

  if (currentSlide === undefined) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-[13px]/5 text-muted-foreground">
        This deck has no slides.
      </div>
    );
  }

  const currentSlideTitle = currentSlide.title ?? `Slide ${safeSlideIdx + 1}`;
  const notesText = currentSlide.notes?.trim() ?? "";

  return (
    <div
      tabIndex={0}
      aria-label={title !== undefined ? `${title} slides viewer` : "Slides viewer"}
      onKeyDown={handleStageKeyDown}
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background outline-none"
    >
      <div className="relative flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-3 py-1.5">
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="md"
            aria-label="Previous slide"
            disabled={safeSlideIdx <= 0}
            onClick={() => stepSlide(-1)}
            className="h-7 gap-1 px-2 text-[12px]"
          >
            <ChevronLeftIcon aria-hidden="true" className="size-3.5" />
            Prev
          </Button>
          <span
            data-testid="slides-counter"
            className="min-w-20 text-center text-[12px]/4 tabular-nums text-muted-foreground"
          >
            Slide {safeSlideIdx + 1} of {slideCount}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="md"
            aria-label="Next slide"
            disabled={safeSlideIdx >= slideCount - 1}
            onClick={() => stepSlide(1)}
            className="h-7 gap-1 px-2 text-[12px]"
          >
            Next
            <ChevronRightIcon aria-hidden="true" className="size-3.5" />
          </Button>
        </div>

        <div className="flex items-center gap-1">
          {currentSlideOverflow.length > 0 ? (
            <div className="relative">
              <Button
                type="button"
                variant="outline"
                size="md"
                aria-expanded={showOverflowPopover}
                aria-label="Layout overflow warnings"
                data-testid="slides-overflow-badge"
                onClick={() => setShowOverflowPopover((prev) => !prev)}
                className="h-7 gap-1 border-amber-500/40 px-2 text-[11.5px] text-amber-700 dark:text-amber-300"
              >
                <AlertTriangleIcon aria-hidden="true" className="size-3.5" />
                {currentSlideOverflow.length === 1
                  ? "1 overflow"
                  : `${currentSlideOverflow.length} overflows`}
              </Button>
              {showOverflowPopover ? (
                <div
                  role="region"
                  aria-label="Slide layout overflow details"
                  data-testid="slides-overflow-popover"
                  className="absolute top-full right-0 z-30 mt-1.5 w-72 rounded-md border border-border bg-popover p-2.5 text-[12px]/4 text-popover-foreground shadow-md"
                >
                  <p className="mb-1.5 font-medium text-foreground">
                    Layout check on slide {safeSlideIdx + 1}
                  </p>
                  <ul className="flex flex-col gap-1.5 text-[11.5px]/4 text-muted-foreground">
                    {currentSlideOverflow.map((issue, idx) => (
                      <li key={`${issue.elementId}-${issue.kind}-${idx}`}>{issue.message}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}

          {companionPdfBytes !== undefined ? (
            <div
              role="group"
              aria-label="Preview mode"
              className="inline-flex rounded-md border border-border p-0.5"
            >
              <button
                type="button"
                aria-pressed={true}
                onClick={() => setViewMode("slides")}
                className="rounded bg-muted px-2 py-0.5 text-[11px] font-medium text-foreground"
              >
                Slides
              </button>
              <button
                type="button"
                aria-pressed={false}
                onClick={() => {
                  setPresenting(false);
                  setViewMode("pdf");
                }}
                className="rounded px-2 py-0.5 text-[11px] font-medium text-muted-foreground hover:text-foreground"
              >
                PDF
              </button>
            </div>
          ) : null}

          <Button
            type="button"
            variant={showNotes ? "secondary" : "ghost"}
            size="md"
            aria-pressed={showNotes}
            aria-label="Toggle speaker notes"
            onClick={() => setShowNotes((prev) => !prev)}
            className="h-7 gap-1.5 px-2 text-[12px]"
          >
            <StickyNoteIcon aria-hidden="true" className="size-3.5" />
            Notes
          </Button>

          {onExportPdf !== undefined ? (
            <Button
              type="button"
              variant="ghost"
              size="md"
              aria-label="Export PDF"
              disabled={exporting}
              onClick={() => {
                void onExportPdf();
              }}
              className="h-7 gap-1 px-2 text-[12px]"
            >
              <DownloadIcon aria-hidden="true" className="size-3.5" />
              Export PDF
            </Button>
          ) : null}

          {onExportPptx !== undefined ? (
            <Button
              type="button"
              variant="ghost"
              size="md"
              aria-label="Export PPTX"
              disabled={exporting}
              onClick={() => {
                void onExportPptx();
              }}
              className="h-7 gap-1 px-2 text-[12px]"
            >
              <DownloadIcon aria-hidden="true" className="size-3.5" />
              Export PPTX
            </Button>
          ) : null}

          <Button
            ref={presentButtonRef}
            type="button"
            variant="outline"
            size="md"
            aria-label="Present slides"
            onClick={enterPresent}
            className="h-7 gap-1.5 px-2.5 text-[12px]"
          >
            <Maximize2Icon aria-hidden="true" className="size-3.5" />
            Present
          </Button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <aside
          aria-label="Slide thumbnails"
          className="w-32 shrink-0 overflow-y-auto border-r border-border bg-muted/20 p-2 sm:w-36"
        >
          <div className="flex flex-col gap-2">
            {deck.slides.map((slide, idx) => {
              const active = idx === safeSlideIdx;
              const slideLabel = slide.title ?? `Slide ${idx + 1}`;
              const hasSlideOverflow = (overflowBySlideId.get(slide.id)?.length ?? 0) > 0;
              return (
                <button
                  key={slide.id}
                  type="button"
                  aria-current={active ? "true" : undefined}
                  aria-label={`Slide ${idx + 1}: ${slideLabel}`}
                  onClick={() => selectSlide(idx)}
                  className={cn(
                    "flex flex-col gap-1 rounded-lg border p-1.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                    active
                      ? "border-ring bg-card ring-1 ring-ring"
                      : "border-border bg-card/60 hover:bg-card",
                  )}
                >
                  <StudioSlideCanvas
                    slide={slide}
                    theme={deck.theme}
                    charts={charts}
                    resolvedAssets={resolvedAssets}
                    compact
                  />
                  <span className="flex items-center justify-between gap-1 text-[10px]/3 text-muted-foreground">
                    <span className="truncate">
                      {idx + 1}. {slideLabel}
                    </span>
                    {hasSlideOverflow ? (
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
          <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4 sm:p-5">
            <div data-testid="slides-stage" className="w-full max-w-3xl">
              <StudioSlideCanvas
                slide={currentSlide}
                theme={deck.theme}
                charts={charts}
                resolvedAssets={resolvedAssets}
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
                {notesText.length > 0 ? notesText : "No speaker notes for this slide."}
              </p>
            </section>
          ) : null}
        </div>
      </div>

      {isPresenting && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={presentOverlayRef}
              role="dialog"
              aria-modal="true"
              aria-label="Presentation mode"
              tabIndex={-1}
              data-testid="slides-present-overlay"
              className="dark window-no-drag fixed inset-0 z-50 flex flex-col bg-[#191816] text-foreground outline-none"
            >
              <div className="flex shrink-0 items-center justify-between px-5 py-3 text-[12px]/4 text-muted-foreground">
                <span className="truncate">
                  Slide {safeSlideIdx + 1} of {slideCount} · {currentSlideTitle}
                </span>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="md"
                    aria-label="Previous slide"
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
                    aria-label="Next slide"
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
                    aria-label="Exit presentation"
                    onClick={exitPresent}
                    className="h-7 gap-1.5 px-2.5 text-[12px]"
                  >
                    <Minimize2Icon aria-hidden="true" className="size-3.5" />
                    Exit
                  </Button>
                </div>
              </div>
              <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4 sm:p-6 [container-type:size]">
                <div
                  data-testid="slides-present-stage"
                  className="aspect-video max-h-full max-w-full"
                  style={{ width: "min(100cqw, calc(100cqh * 16 / 9))" }}
                >
                  <StudioSlideCanvas
                    slide={currentSlide}
                    theme={deck.theme}
                    charts={charts}
                    resolvedAssets={resolvedAssets}
                    className="h-full w-full"
                  />
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
});
