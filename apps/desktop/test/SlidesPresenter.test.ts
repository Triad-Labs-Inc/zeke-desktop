import { assert, describe, it } from "@effect/vitest";
import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import { Effect, Exit, Layer } from "effect";
import { decodeSlidesPresenterStart } from "../src/main/slidesPresenter/presenterRequests.ts";
import {
  type PresentationDisplay,
  type PresentationOpener,
  type PresentationRole,
  PresentationWindowFailed,
  PresentationWindows,
  PresenterDisplays,
  PresenterListener,
  SlidesPresenter,
  audienceSlideAt,
} from "../src/main/slidesPresenter/SlidesPresenter.ts";
import { AudienceWindowChannel } from "../src/audienceWindowIpc.ts";
import { PresenterWindowChannel } from "../src/presenterWindowIpc.ts";
import type { SlidesPresenterEnded, SlidesPresenterStart } from "../src/slidesPresenterIpc.ts";
import { makeViewerDeckV1, migrateV1Deck } from "./studioSlidesFixtures.ts";

const chart: StudioChartSpec = {
  id: "chart-revenue",
  kind: "column",
  title: "Revenue",
  categories: ["Q1", "Q2"],
  series: [{ id: "actual", name: "Actual", values: [1, 2] }],
};

const pictureUrl =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const show: SlidesPresenterStart = {
  title: "Q4 Review",
  deck: migrateV1Deck(makeViewerDeckV1(chart.id)),
  charts: [chart],
  resolvedAssets: {
    "asset-diagram": { dataUrl: pictureUrl, mimeType: "image/png" },
    "asset-unused": { dataUrl: pictureUrl, mimeType: "image/png" },
  },
  startIndex: 0,
};

/** The app window that starts each presentation, on the laptop's display. */
const opener = { gone: Effect.void, watching: 0 };
const fromLaptop: PresentationOpener = {
  displayId: 1,
  watchGone: (gone) =>
    Effect.sync(() => {
      opener.gone = gone;
      opener.watching += 1;
      return () => {
        opener.watching -= 1;
      };
    }),
};

const laptop: PresentationDisplay = { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 } };
const projector: PresentationDisplay = {
  id: 2,
  bounds: { x: 1512, y: 0, width: 1920, height: 1080 },
};

interface FakeWindow {
  readonly id: number;
  readonly role: PresentationRole;
  display: PresentationDisplay;
  open: boolean;
  readonly sent: Array<{ readonly channel: string; readonly payload: unknown }>;
  /** Closes it as a person would: Electron then reports it closed. */
  readonly closeByHand: Effect.Effect<void>;
}

/**
 * Presenter view without Electron: displays the test plugs and unplugs, and
 * windows that record what they were sent and whether they are open.
 */
const makePresenterWorld = (initialDisplays: ReadonlyArray<PresentationDisplay>) => {
  const world = {
    displays: [...initialDisplays],
    windows: [] as Array<FakeWindow>,
    offered: [] as Array<boolean>,
    ended: [] as Array<SlidesPresenterEnded>,
    failAudience: false,
  };
  let nextId = 10;
  const layer = SlidesPresenter.layer.pipe(
    Layer.provide([
      Layer.succeed(
        PresenterDisplays,
        PresenterDisplays.of({ all: Effect.sync(() => [...world.displays]) }),
      ),
      Layer.succeed(
        PresentationWindows,
        PresentationWindows.of({
          open: (role, display, closed) =>
            Effect.suspend(() => {
              if (role === "audience" && world.failAudience) {
                return Effect.fail(new PresentationWindowFailed({ message: "No window." }));
              }
              nextId += 1;
              const id = nextId;
              const window: FakeWindow = {
                id,
                role,
                display,
                open: true,
                sent: [],
                closeByHand: Effect.suspend(() => {
                  window.open = false;
                  return closed(id);
                }),
              };
              world.windows.push(window);
              return Effect.succeed({
                id,
                moveTo: (to: PresentationDisplay) =>
                  Effect.sync(() => {
                    window.display = to;
                  }),
                send: (channel: string, payload: unknown) =>
                  Effect.sync(() => {
                    window.sent.push({ channel, payload });
                  }),
                // Electron reports the close on its own, later, as `electronServices.ts` forks it.
                close: Effect.sync(() => {
                  window.open = false;
                  Effect.runFork(closed(id));
                }),
              });
            }),
        }),
      ),
      Layer.succeed(
        PresenterListener,
        PresenterListener.of({
          offeredChanged: (offered) => Effect.sync(() => void world.offered.push(offered)),
          ended: (ended) => Effect.sync(() => void world.ended.push(ended)),
        }),
      ),
    ]),
  );
  const windowFor = (role: PresentationRole) => {
    const found = world.windows.findLast((window) => window.role === role);
    if (found === undefined) {
      throw new Error(`No ${role} window opened.`);
    }
    return found;
  };
  const openWindows = () => world.windows.filter((window) => window.open);
  return { world, layer, windowFor, openWindows };
};

describe("SlidesPresenter", () => {
  it.effect("is offered only with a second display, and never opens a window with one", () => {
    const { world, layer, openWindows } = makePresenterWorld([laptop]);
    return Effect.gen(function* () {
      const presenter = yield* SlidesPresenter;
      assert.isFalse(yield* presenter.offered);
      const started = yield* Effect.exit(presenter.start(show, fromLaptop));
      assert.isTrue(Exit.isFailure(started));
      assert.lengthOf(openWindows(), 0);

      world.displays.push(projector);
      yield* presenter.displaysChanged;
      assert.isTrue(yield* presenter.offered);
      assert.deepStrictEqual(world.offered, [true]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("puts the presenter on the person's screen and the slides on the other", () => {
    const { layer, windowFor } = makePresenterWorld([projector, laptop]);
    return Effect.gen(function* () {
      const presenter = yield* SlidesPresenter;
      yield* presenter.start({ ...show, startIndex: 1 }, fromLaptop);
      const presenterWindow = windowFor("presenter");
      const audienceWindow = windowFor("audience");
      assert.strictEqual(presenterWindow.display.id, laptop.id);
      assert.strictEqual(audienceWindow.display.id, projector.id);

      // Swap screens trades the displays; only the presenter window may ask.
      yield* presenter.swapScreens(audienceWindow.id);
      assert.strictEqual(presenterWindow.display.id, laptop.id);
      yield* presenter.swapScreens(presenterWindow.id);
      assert.strictEqual(presenterWindow.display.id, projector.id);
      assert.strictEqual(audienceWindow.display.id, laptop.id);
    }).pipe(Effect.provide(layer));
  });

  it.effect("gives the presenter the notes and the audience only the slide on screen", () => {
    const { layer, windowFor } = makePresenterWorld([laptop, projector]);
    return Effect.gen(function* () {
      const presenter = yield* SlidesPresenter;
      yield* presenter.start({ ...show, startIndex: 1 }, fromLaptop);
      const presenterWindow = windowFor("presenter");
      const audienceWindow = windowFor("audience");

      const forPresenter = yield* presenter.loadPresenter(presenterWindow.id);
      assert.strictEqual(forPresenter.index, 1);
      assert.strictEqual(forPresenter.deck.slides[1]?.notes, "Speaker note for slide two.");

      const forAudience = yield* presenter.loadAudience(audienceWindow.id);
      assert.strictEqual(forAudience.slide.id, show.deck.slides[1]?.id);
      assert.isFalse("notes" in forAudience.slide);
      assert.notInclude(JSON.stringify(forAudience), "Speaker note");
      // Only the pictures this slide draws.
      assert.deepStrictEqual(Object.keys(forAudience.resolvedAssets), ["asset-diagram"]);

      // Each window reads only its own part.
      assert.isTrue(Exit.isFailure(yield* Effect.exit(presenter.loadPresenter(audienceWindow.id))));
      assert.isTrue(Exit.isFailure(yield* Effect.exit(presenter.loadAudience(presenterWindow.id))));
      assert.isTrue(Exit.isFailure(yield* Effect.exit(presenter.loadPresenter(999))));

      // Moving on tells each window; the audience is never sent notes.
      yield* presenter.step(audienceWindow.id, 1);
      assert.deepStrictEqual(presenterWindow.sent, [
        { channel: PresenterWindowChannel.slideChanged, payload: 2 },
      ]);
      assert.deepStrictEqual(audienceWindow.sent, [
        { channel: AudienceWindowChannel.slideChanged, payload: audienceSlideAt(show, 2) },
      ]);
      assert.notInclude(JSON.stringify(audienceWindow.sent), "Speaker note");
    }).pipe(Effect.provide(layer));
  });

  it.effect("moves between slides within the deck from either window", () => {
    const { layer, windowFor } = makePresenterWorld([laptop, projector]);
    return Effect.gen(function* () {
      const presenter = yield* SlidesPresenter;
      yield* presenter.start(show, fromLaptop);
      const presenterWindow = windowFor("presenter");
      const audienceWindow = windowFor("audience");
      const index = () =>
        presenter.loadPresenter(presenterWindow.id).pipe(Effect.map((loaded) => loaded.index));

      yield* presenter.step(presenterWindow.id, -1);
      assert.strictEqual(yield* index(), 0);
      yield* presenter.jump(audienceWindow.id, "last");
      assert.strictEqual(yield* index(), show.deck.slides.length - 1);
      yield* presenter.jump(presenterWindow.id, "first");
      assert.strictEqual(yield* index(), 0);
      yield* presenter.jump(999, "last");
      assert.strictEqual(yield* index(), 0);
      yield* presenter.jump(presenterWindow.id, "last");
      yield* presenter.step(audienceWindow.id, 1);
      assert.strictEqual(yield* index(), show.deck.slides.length - 1);
      yield* presenter.step(999, -1);
      assert.strictEqual(yield* index(), show.deck.slides.length - 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("ends when either window closes, closing the other and saying where", () => {
    const { world, layer, windowFor, openWindows } = makePresenterWorld([laptop, projector]);
    return Effect.gen(function* () {
      const presenter = yield* SlidesPresenter;
      yield* presenter.start(show, fromLaptop);
      yield* presenter.step(windowFor("presenter").id, 1);
      yield* windowFor("audience").closeByHand;
      assert.lengthOf(openWindows(), 0);
      assert.deepStrictEqual(world.ended, [
        { presentationId: 1, slideId: show.deck.slides[1]!.id, index: 1 },
      ]);

      yield* presenter.start(show, fromLaptop);
      yield* windowFor("presenter").closeByHand;
      assert.lengthOf(openWindows(), 0);
      assert.lengthOf(world.ended, 2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("ends when a display it uses is unplugged, and stops offering presenter view", () => {
    const { world, layer, openWindows } = makePresenterWorld([laptop, projector]);
    return Effect.gen(function* () {
      const presenter = yield* SlidesPresenter;
      yield* presenter.start(show, fromLaptop);
      world.displays = [laptop];
      yield* presenter.displaysChanged;
      assert.lengthOf(openWindows(), 0);
      assert.lengthOf(world.ended, 1);
      assert.deepStrictEqual(world.offered, [false]);
      assert.isFalse(yield* presenter.offered);
    }).pipe(Effect.provide(layer));
  });

  it.effect("ends at the app's quit and when the deck asks, and only once", () => {
    const { world, layer, windowFor, openWindows } = makePresenterWorld([laptop, projector]);
    return Effect.gen(function* () {
      const presenter = yield* SlidesPresenter;
      yield* presenter.start(show, fromLaptop);
      yield* presenter.endAny;
      assert.lengthOf(openWindows(), 0);
      yield* presenter.endAny;
      assert.lengthOf(world.ended, 1);

      // Escape or End in a presentation window.
      yield* presenter.start(show, fromLaptop);
      yield* presenter.endFrom(windowFor("audience").id);
      assert.lengthOf(openWindows(), 0);
      assert.lengthOf(world.ended, 2);

      // Starting again ends the presentation already running.
      yield* presenter.start(show, fromLaptop);
      yield* presenter.start(show, fromLaptop);
      assert.lengthOf(openWindows(), 2);
      assert.lengthOf(world.ended, 3);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "ends when the app window that started it goes away, and names each presentation",
    () => {
      const { world, layer, openWindows } = makePresenterWorld([laptop, projector]);
      return Effect.gen(function* () {
        const presenter = yield* SlidesPresenter;
        // Earlier tests leave their presentations running in their own worlds.
        opener.watching = 0;
        const first = yield* presenter.start(show, fromLaptop);
        assert.strictEqual(opener.watching, 1);
        // The app window closing, as Electron reports it.
        yield* opener.gone;
        assert.lengthOf(openWindows(), 0);
        assert.strictEqual(opener.watching, 0);
        assert.strictEqual(world.ended[0]?.presentationId, first);

        const second = yield* presenter.start(show, fromLaptop);
        assert.notStrictEqual(second, first);
        // A late request to end the first presentation leaves the second running.
        yield* presenter.end(first);
        assert.lengthOf(openWindows(), 2);
        yield* presenter.end(second);
        assert.strictEqual(opener.watching, 0);
        assert.deepStrictEqual(
          world.ended.map((ended) => ended.presentationId),
          [first, second],
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("ends at once when the app window went away before it started", () => {
    const { world, layer, openWindows } = makePresenterWorld([laptop, projector]);
    // As the Electron opener does for a window already destroyed.
    const goneOpener: PresentationOpener = {
      displayId: laptop.id,
      watchGone: (gone) =>
        Effect.sync(() => {
          Effect.runFork(gone);
          return () => undefined;
        }),
    };
    return Effect.gen(function* () {
      const presenter = yield* SlidesPresenter;
      const id = yield* presenter.start(show, goneOpener);
      // The end waits for the start to let go of the presenter, then runs.
      for (let turn = 0; turn < 10 && openWindows().length > 0; turn += 1) {
        yield* Effect.yieldNow;
      }
      assert.lengthOf(openWindows(), 0);
      assert.strictEqual(world.ended[0]?.presentationId, id);
    }).pipe(Effect.provide(layer));
  });

  it.effect("leaves no window open when the audience window cannot open", () => {
    const { world, layer, openWindows } = makePresenterWorld([laptop, projector]);
    world.failAudience = true;
    return Effect.gen(function* () {
      const presenter = yield* SlidesPresenter;
      const started = yield* Effect.exit(presenter.start(show, fromLaptop));
      assert.isTrue(Exit.isFailure(started));
      assert.lengthOf(openWindows(), 0);
    }).pipe(Effect.provide(layer));
  });
});

describe("decodeSlidesPresenterStart", () => {
  it("takes a valid deck with its charts and pictures", () => {
    const decoded = decodeSlidesPresenterStart(JSON.parse(JSON.stringify(show)));
    assert.strictEqual(decoded?.deck.slides.length, show.deck.slides.length);
    assert.strictEqual(decoded?.title, "Q4 Review");
  });

  it("refuses anything else whole", () => {
    for (const bad of [
      null,
      { ...show, deck: { ...show.deck, slides: [] } },
      { ...show, startIndex: 0.5 },
      { ...show, title: 42 },
      { ...show, charts: [{ id: "x" }] },
      {
        ...show,
        resolvedAssets: { a: { dataUrl: "https://example.com/a.png", mimeType: "image/png" } },
      },
    ]) {
      assert.isNull(decodeSlidesPresenterStart(bad));
    }
  });
});
