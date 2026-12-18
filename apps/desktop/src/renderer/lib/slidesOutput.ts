import { useSyncExternalStore } from "react";
import type {
  SlidesPresenterEnded,
  SlidesPresenterStart,
  SlidesPresenterStartAnswer,
} from "../../slidesPresenterIpc.ts";

/**
 * How a deck leaves the Slides editor: presenter view on two displays, and
 * export to a file. Like `SlidesSession`, the editor talks only to this, so
 * a deck in Studio and a deck in a Space can each supply their own.
 * Presenting on one screen needs nothing from here: the editor draws it.
 */

/** What presenter view shows: the deck as it is when presenting starts. */
export type SlidesPresentation = SlidesPresenterStart;

/** The presentation that ended, and the slide it ended on. */
export type SlidesPresentationEnd = SlidesPresenterEnded;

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
  /** An export is under way. */
  readonly exporting: boolean;
}

export interface SlidesOutput {
  readonly getSnapshot: () => SlidesOutputSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  /** Opens presenter view; the answer names the presentation, or says why it could not. */
  readonly startPresenterView: (
    presentation: SlidesPresentation,
  ) => Promise<SlidesPresenterStartAnswer>;
  readonly endPresenterView: () => void;
  /** Hears each presentation's end, however it ended. */
  readonly onPresenterViewEnded: (listener: (end: SlidesPresentationEnd) => void) => () => void;
  /**
   * Exports the deck once every change is saved: exactly the version that
   * holds them, or the one on screen when there was nothing to save.
   */
  readonly exportDeck: (format: SlidesExportFormat) => Promise<SlidesExportAnswer>;
}

export const useSlidesOutput = (output: SlidesOutput): SlidesOutputSnapshot =>
  useSyncExternalStore(output.subscribe, output.getSnapshot);
