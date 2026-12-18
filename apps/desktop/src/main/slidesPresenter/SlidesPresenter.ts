import { clampSlideIndex, type StudioSlide } from "@zeke/shared/studioSlides";
import { Context, Data, Effect, Layer, Ref, Semaphore } from "effect";
import { AudienceWindowChannel } from "../../audienceWindowIpc.ts";
import { PresenterWindowChannel } from "../../presenterWindowIpc.ts";
import type {
  AudienceSlide,
  PresenterViewLoad,
  SlidesPresenterEnded,
  SlidesPresenterJump,
  SlidesPresenterStart,
} from "../../slidesPresenterIpc.ts";

/**
 * Presenter view on two displays: the presenter window on the person's own
 * screen and the audience window on the other, both owned here, with the
 * slide on screen. Without Electron, so tests provide their own displays
 * and windows (`electronServices.ts` has Electron's).
 *
 * The presentation ends, and closes both windows, when either window
 * closes, when one of its displays goes away, when a presentation window
 * asks (Escape, or the End button), when the app window that started it
 * asks or goes away, and when the app quits.
 */

export interface PresentationDisplay {
  readonly id: number;
  readonly bounds: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

/** The computer's displays, the primary one first. */
export class PresenterDisplays extends Context.Service<
  PresenterDisplays,
  { readonly all: Effect.Effect<ReadonlyArray<PresentationDisplay>> }
>()("@zeke/desktop/PresenterDisplays") {}

export type PresentationRole = "presenter" | "audience";

/** One open presentation window. */
export interface PresentationWindow {
  /** The id of its page, which every call from the window carries. */
  readonly id: number;
  readonly moveTo: (display: PresentationDisplay) => Effect.Effect<void>;
  readonly send: (channel: string, payload: unknown) => Effect.Effect<void>;
  readonly close: Effect.Effect<void>;
}

export class PresentationWindowFailed extends Data.TaggedError("PresentationWindowFailed")<{
  readonly message: string;
}> {}

/** Opens the presentation windows, full screen on a display. */
export class PresentationWindows extends Context.Service<
  PresentationWindows,
  {
    /** `closed` runs once the window has closed, however it closed. */
    open(
      role: PresentationRole,
      display: PresentationDisplay,
      closed: (windowId: number) => Effect.Effect<void>,
    ): Effect.Effect<PresentationWindow, PresentationWindowFailed>;
  }
>()("@zeke/desktop/PresentationWindows") {}

/** Tells the app window what changed. */
export class PresenterListener extends Context.Service<
  PresenterListener,
  {
    offeredChanged(offered: boolean): Effect.Effect<void>;
    ended(ended: SlidesPresenterEnded): Effect.Effect<void>;
  }
>()("@zeke/desktop/PresenterListener") {}

export class PresenterViewNotOffered extends Data.TaggedError("PresenterViewNotOffered")<{}> {}

/** A call from a window that is not one of the running presentation's. */
export class NoPresentation extends Data.TaggedError("NoPresentation")<{}> {}

/** The app window that starts a presentation. */
export interface PresentationOpener {
  /** The display it is on; presenter view goes there. */
  readonly displayId: number | null;
  /**
   * Runs `gone` once the window closes (or only hides, on macOS) or its page
   * goes away; the answer stops watching.
   */
  readonly watchGone: (gone: Effect.Effect<void>) => Effect.Effect<() => void>;
}

interface Running {
  /** Names this presentation to the app window, so it ignores the end of an older one. */
  readonly id: number;
  /** Stops watching the app window that started it. */
  readonly releaseOpener: () => void;
  readonly show: SlidesPresenterStart;
  readonly index: number;
  readonly presenter: PresentationWindow;
  readonly audience: PresentationWindow;
  readonly presenterDisplay: PresentationDisplay;
  readonly audienceDisplay: PresentationDisplay;
}

const clampIndex = (show: SlidesPresenterStart, index: number) =>
  clampSlideIndex(show.deck.slides.length, index);

/** Which of the presentation's windows `windowId` is, if either. */
const roleOf = (current: Running | null, windowId: number): PresentationRole | null =>
  current?.presenter.id === windowId
    ? "presenter"
    : current?.audience.id === windowId
      ? "audience"
      : null;

/** The slide without its speaker notes, which only the presenter window may see. */
const withoutNotes = (slide: StudioSlide): StudioSlide => {
  const shown: { -readonly [Key in keyof StudioSlide]: StudioSlide[Key] } = { ...slide };
  delete shown.notes;
  return shown;
};

/** What the audience window shows at `index`: the slide and only the pictures it draws. */
export const audienceSlideAt = (show: SlidesPresenterStart, index: number): AudienceSlide => {
  const slide = show.deck.slides[clampIndex(show, index)];
  if (slide === undefined) {
    throw new Error("A presented deck always has a slide.");
  }
  const assetIds = new Set<string>();
  if (slide.background?.assetId !== undefined) {
    assetIds.add(slide.background.assetId);
  }
  for (const el of slide.elements) {
    if (el.kind === "image") {
      assetIds.add(el.assetId);
    }
  }
  return {
    slide: withoutNotes(slide),
    theme: show.deck.theme,
    charts: show.charts,
    resolvedAssets: Object.fromEntries(
      Object.entries(show.resolvedAssets).filter(([assetId]) => assetIds.has(assetId)),
    ),
  };
};

const makeSlidesPresenter = Effect.gen(function* () {
  const displays = yield* PresenterDisplays;
  const windows = yield* PresentationWindows;
  const listener = yield* PresenterListener;

  const running = yield* Ref.make<Running | null>(null);
  const lastPresentationId = yield* Ref.make(0);
  const offeredBefore = yield* Ref.make((yield* displays.all).length >= 2);
  // One change at a time: a window's close can arrive while another call runs.
  const lock = yield* Semaphore.make(1);

  const offered = displays.all.pipe(Effect.map((all) => all.length >= 2));

  /** Forgets the presentation first, so the windows' own closes find nothing to end. */
  const endRunning = (current: Running) =>
    Effect.gen(function* () {
      yield* Ref.set(running, null);
      current.releaseOpener();
      yield* current.presenter.close;
      yield* current.audience.close;
      yield* listener.ended({
        presentationId: current.id,
        slideId: current.show.deck.slides[current.index]?.id ?? null,
        index: current.index,
      });
    });

  /** Runs `use` with the presentation when `windowId` is one of its windows. */
  const withOwnWindow = (
    windowId: number,
    roles: ReadonlyArray<PresentationRole>,
    use: (current: Running) => Effect.Effect<void>,
  ) =>
    Effect.gen(function* () {
      const current = yield* Ref.get(running);
      const role = roleOf(current, windowId);
      if (current !== null && role !== null && roles.includes(role)) {
        yield* use(current);
      }
    }).pipe(Semaphore.withPermit(lock));

  const showIndex = (current: Running, index: number) =>
    Effect.gen(function* () {
      const next = clampIndex(current.show, index);
      if (next === current.index) {
        return;
      }
      yield* Ref.set(running, { ...current, index: next });
      yield* current.presenter.send(PresenterWindowChannel.slideChanged, next);
      yield* current.audience.send(
        AudienceWindowChannel.slideChanged,
        audienceSlideAt(current.show, next),
      );
    });

  /** Ends the running presentation when `match` says it is the one. */
  const endWhere = (match: (current: Running) => boolean) =>
    Effect.gen(function* () {
      const current = yield* Ref.get(running);
      if (current !== null && match(current)) {
        yield* endRunning(current);
      }
    }).pipe(Semaphore.withPermit(lock));

  /** Ends presentation `presentationId`, if it is the one running. */
  const end = (presentationId: number) => endWhere((current) => current.id === presentationId);

  /** Ends whichever presentation runs. */
  const endAny = endWhere(() => true);

  const windowClosed = (windowId: number) =>
    withOwnWindow(windowId, ["presenter", "audience"], endRunning);

  const start = (show: SlidesPresenterStart, opener: PresentationOpener) =>
    Effect.gen(function* () {
      const before = yield* Ref.get(running);
      if (before !== null) {
        yield* endRunning(before);
      }
      const all = yield* displays.all;
      const presenterDisplay = all.find((display) => display.id === opener.displayId) ?? all[0];
      const audienceDisplay = all.find((display) => display.id !== presenterDisplay?.id);
      if (presenterDisplay === undefined || audienceDisplay === undefined) {
        return yield* new PresenterViewNotOffered();
      }
      const presenter = yield* windows.open("presenter", presenterDisplay, windowClosed);
      const audience = yield* windows
        .open("audience", audienceDisplay, windowClosed)
        .pipe(Effect.tapError(() => presenter.close));
      const id = yield* Ref.updateAndGet(lastPresentationId, (n) => n + 1);
      // Watched while the lock is held, so no end can come between.
      const releaseOpener = yield* opener.watchGone(end(id));
      yield* Ref.set(running, {
        id,
        releaseOpener,
        show,
        index: clampIndex(show, show.startIndex),
        presenter,
        audience,
        presenterDisplay,
        audienceDisplay,
      });
      return id;
    }).pipe(Semaphore.withPermit(lock));

  /** A display came or went: says whether presenter view is offered, and ends one that lost a display. */
  const displaysChanged = Effect.gen(function* () {
    const all = yield* displays.all;
    const offeredNow = all.length >= 2;
    if ((yield* Ref.getAndSet(offeredBefore, offeredNow)) !== offeredNow) {
      yield* listener.offeredChanged(offeredNow);
    }
    const current = yield* Ref.get(running);
    const has = (display: PresentationDisplay) => all.some((shown) => shown.id === display.id);
    if (current !== null && !(has(current.presenterDisplay) && has(current.audienceDisplay))) {
      yield* endRunning(current);
    }
  }).pipe(Semaphore.withPermit(lock));

  const loadFor = <A>(windowId: number, role: PresentationRole, view: (current: Running) => A) =>
    Effect.gen(function* () {
      const current = yield* Ref.get(running);
      if (current === null || roleOf(current, windowId) !== role) {
        return yield* new NoPresentation();
      }
      return view(current);
    });

  const swapScreens = (windowId: number) =>
    withOwnWindow(windowId, ["presenter"], (current) =>
      Effect.gen(function* () {
        // Where each display is now, in case it moved since the presentation began.
        const all = yield* displays.all;
        const now = (display: PresentationDisplay) => all.find((shown) => shown.id === display.id);
        const presenterDisplay = now(current.audienceDisplay);
        const audienceDisplay = now(current.presenterDisplay);
        if (presenterDisplay === undefined || audienceDisplay === undefined) {
          return yield* endRunning(current);
        }
        yield* current.presenter.moveTo(presenterDisplay);
        yield* current.audience.moveTo(audienceDisplay);
        return yield* Ref.set(running, { ...current, presenterDisplay, audienceDisplay });
      }),
    );

  return SlidesPresenter.of({
    offered,
    start,
    end,
    endAny,
    displaysChanged,
    windowClosed,
    loadPresenter: (windowId) =>
      loadFor(windowId, "presenter", (current): PresenterViewLoad => ({
        ...current.show,
        index: current.index,
      })),
    loadAudience: (windowId) =>
      loadFor(windowId, "audience", (current) => audienceSlideAt(current.show, current.index)),
    jump: (windowId, to) =>
      withOwnWindow(windowId, ["presenter", "audience"], (current) =>
        showIndex(current, to === "first" ? 0 : current.show.deck.slides.length - 1),
      ),
    step: (windowId, delta) =>
      withOwnWindow(windowId, ["presenter", "audience"], (current) =>
        showIndex(current, current.index + delta),
      ),
    swapScreens,
    endFrom: (windowId) => withOwnWindow(windowId, ["presenter", "audience"], endRunning),
  });
});

export class SlidesPresenter extends Context.Service<
  SlidesPresenter,
  {
    /** Whether presenter view is offered: there are two displays or more. */
    readonly offered: Effect.Effect<boolean>;
    /**
     * Opens the presenter window on the opener's display and the audience
     * window on another, ending a presentation already running.
     */
    start(
      show: SlidesPresenterStart,
      opener: PresentationOpener,
    ): Effect.Effect<number, PresenterViewNotOffered | PresentationWindowFailed>;
    /** Ends presentation `presentationId` if it still runs, as the app window asks. */
    end(presentationId: number): Effect.Effect<void>;
    /** Ends whichever presentation runs, as the app's quit does. */
    readonly endAny: Effect.Effect<void>;
    readonly displaysChanged: Effect.Effect<void>;
    windowClosed(windowId: number): Effect.Effect<void>;
    loadPresenter(windowId: number): Effect.Effect<PresenterViewLoad, NoPresentation>;
    loadAudience(windowId: number): Effect.Effect<AudienceSlide, NoPresentation>;
    jump(windowId: number, to: SlidesPresenterJump): Effect.Effect<void>;
    step(windowId: number, delta: 1 | -1): Effect.Effect<void>;
    /** From the presenter window only. */
    swapScreens(windowId: number): Effect.Effect<void>;
    endFrom(windowId: number): Effect.Effect<void>;
  }
>()("@zeke/desktop/SlidesPresenter") {
  static readonly layer = Layer.effect(SlidesPresenter, makeSlidesPresenter);
}
