import { clampSlideIndex } from "@zeke/shared/studioSlides";
import { useEffect, useState } from "react";
import type { PresenterViewLoad, PresenterWindowApi } from "../../slidesPresenterIpc.ts";
import { StudioSlideCanvas } from "../components/studio/studio-slide-canvas.tsx";
import { runPresentationKey } from "../lib/presentationKeys.ts";
import { formatPresenterTime, usePresenterTimer } from "./presenter-timer.ts";

/** The keys start on the page itself, never on a button the person did not choose. */
const focusOnShow = (main: HTMLElement | null) => {
  main?.focus();
};

const barButton =
  "rounded-lg border border-[#4A4744] px-3 py-[5px] text-[13px]/5 text-[#F2F1EF] outline-none hover:bg-white/5 focus-visible:ring-2 focus-visible:ring-[#F2F1EF]/60";
const textButton =
  "rounded-sm text-[13px]/[18px] text-[#A39F9A] outline-none hover:text-[#F2F1EF] focus-visible:ring-2 focus-visible:ring-[#F2F1EF]/60";
const label = "text-[12px]/4 font-semibold text-[#A39F9A]";
/** The height of the Previous and Next row and the gap above it, in pixels. */
const navHeight = 46;

/**
 * The presenter window, on the person's own screen: a timer, where they
 * are in the deck, the slide on screen and the next one, and the notes in
 * large type. Arrow keys, Space and a click on the slide move on, and Home
 * and End go to the first and last slide. Escape or the End button ends the
 * presentation, here and on the other display.
 */
export function PresenterView({ api }: { readonly api: PresenterWindowApi }) {
  const [show, setShow] = useState<PresenterViewLoad | null>(null);
  const [index, setIndex] = useState<number | null>(null);
  const timer = usePresenterTimer();

  useEffect(() => {
    let current = true;
    const stop = api.onSlideChanged(setIndex);
    void api.load().then((loaded) => {
      if (current && loaded !== null) {
        setShow(loaded);
        setIndex((already) => already ?? loaded.index);
      }
    });
    return () => {
      current = false;
      stop();
    };
  }, [api]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      runPresentationKey(event, api);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [api]);

  if (show === null || index === null) {
    return <main aria-label="Presenter view" className="h-screen bg-[#191816]" />;
  }
  const slideCount = show.deck.slides.length;
  const shownIndex = clampSlideIndex(slideCount, index);
  const slide = show.deck.slides[shownIndex];
  const next = show.deck.slides[shownIndex + 1];
  if (slide === undefined) {
    return null;
  }
  const notes = slide.notes?.trim() ?? "";

  return (
    <main
      ref={focusOnShow}
      tabIndex={-1}
      aria-label="Presenter view"
      className="flex h-screen flex-col overflow-hidden bg-[#191816] font-sans text-[#F2F1EF] outline-none select-none"
    >
      <header className="flex h-14 shrink-0 items-center justify-between gap-4 border-b border-[#2E2C2A] px-7">
        <div className="flex items-center gap-4">
          <span
            role="timer"
            aria-label="Time presenting"
            className="font-mono text-[22px]/7 tabular-nums"
          >
            {formatPresenterTime(timer.elapsedMs)}
          </span>
          <span className="flex items-center gap-1 text-[13px]/[18px] text-[#A39F9A]">
            <button type="button" className={textButton} onClick={timer.toggle}>
              {timer.running ? "Pause" : "Resume"}
            </button>
            <span aria-hidden="true">·</span>
            <button type="button" className={textButton} onClick={timer.reset}>
              Reset
            </button>
          </span>
        </div>
        <p className="min-w-0 truncate text-[14px]/5 text-[#A39F9A]">
          {show.title} · slide{" "}
          <span className="font-semibold text-[#F2F1EF]">{shownIndex + 1}</span> of {slideCount}
        </p>
        <div className="flex items-center gap-2">
          <button type="button" className={barButton} onClick={() => api.swapScreens()}>
            Swap screens
          </button>
          <button
            type="button"
            className={barButton}
            aria-keyshortcuts="Escape"
            onClick={() => api.end()}
          >
            End <span className="text-[#A39F9A]">Esc</span>
          </button>
        </div>
      </header>
      <div className="flex min-h-0 flex-1 gap-7 p-7">
        <section aria-label="Now" className="flex min-w-0 flex-[880] flex-col gap-3">
          <h2 className={label}>Now</h2>
          {/* The slide as large as fits, with Previous and Next right under it. */}
          <div className="min-h-0 flex-1 [container-type:size]">
            <div
              className="flex flex-col gap-3"
              style={{ width: `min(100cqw, calc((100cqh - ${navHeight}px) * 16 / 9))` }}
            >
              <button
                type="button"
                aria-label={`Slide ${shownIndex + 1}, click for the next`}
                onClick={() => api.step(1)}
                className="aspect-video w-full overflow-hidden rounded-[4px] outline-none focus-visible:ring-2 focus-visible:ring-[#F2F1EF]/60"
              >
                <StudioSlideCanvas
                  slide={slide}
                  theme={show.deck.theme}
                  charts={show.charts}
                  resolvedAssets={show.resolvedAssets}
                  className="h-full w-full"
                />
              </button>
              <div className="flex items-center justify-center gap-3 pt-1">
                <button
                  type="button"
                  disabled={shownIndex === 0}
                  onClick={() => api.step(-1)}
                  className="rounded-lg border border-[#4A4744] px-3.5 py-[5px] text-[13px]/5 text-[#F2F1EF] outline-none hover:bg-white/5 focus-visible:ring-2 focus-visible:ring-[#F2F1EF]/60 disabled:opacity-40"
                >
                  ‹ Previous
                </button>
                <button
                  type="button"
                  disabled={next === undefined}
                  onClick={() => api.step(1)}
                  className="rounded-lg bg-[#F2F1EF] px-3.5 py-[5px] text-[13px]/5 font-semibold text-[#191816] outline-none hover:bg-white focus-visible:ring-2 focus-visible:ring-[#F2F1EF]/60 disabled:opacity-40"
                >
                  Next ›
                </button>
              </div>
            </div>
          </div>
        </section>
        <section aria-label="Next and notes" className="flex min-w-0 flex-[504] flex-col gap-3">
          <h2 className={label}>{next !== undefined ? `Next · ${shownIndex + 2}` : "Next"}</h2>
          {next !== undefined ? (
            <div className="aspect-video w-full shrink-0 overflow-hidden rounded-[4px]">
              <StudioSlideCanvas
                slide={next}
                theme={show.deck.theme}
                charts={show.charts}
                resolvedAssets={show.resolvedAssets}
                compact
                className="h-full w-full"
              />
            </div>
          ) : (
            <div className="flex aspect-video w-full shrink-0 items-center justify-center rounded-[4px] border border-[#2E2C2A] text-[14px]/5 text-[#A39F9A]">
              End of the deck
            </div>
          )}
          <h2 className={`${label} pt-2`}>Speaker notes</h2>
          <div className="min-h-0 flex-1 overflow-y-auto text-[18px]/7 whitespace-pre-wrap">
            {notes.length > 0 ? (
              notes
            ) : (
              <span className="text-[#A39F9A]">No notes for this slide.</span>
            )}
          </div>
        </section>
      </div>
    </main>
  );
}
