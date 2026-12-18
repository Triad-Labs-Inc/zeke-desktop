import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import {
  clampSlideIndex,
  type StudioSlideResolvedAsset,
  type StudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  SlidesPresenterEnded,
  SlidesPresenterStart,
  SlidesPresenterStartAnswer,
} from "../../../slidesPresenterIpc.ts";
import { type SlidesOutput, useSlidesOutput } from "../../lib/slidesOutput.ts";

/**
 * Presenting reads the deck and never changes it. It shows the deck as it
 * was when presenting started: a version an agent saves meanwhile shows
 * once the presentation ends, so no slide moves or changes under the
 * person while they present.
 */

/** A presentation in this window: the deck as it was when it started. */
export type InWindowPresentation = Omit<SlidesPresenterStart, "title">;

/**
 * Where the editor goes once a presentation ends: the slide it ended on, in
 * the deck as it is now, found by its id; by its place when it is gone.
 */
export const slideIndexAfterPresenting = (
  deck: StudioSlidesDeck,
  end: Pick<SlidesPresenterEnded, "slideId" | "index">,
): number => {
  const byId = end.slideId === null ? -1 : deck.slides.findIndex((s) => s.id === end.slideId);
  return byId >= 0 ? byId : clampSlideIndex(deck.slides.length, end.index);
};

/**
 * Presenter view this editor started: starting, with any presentation's end
 * heard meanwhile (it may turn out to be this one), or running as the main
 * process named it.
 */
type OnScreens =
  | { readonly kind: "starting"; readonly endsHeard: ReadonlyArray<SlidesPresenterEnded> }
  | { readonly kind: "running"; readonly id: number };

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
  const onScreens = useRef<OnScreens | null>(null);
  const closed = useRef(false);

  useEffect(
    () =>
      output.onPresenterViewEnded((end) => {
        // Only the end of the presentation this editor has running now.
        const now = onScreens.current;
        if (now?.kind === "starting") {
          onScreens.current = { kind: "starting", endsHeard: [...now.endsHeard, end] };
        } else if (now?.kind === "running" && now.id === end.presentationId) {
          onScreens.current = null;
          goToSlide(slideIndexAfterPresenting(readDeck(), end));
        }
      }),
    [output, readDeck, goToSlide],
  );

  // Closing the deck ends the presenter view it started, also one still starting.
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
      if (onScreens.current?.kind === "running") {
        output.endPresenterView(onScreens.current.id);
      }
      onScreens.current = null;
    };
  }, [output]);

  const present = useCallback(
    (startIndex: number) => {
      // One presentation at a time: a second press or a held key does nothing.
      if (onScreens.current !== null || inWindow !== null) {
        return;
      }
      const shown: InWindowPresentation = { deck: readDeck(), charts, resolvedAssets, startIndex };
      if (!(presenterViewOffered && presenterViewOn)) {
        setInWindow(shown);
        return;
      }
      onScreens.current = { kind: "starting", endsHeard: [] };
      void output
        .startPresenterView({ title, ...shown })
        // A call that fails outright is a start that failed: the deck presents here.
        .catch((): SlidesPresenterStartAnswer => ({
          ok: false,
          message: "Presenter view could not open. Presenting on this screen.",
        }))
        .then((answer) => {
          if (closed.current) {
            // Only this deck's own presentation: another deck may run one by now.
            if (answer.ok) {
              output.endPresenterView(answer.presentationId);
            }
            return;
          }
          const heard = onScreens.current?.kind === "starting" ? onScreens.current.endsHeard : [];
          const ended = answer.ok
            ? heard.find((end) => end.presentationId === answer.presentationId)
            : undefined;
          if (ended !== undefined) {
            // It ended before its answer came.
            onScreens.current = null;
            goToSlide(slideIndexAfterPresenting(readDeck(), ended));
          } else if (answer.ok) {
            onScreens.current = { kind: "running", id: answer.presentationId };
          } else {
            onScreens.current = null;
            onNotice(answer.message);
            setInWindow(shown);
          }
        });
    },
    [
      charts,
      goToSlide,
      inWindow,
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
