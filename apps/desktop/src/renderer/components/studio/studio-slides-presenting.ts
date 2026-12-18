import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import type { StudioSlideResolvedAsset, StudioSlidesDeck } from "@zeke/shared/studioSlides";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type SlidesOutput,
  type SlidesPresentationEnd,
  useSlidesOutput,
} from "../../lib/slidesOutput.ts";

/**
 * Presenting reads the deck and never changes it. It shows the deck as it
 * was when presenting started: a version an agent saves meanwhile shows
 * once the presentation ends, so no slide moves or changes under the
 * person while they present.
 */

/** A presentation in this window: the deck as it was when it started. */
export interface InWindowPresentation {
  readonly deck: StudioSlidesDeck;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>;
  readonly startIndex: number;
}

/**
 * Where the editor goes once a presentation ends: the slide it ended on, in
 * the deck as it is now, found by its id; by its place when it is gone.
 */
export const slideIndexAfterPresenting = (
  deck: StudioSlidesDeck,
  end: SlidesPresentationEnd,
): number => {
  const byId = end.slideId === null ? -1 : deck.slides.findIndex((s) => s.id === end.slideId);
  return byId >= 0 ? byId : Math.max(0, Math.min(deck.slides.length - 1, end.index));
};

export const useSlidesPresenting = (args: {
  readonly output: SlidesOutput;
  readonly title: string;
  /** The deck now, read when presenting starts and ends. */
  readonly readDeck: () => StudioSlidesDeck;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>;
  readonly goToSlide: (index: number) => void;
  readonly onNotice: (message: string) => void;
}) => {
  const { output, title, readDeck, charts, resolvedAssets, goToSlide, onNotice } = args;
  const { presenterViewOffered } = useSlidesOutput(output);
  const [presenterViewOn, setPresenterViewOn] = useState(true);
  const [inWindow, setInWindow] = useState<InWindowPresentation | null>(null);
  // Whether presenter view, which this editor started, still runs.
  const onScreens = useRef(false);

  useEffect(
    () =>
      output.onPresenterViewEnded((end) => {
        if (onScreens.current) {
          onScreens.current = false;
          goToSlide(slideIndexAfterPresenting(readDeck(), end));
        }
      }),
    [output, readDeck, goToSlide],
  );

  // Closing the deck ends the presenter view it started.
  useEffect(
    () => () => {
      if (onScreens.current) {
        onScreens.current = false;
        output.endPresenterView();
      }
    },
    [output],
  );

  const present = useCallback(
    (startIndex: number) => {
      const shown: InWindowPresentation = { deck: readDeck(), charts, resolvedAssets, startIndex };
      if (!(presenterViewOffered && presenterViewOn)) {
        setInWindow(shown);
        return;
      }
      onScreens.current = true;
      void output.startPresenterView({ title, ...shown }).then((problem) => {
        if (problem !== null) {
          onScreens.current = false;
          onNotice(problem);
          setInWindow(shown);
        }
      });
    },
    [
      charts,
      onNotice,
      output,
      presenterViewOffered,
      presenterViewOn,
      readDeck,
      resolvedAssets,
      title,
    ],
  );

  const endInWindow = useCallback(
    (lastIndex: number) => {
      const slideId = inWindow?.deck.slides[lastIndex]?.id ?? null;
      setInWindow(null);
      goToSlide(slideIndexAfterPresenting(readDeck(), { slideId, index: lastIndex }));
    },
    [goToSlide, inWindow, readDeck],
  );

  return {
    presenterViewOffered,
    presenterViewOn,
    setPresenterViewOn,
    inWindow,
    present,
    endInWindow,
  };
};
