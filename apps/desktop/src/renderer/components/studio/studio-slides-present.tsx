import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import type {
  StudioSlide,
  StudioSlideResolvedAsset,
  StudioSlideTheme,
} from "@zeke/shared/studioSlides";
import { ChevronLeftIcon, ChevronRightIcon, Minimize2Icon } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../ui/button.tsx";
import { StudioSlideCanvas } from "./studio-slide-canvas.tsx";

export interface StudioSlidesPresentationProps {
  readonly slides: ReadonlyArray<StudioSlide>;
  readonly theme: StudioSlideTheme;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>;
  readonly startIndex: number;
  /** Called with the slide shown when the presentation ends. */
  readonly onExit: (slideIndex: number) => void;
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
 * Full-window presentation: native fullscreen when the window allows it, a
 * modal overlay otherwise. The rest of the page is inert while it shows, Tab
 * stays inside it, and the arrow keys, Page Up/Down, Space, Home and End move
 * between slides. Escape ends it.
 */
export const StudioSlidesPresentation = memo(function StudioSlidesPresentation({
  slides,
  theme,
  charts,
  resolvedAssets,
  startIndex,
  onExit,
}: StudioSlidesPresentationProps) {
  const slideCount = slides.length;
  const [index, setIndex] = useState(() =>
    Math.max(0, Math.min(Math.max(0, slideCount - 1), startIndex)),
  );
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const indexRef = useRef(index);
  indexRef.current = index;

  const safeIndex = Math.max(0, Math.min(Math.max(0, slideCount - 1), index));
  const slide = slides[safeIndex];

  const step = useCallback(
    (delta: number) => {
      setIndex((prev) => Math.max(0, Math.min(slideCount - 1, prev + delta)));
    },
    [slideCount],
  );

  const exit = useCallback(() => {
    onExit(indexRef.current);
  }, [onExit]);

  // Native fullscreen where available; everything else on the page goes inert
  // so keyboard and assistive focus stay inside the presentation.
  useEffect(() => {
    const overlayEl = overlayRef.current;
    if (overlayEl === null) {
      return undefined;
    }
    let cancelled = false;
    let wasNativeFullscreen = false;
    const focusBefore =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const restorers: Array<() => void> = [];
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
      restorers.push(() => {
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

    overlayEl.focus();
    if (typeof overlayEl.requestFullscreen === "function") {
      try {
        void Promise.resolve(overlayEl.requestFullscreen())
          .then(() => {
            if (cancelled && document.fullscreenElement === overlayEl) {
              void Promise.resolve(document.exitFullscreen()).catch(() => undefined);
            }
          })
          .catch(() => undefined);
      } catch {
        // The overlay stays as the presentation.
      }
    }

    const onFullscreenChange = () => {
      if (document.fullscreenElement === overlayEl) {
        wasNativeFullscreen = true;
      } else if (wasNativeFullscreen && document.fullscreenElement === null) {
        // Leaving fullscreen with the window's own control ends the presentation.
        wasNativeFullscreen = false;
        onExit(indexRef.current);
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof Node && !overlayEl.contains(event.target)) {
        (getFocusableElements(overlayEl)[0] ?? overlayEl).focus();
      }
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    document.addEventListener("focusin", onFocusIn, true);
    return () => {
      cancelled = true;
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      document.removeEventListener("focusin", onFocusIn, true);
      for (const restore of restorers) {
        restore();
      }
      if (
        document.fullscreenElement === overlayEl &&
        typeof document.exitFullscreen === "function"
      ) {
        void Promise.resolve(document.exitFullscreen()).catch(() => undefined);
      }
      if (focusBefore?.isConnected === true) {
        focusBefore.focus();
      }
    };
  }, [onExit]);

  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        exit();
        return;
      }
      if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        const overlayEl = overlayRef.current;
        if (overlayEl === null) {
          return;
        }
        const focusables = getFocusableElements(overlayEl);
        event.preventDefault();
        event.stopPropagation();
        if (focusables.length === 0) {
          overlayEl.focus();
          return;
        }
        const active =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const current = active !== null ? focusables.indexOf(active) : -1;
        const next = event.shiftKey
          ? current <= 0
            ? focusables.length - 1
            : current - 1
          : current < 0 || current >= focusables.length - 1
            ? 0
            : current + 1;
        focusables[next]?.focus();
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
        step(1);
      } else if (event.key === "ArrowLeft" || event.key === "PageUp") {
        event.preventDefault();
        event.stopPropagation();
        step(-1);
      } else if (event.key === "Home") {
        event.preventDefault();
        event.stopPropagation();
        setIndex(0);
      } else if (event.key === "End") {
        event.preventDefault();
        event.stopPropagation();
        setIndex(slideCount - 1);
      }
    };
    window.addEventListener("keydown", onWindowKeyDown, true);
    return () => window.removeEventListener("keydown", onWindowKeyDown, true);
  }, [exit, step, slideCount]);

  if (slide === undefined) {
    return null;
  }

  return createPortal(
    <div
      ref={overlayRef}
      role="dialog"
      aria-modal="true"
      aria-label="Presentation mode"
      tabIndex={-1}
      data-testid="slides-present-overlay"
      className="dark window-no-drag fixed inset-0 z-50 flex flex-col bg-[#191816] text-foreground outline-none"
    >
      <div className="flex shrink-0 items-center justify-between px-5 py-3 text-[12px]/4 text-muted-foreground">
        <span className="truncate">
          Slide {safeIndex + 1} of {slideCount} · {slide.title ?? `Slide ${safeIndex + 1}`}
        </span>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="md"
            aria-label="Previous slide"
            disabled={safeIndex <= 0}
            onClick={() => step(-1)}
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
            disabled={safeIndex >= slideCount - 1}
            onClick={() => step(1)}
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
            onClick={exit}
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
            slide={slide}
            theme={theme}
            charts={charts}
            resolvedAssets={resolvedAssets}
            className="h-full w-full"
          />
        </div>
      </div>
    </div>,
    document.body,
  );
});
