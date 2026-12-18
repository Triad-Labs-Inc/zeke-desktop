import { assert, describe, it } from "@effect/vitest";
import {
  extractSlidesDeckFromEnvelope,
  type StudioDocumentAssetRef,
  type StudioDocumentPatchRequest,
  studioDocumentSchemaVersion,
  studioMaxDocumentAssets,
  studioMaxDocumentPatchOps,
  studioMaxElementsPerSlide,
  studioMaxSlides,
  type StudioSlide,
  type StudioSlidesDeck,
} from "@zeke/shared";
import { studioSlideBuiltInThemes } from "@zeke/shared/studioSlidesThemes";
import { Effect } from "effect";
import { afterEach } from "vitest";
import { Studio } from "../src/main/studio/Studio.ts";
import type { SlidesSessionProblem } from "../src/renderer/lib/slidesSession.ts";
import {
  createStudioSlidesSession,
  makeStudioSlidesSave,
} from "../src/renderer/lib/studioSlidesSession.ts";
import {
  studioSlidesBackgroundNotReapplied,
  studioSlidesLayoutNotReapplied,
  studioSlidesThemeNotReapplied,
} from "../src/renderer/lib/studioSlidesReapplySlides.ts";
import { cleanupTempDirs } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness } from "./studioServiceTestHelpers.ts";
import {
  declaredAfter,
  makeRichDeck,
  refuseSlidesImages,
  savedAnswer,
} from "./studioSlidesFixtures.ts";

afterEach(() => {
  cleanupTempDirs();
});

const night = studioSlideBuiltInThemes.find((t) => t.id === "night")!.theme;
const paper = studioSlideBuiltInThemes.find((t) => t.id === "paper")!.theme;
const custom = "#ab1234";

/** The rich deck with a box in the theme's text colour and one in a colour of its own. */
const colouredDeck = (): StudioSlidesDeck => {
  const deck = makeRichDeck();
  return {
    ...deck,
    slides: deck.slides.map((slide, index) =>
      index === 0
        ? {
            ...slide,
            elements: [
              ...slide.elements,
              {
                id: "bound",
                kind: "shape",
                shape: "rect",
                x: 0,
                y: 0,
                width: 50,
                height: 50,
                fill: deck.theme.accent,
              },
              {
                id: "own",
                kind: "shape",
                shape: "rect",
                x: 60,
                y: 0,
                width: 50,
                height: 50,
                fill: custom,
              },
            ],
          }
        : slide,
    ),
  };
};

const fillOf = (deck: StudioSlidesDeck, id: string) => {
  const el = deck.slides[0]!.elements.find((candidate) => candidate.id === id);
  return el?.kind === "shape" ? el.fill : undefined;
};

const expectConflict = (problem: SlidesSessionProblem | null) => {
  if (problem?.kind !== "conflict") {
    throw new Error(`Expected a conflict, got ${problem?.kind ?? "none"}.`);
  }
  return problem;
};

/** A session that saves only when asked, recording each deck it saves. */
const openSession = (deck: StudioSlidesDeck) => {
  const saved: Array<StudioSlidesDeck> = [];
  let declared: ReadonlyArray<StudioDocumentAssetRef> = [];
  const session = createStudioSlidesSession({
    deck,
    assets: [],
    versionId: "v1",
    versionNumber: 1,
    canEdit: true,
    saveDelayMs: 60_000,
    save: async (sent, _base, changes) => {
      saved.push(sent);
      declared = declaredAfter(declared, changes);
      return savedAnswer(10 + saved.length, declared, `mine-${saved.length}`);
    },
    requestLatest: () => undefined,
    importImage: refuseSlidesImages,
  });
  return { session, saved };
};

describe("Studio slides themes in a session", () => {
  it.effect("changes theme as one undo step, keeping an object's own colour, and undoes it", () =>
    Effect.gen(function* () {
      const start = colouredDeck();
      const { session, saved } = openSession(start);
      assert.isNull(session.apply([{ type: "set_theme", theme: night }]));
      const changed = session.getSnapshot().deck;
      assert.deepStrictEqual(changed.theme, night);
      assert.strictEqual(fillOf(changed, "bound"), night.accent);
      assert.strictEqual(fillOf(changed, "own"), custom);

      session.undo();
      assert.strictEqual(session.getSnapshot().deck, start);
      assert.isFalse(session.getSnapshot().canUndo);
      session.redo();
      assert.strictEqual(session.getSnapshot().deck, changed);

      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.deepStrictEqual(saved.at(-1)!.theme, night);
    }),
  );

  it.effect("saves an undo made while the theme change is saving", () =>
    Effect.gen(function* () {
      const start = colouredDeck();
      const sent: Array<StudioSlidesDeck> = [];
      let finishFirst: (() => void) | null = null;
      const session = createStudioSlidesSession({
        deck: start,
        assets: [],
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        saveDelayMs: 60_000,
        save: (deck) => {
          sent.push(deck);
          const answer = savedAnswer(sent.length + 1, [], `mine-${sent.length}`);
          if (sent.length > 1) {
            return Promise.resolve(answer);
          }
          return new Promise((resolve) => {
            finishFirst = () => resolve(answer);
          });
        },
        requestLatest: () => undefined,
        importImage: refuseSlidesImages,
      });
      assert.isNull(session.apply([{ type: "set_theme", theme: night }]));
      const saving = session.whenSaved();
      assert.isTrue(session.getSnapshot().saving);
      session.undo();
      assert.strictEqual(session.getSnapshot().deck, start);
      finishFirst!();
      assert.isTrue(yield* Effect.promise(() => saving));
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.strictEqual(sent.length, 2);
      assert.deepStrictEqual(sent[1]!.theme, start.theme);
      assert.strictEqual(fillOf(sent[1]!, "bound"), start.theme.accent);
    }),
  );

  it("leaves out an unsaved theme change when an agent changed the theme meanwhile", () => {
    const start = colouredDeck();
    const { session } = openSession(start);
    assert.isNull(session.apply([{ type: "set_theme", theme: night }]));
    assert.isNull(session.apply([{ type: "set_notes", slideId: "slide-2", notes: "Mine" }]));
    const theirs: StudioSlidesDeck = { ...start, theme: paper };
    session.receiveVersion({ deck: theirs, assets: [], versionId: "a2", versionNumber: 2 });
    expectConflict(session.getSnapshot().problem).reapply?.();

    const after = session.getSnapshot();
    assert.deepStrictEqual(after.deck.theme, paper);
    assert.strictEqual(fillOf(after.deck, "bound"), start.theme.accent);
    assert.strictEqual(after.deck.slides[1]!.notes, "Mine");
    assert.strictEqual(after.notice?.message, studioSlidesThemeNotReapplied);
  });

  it("reapplies an unsaved theme change onto an agent's new slide when the theme is unchanged", () => {
    const start = colouredDeck();
    const { session } = openSession(start);
    assert.isNull(session.apply([{ type: "set_theme", theme: night }]));
    const agentSlide: StudioSlide = {
      id: "agent-slide",
      background: { color: start.theme.background },
      elements: [],
    };
    const theirs: StudioSlidesDeck = { ...start, slides: [...start.slides, agentSlide] };
    session.receiveVersion({ deck: theirs, assets: [], versionId: "a2", versionNumber: 2 });
    expectConflict(session.getSnapshot().problem).reapply?.();

    const after = session.getSnapshot();
    assert.deepStrictEqual(after.deck.theme, night);
    assert.deepStrictEqual(after.deck.slides.at(-1)!.background, { color: night.background });
    assert.isNull(after.notice);
    // The agent's slide came from another writer, so undo cannot take it away.
    assert.isFalse(after.canUndo);
  });

  it.effect("saves a theme change on a 100-slide deck in one patch that main takes", () =>
    Effect.gen(function* () {
      const base = makeRichDeck();
      const slides = Array.from({ length: studioMaxSlides }, (_, s) => ({
        id: `slide-${s}`,
        background: { color: base.theme.background },
        elements: Array.from({ length: 20 }, (_e, e) => ({
          id: `slide-${s}-box-${e}`,
          kind: "shape" as const,
          shape: "rect" as const,
          x: e * 10,
          y: 0,
          width: 10,
          height: 10,
          fill: e % 2 === 0 ? base.theme.accent : custom,
        })),
      }));
      const deck: StudioSlidesDeck = { ...base, slides };
      const studio = yield* Studio;
      const created = yield* studio.createDocument({
        kind: "slides",
        title: "Big deck",
        initialDocument: {
          schemaVersion: studioDocumentSchemaVersion,
          kind: "slides",
          docId: "big-deck",
          title: "Big deck",
          elements: [],
          assets: [],
          charts: [],
          metadata: {},
          body: { deck },
        },
      });
      if (!created.ok) {
        throw new Error(created.message);
      }
      const fileId = created.data.file.fileId;
      const patches: Array<StudioDocumentPatchRequest> = [];
      const session = createStudioSlidesSession({
        deck,
        assets: [],
        versionId: created.data.version.versionId,
        versionNumber: created.data.version.versionNumber,
        canEdit: true,
        saveDelayMs: 60_000,
        save: makeStudioSlidesSave(fileId, (request) => {
          patches.push(request);
          return Effect.runPromise(studio.patchDocument(request));
        }),
        requestLatest: () => undefined,
        importImage: refuseSlidesImages,
      });
      assert.isNull(session.apply([{ type: "set_theme", theme: night }]));
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.strictEqual(patches.length, 1);
      assert.isAtMost(patches[0]!.ops.length, studioMaxDocumentPatchOps);

      const read = yield* studio.readDocument({ fileId });
      if (!read.ok) {
        throw new Error(read.message);
      }
      const saved = extractSlidesDeckFromEnvelope(read.data.document)!;
      assert.deepStrictEqual(saved.theme, night);
      assert.strictEqual(saved.slides.length, studioMaxSlides);
      for (const slide of saved.slides) {
        assert.strictEqual(slide.background?.color, night.background);
        const fills = slide.elements.map((el) => (el.kind === "shape" ? el.fill : undefined));
        assert.strictEqual(fills[0], night.accent);
        assert.strictEqual(fills[1], custom);
      }
    }).pipe(Effect.provide(makeStudioHarness().layer)),
  );
});

/** The rich deck with more slides that show as many pictures as a document holds, each declared. */
const deckShowingAllPictures = (): {
  readonly deck: StudioSlidesDeck;
  readonly assets: ReadonlyArray<StudioDocumentAssetRef>;
} => {
  const base = makeRichDeck();
  const perSlide = 64;
  const slides: Array<StudioSlide> = Array.from(
    { length: studioMaxDocumentAssets / perSlide },
    (_s, s) => ({
      id: `pictures-${s}`,
      elements: Array.from({ length: perSlide }, (_e, i) => ({
        id: `photo-${s}-${i}`,
        kind: "image" as const,
        assetId: `asset-${s * perSlide + i}`,
        x: 0,
        y: 0,
        width: 10,
        height: 10,
      })),
    }),
  );
  return {
    deck: { ...base, slides: [...base.slides, ...slides] },
    assets: Array.from({ length: studioMaxDocumentAssets }, (_a, i) => ({
      assetId: `asset-${i}`,
      libraryFileId: `lib-asset-${i}`,
    })),
  };
};

describe("Studio slides layouts in a session, at the deck's limits", () => {
  it.effect(
    "adds an Image and text slide to a deck showing every picture it can, and saves it",
    () =>
      Effect.gen(function* () {
        const { deck, assets } = deckShowingAllPictures();
        let declared: ReadonlyArray<StudioDocumentAssetRef> = assets;
        const session = createStudioSlidesSession({
          deck,
          assets,
          versionId: "v1",
          versionNumber: 1,
          canEdit: true,
          saveDelayMs: 60_000,
          save: async (_sent, _base, changes) => {
            declared = declaredAfter(declared, changes);
            return savedAnswer(2, declared);
          },
          requestLatest: () => undefined,
          importImage: refuseSlidesImages,
        });
        // The picture box is a plain box until a picture is chosen, so it adds no picture.
        assert.isNull(
          session.apply([
            { type: "add_layout_slide", index: 1, slideId: "new-slide", layout: "imageAndText" },
          ]),
        );
        assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
        assert.strictEqual(declared.length, studioMaxDocumentAssets);
      }),
  );

  it("refuses a layout's boxes on a slide with no room, and a new slide in a full deck, as no edit", () => {
    const base = makeRichDeck();
    const crowded: StudioSlide = {
      id: "crowded",
      elements: Array.from({ length: studioMaxElementsPerSlide - 1 }, (_e, i) => ({
        id: `dot-${i}`,
        kind: "shape" as const,
        shape: "ellipse" as const,
        x: i,
        y: 0,
        width: 10,
        height: 10,
      })),
    };
    const filler = Array.from({ length: studioMaxSlides - base.slides.length - 1 }, (_s, s) => ({
      id: `filler-${s}`,
      elements: [],
    }));
    const full: StudioSlidesDeck = { ...base, slides: [...base.slides, crowded, ...filler] };
    const { session, saved } = openSession(full);

    const noRoom = session.apply([
      {
        type: "apply_layout",
        slideId: "crowded",
        layout: "twoColumns",
        roles: ["title", "body", "body2"],
        idPrefix: "p",
      },
    ]);
    assert.include(noRoom, `at most ${studioMaxElementsPerSlide} objects`);
    const noSlide = session.apply([
      { type: "add_layout_slide", index: 0, slideId: "one-more", layout: "blank" },
    ]);
    assert.include(noSlide, `at most ${studioMaxSlides} slides`);

    const after = session.getSnapshot();
    assert.strictEqual(after.deck, full);
    assert.isFalse(after.canUndo);
    assert.strictEqual(saved.length, 0);
  });
});

const slideOf = (deck: StudioSlidesDeck, id: string) =>
  deck.slides.find((slide) => slide.id === id)!;

/** The person gives slide 2 a body box and types in it, unsaved. */
const typeInNewBody = (start: StudioSlidesDeck) => {
  const opened = openSession(start);
  assert.isNull(
    opened.session.apply([
      {
        type: "apply_layout",
        slideId: "slide-2",
        layout: "titleAndBody",
        roles: ["body"],
        idPrefix: "mine",
      },
    ]),
  );
  assert.isNull(
    opened.session.apply([
      {
        type: "insert_text",
        slideId: "slide-2",
        elementId: "mine-body",
        at: { paragraph: 0, offset: 0 },
        text: "Typed",
      },
    ]),
  );
  return opened;
};

/** `deck` with an agent's text box at `place` on slide 2. */
const withAgentBox = (
  deck: StudioSlidesDeck,
  place: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  },
): StudioSlidesDeck => ({
  ...deck,
  slides: deck.slides.map((slide) =>
    slide.id === "slide-2"
      ? {
          ...slide,
          elements: [
            ...slide.elements,
            {
              id: "agent-box",
              kind: "text",
              ...place,
              paragraphs: [{ runs: [{ text: "Agent" }] }],
            },
          ],
        }
      : slide,
  ),
});

describe("Studio slides layout and background edits overtaken by another writer", () => {
  it("reapplies a layout change with the same boxes and the typing in them", () => {
    const start = colouredDeck();
    const { session } = typeInNewBody(start);
    // The agent added a small box away from the body's place meanwhile.
    const theirs = withAgentBox(start, { x: 900, y: 20, width: 200, height: 60 });
    session.receiveVersion({ deck: theirs, assets: [], versionId: "a2", versionNumber: 2 });
    expectConflict(session.getSnapshot().problem).reapply?.();

    const after = session.getSnapshot();
    const body = slideOf(after.deck, "slide-2").elements.find((el) => el.id === "mine-body");
    assert.deepStrictEqual(body?.kind === "text" ? body.paragraphs : null, [
      { runs: [{ text: "Typed" }], bullet: true },
    ]);
    assert.isTrue(slideOf(after.deck, "slide-2").elements.some((el) => el.id === "agent-box"));
    assert.isNull(after.notice);
  });

  it("leaves out a layout change whose box another writer has since placed, with the typing in it", () => {
    const start = colouredDeck();
    const { session } = typeInNewBody(start);
    // The agent put its own text box on the body's place meanwhile.
    const theirs = withAgentBox(start, { x: 80, y: 176, width: 1120, height: 480 });
    session.receiveVersion({ deck: theirs, assets: [], versionId: "a2", versionNumber: 2 });
    expectConflict(session.getSnapshot().problem).reapply?.();

    const after = session.getSnapshot();
    assert.deepStrictEqual(after.deck, theirs);
    assert.strictEqual(after.notice?.message, studioSlidesLayoutNotReapplied);
  });

  it("leaves out a layout change and the typing in its boxes, with a notice, when they cannot come back", () => {
    const start = colouredDeck();
    const { session, saved } = openSession(start);
    assert.isNull(
      session.apply([
        {
          type: "apply_layout",
          slideId: "slide-2",
          layout: "titleAndBody",
          roles: ["body"],
          idPrefix: "mine",
        },
      ]),
    );
    assert.isNull(
      session.apply([
        {
          type: "insert_text",
          slideId: "slide-2",
          elementId: "mine-body",
          at: { paragraph: 0, offset: 0 },
          text: "Typed",
        },
      ]),
    );
    // The agent filled the slide, so it has no room for the body box.
    const theirs: StudioSlidesDeck = {
      ...start,
      slides: start.slides.map((slide) =>
        slide.id === "slide-2"
          ? {
              ...slide,
              elements: [
                ...slide.elements,
                ...Array.from(
                  { length: studioMaxElementsPerSlide - slide.elements.length },
                  (_e, i) => ({
                    id: `agent-dot-${i}`,
                    kind: "shape" as const,
                    shape: "ellipse" as const,
                    x: i,
                    y: 0,
                    width: 10,
                    height: 10,
                  }),
                ),
              ],
            }
          : slide,
      ),
    };
    session.receiveVersion({ deck: theirs, assets: [], versionId: "a2", versionNumber: 2 });
    expectConflict(session.getSnapshot().problem).reapply?.();

    const after = session.getSnapshot();
    assert.deepStrictEqual(after.deck, theirs);
    assert.strictEqual(after.notice?.message, studioSlidesLayoutNotReapplied);
    assert.strictEqual(saved.length, 0);
  });

  it("keeps another writer's newer background over the person's unsaved one, with a notice", () => {
    const start = colouredDeck();
    const { session } = openSession(start);
    assert.isNull(
      session.apply([{ type: "set_background", slideId: "slide-2", color: "#123456" }]),
    );
    assert.isNull(session.apply([{ type: "set_notes", slideId: "slide-2", notes: "Mine" }]));
    const theirs: StudioSlidesDeck = {
      ...start,
      slides: start.slides.map((slide) =>
        slide.id === "slide-2" ? { ...slide, background: { color: "#abcdef" } } : slide,
      ),
    };
    session.receiveVersion({ deck: theirs, assets: [], versionId: "a2", versionNumber: 2 });
    expectConflict(session.getSnapshot().problem).reapply?.();

    const after = session.getSnapshot();
    assert.deepStrictEqual(slideOf(after.deck, "slide-2").background, { color: "#abcdef" });
    assert.strictEqual(slideOf(after.deck, "slide-2").notes, "Mine");
    assert.strictEqual(after.notice?.message, studioSlidesBackgroundNotReapplied);
  });

  it("reapplies a background change when another writer changed something else", () => {
    const start = colouredDeck();
    const { session } = openSession(start);
    assert.isNull(
      session.apply([{ type: "set_background", slideId: "slide-2", color: "#123456" }]),
    );
    const theirs: StudioSlidesDeck = {
      ...start,
      slides: start.slides.map((slide) =>
        slide.id === "slide-2" ? { ...slide, notes: "Agent" } : slide,
      ),
    };
    session.receiveVersion({ deck: theirs, assets: [], versionId: "a2", versionNumber: 2 });
    expectConflict(session.getSnapshot().problem).reapply?.();
    assert.deepStrictEqual(slideOf(session.getSnapshot().deck, "slide-2").background, {
      color: "#123456",
    });
    assert.isNull(session.getSnapshot().notice);
  });

  it("reapplies a background change whose slide only a left-out theme change recoloured", () => {
    const start = colouredDeck();
    const withBackground: StudioSlidesDeck = {
      ...start,
      slides: start.slides.map((slide) =>
        slide.id === "slide-2"
          ? { ...slide, background: { color: start.theme.background } }
          : slide,
      ),
    };
    const { session } = openSession(withBackground);
    assert.isNull(session.apply([{ type: "set_theme", theme: night }]));
    assert.isNull(
      session.apply([{ type: "set_background", slideId: "slide-2", color: "#123456" }]),
    );
    const theirs: StudioSlidesDeck = { ...withBackground, theme: paper };
    session.receiveVersion({ deck: theirs, assets: [], versionId: "a2", versionNumber: 2 });
    expectConflict(session.getSnapshot().problem).reapply?.();

    const after = session.getSnapshot();
    assert.deepStrictEqual(after.deck.theme, paper);
    assert.deepStrictEqual(slideOf(after.deck, "slide-2").background, { color: "#123456" });
    assert.strictEqual(after.notice?.message, studioSlidesThemeNotReapplied);
  });

  it("skips a background change on a slide another writer deleted, like any edit to that slide", () => {
    const start = colouredDeck();
    const { session } = openSession(start);
    assert.isNull(
      session.apply([{ type: "set_background", slideId: "slide-2", color: "#123456" }]),
    );
    assert.isNull(session.apply([{ type: "set_notes", slideId: "slide-1", notes: "Mine" }]));
    const theirs: StudioSlidesDeck = {
      ...start,
      slides: start.slides.filter((slide) => slide.id !== "slide-2"),
    };
    session.receiveVersion({ deck: theirs, assets: [], versionId: "a2", versionNumber: 2 });
    expectConflict(session.getSnapshot().problem).reapply?.();

    const after = session.getSnapshot();
    assert.isFalse(after.deck.slides.some((slide) => slide.id === "slide-2"));
    assert.strictEqual(slideOf(after.deck, "slide-1").notes, "Mine");
    assert.isNull(after.notice);
  });
});
