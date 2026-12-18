import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import type {
  StudioSlide,
  StudioSlideResolvedAsset,
  StudioSlidesDeck,
  StudioSlideTheme,
} from "@zeke/shared/studioSlides";

/**
 * Presenter view: the person's own screen shows the presenter window (the
 * slide, the next one, the notes and a timer) while a second display shows
 * the audience window, which holds only the slide on screen. The main
 * process (`main/slidesPresenter`) owns both windows and which slide shows.
 *
 * The app window starts and ends it through `window.zeke`, on these
 * channels. Each presentation window has its own preload, global and
 * channels: the presenter window `window.zekePresenter`
 * (`presenterWindowIpc.ts`), the audience window `window.zekeAudience`
 * (`audienceWindowIpc.ts`), which never receives a slide's notes.
 */
export const SlidesPresenterChannel = {
  presenterViewOffered: "slidesPresenter:offered",
  startPresenterView: "slidesPresenter:start",
  endPresenterView: "slidesPresenter:end",
  // What the main process tells the app window.
  presenterViewOfferedChanged: "slidesPresenter:offeredChanged",
  presenterViewEnded: "slidesPresenter:ended",
} as const;

/** What the app window presents: the deck as it is when presenting starts. */
export interface SlidesPresenterStart {
  /** The deck's name, shown in the presenter window's top bar. */
  readonly title: string;
  readonly deck: StudioSlidesDeck;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>;
  readonly startIndex: number;
}

export type SlidesPresenterStartAnswer =
  | {
      readonly ok: true;
      /** Names this presentation in `SlidesPresenterEnded`. */
      readonly presentationId: number;
    }
  | { readonly ok: false; readonly message: string };

/** Where the presentation ended, so the editor returns to that slide. */
export interface SlidesPresenterEnded {
  readonly presentationId: number;
  readonly slideId: string | null;
  readonly index: number;
}

export type SlidesPresenterJump = "first" | "last";

/** Everything the presenter window shows, notes included. */
export interface PresenterViewLoad extends SlidesPresenterStart {
  readonly index: number;
}

/** The one slide the audience window shows, without its notes. */
export interface AudienceSlide {
  readonly slide: StudioSlide;
  readonly theme: StudioSlideTheme;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>;
}

/** The app window's part of `window.zeke`. */
export interface SlidesPresenterZekeApi {
  /** Whether a second display is there to show the slides on. */
  isPresenterViewOffered(): Promise<boolean>;
  onPresenterViewOfferedChanged(listener: (offered: boolean) => void): () => void;
  startPresenterView(request: SlidesPresenterStart): Promise<SlidesPresenterStartAnswer>;
  /** Ends presentation `presentationId`, if it still runs. */
  endPresenterView(presentationId: number): Promise<void>;
  onPresenterViewEnded(listener: (ended: SlidesPresenterEnded) => void): () => void;
}

/** `window.zekePresenter`, in the presenter window only. */
export interface PresenterWindowApi {
  /** The deck being presented; `null` once the presentation has ended. */
  load(): Promise<PresenterViewLoad | null>;
  onSlideChanged(listener: (index: number) => void): () => void;
  /** Moves forward with 1 and back with -1. */
  step(delta: 1 | -1): void;
  /** Goes to the first or the last slide. */
  jump(to: SlidesPresenterJump): void;
  swapScreens(): void;
  end(): void;
}

/** `window.zekeAudience`, in the audience window only. */
export interface AudienceWindowApi {
  /** The slide on screen; `null` once the presentation has ended. */
  load(): Promise<AudienceSlide | null>;
  onSlideChanged(listener: (slide: AudienceSlide) => void): () => void;
  /** Moves forward with 1 and back with -1. */
  step(delta: 1 | -1): void;
  /** Goes to the first or the last slide. */
  jump(to: SlidesPresenterJump): void;
  end(): void;
}
