import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import type { StudioSlideResolvedAsset, StudioSlidesDeck } from "@zeke/shared/studioSlides";
import { useSyncExternalStore } from "react";

/**
 * How a deck leaves the Slides editor: presenter view on two displays, and
 * export to a file. Like `SlidesSession`, the editor talks only to this, so
 * a deck in Studio and a deck in a Space can each supply their own.
 * Presenting on one screen needs nothing from here: the editor draws it.
 */

/** What presenter view shows: the deck as it is when presenting starts. */
export interface SlidesPresentation {
  readonly title: string;
  readonly deck: StudioSlidesDeck;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>;
  readonly startIndex: number;
}

/** The slide a presentation ended on. */
export interface SlidesPresentationEnd {
  readonly slideId: string | null;
  readonly index: number;
}

export type SlidesExportFormat = "pdf" | "pptx";

export type SlidesExportAnswer =
  | {
      readonly ok: true;
      readonly fileName: string;
      /** Where it was saved, such as "Downloads". */
      readonly folderName: string;
      /** Shows the saved file in Finder. */
      readonly show: () => void;
    }
  | { readonly ok: false; readonly message: string };

export interface SlidesOutputSnapshot {
  /** A second display is there, so presenter view can open. */
  readonly presenterViewOffered: boolean;
  readonly exporting: boolean;
}

export interface SlidesOutput {
  readonly getSnapshot: () => SlidesOutputSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  /** Opens presenter view; resolves with why it could not, or `null`. */
  readonly startPresenterView: (presentation: SlidesPresentation) => Promise<string | null>;
  readonly endPresenterView: () => void;
  /** Hears where presenter view ended, however it ended. */
  readonly onPresenterViewEnded: (listener: (end: SlidesPresentationEnd) => void) => () => void;
  readonly exportDeck: (format: SlidesExportFormat) => Promise<SlidesExportAnswer>;
}

export const useSlidesOutput = (output: SlidesOutput): SlidesOutputSnapshot =>
  useSyncExternalStore(output.subscribe, output.getSnapshot);
