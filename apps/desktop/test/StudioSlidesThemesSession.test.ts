import { assert, describe, it } from "@effect/vitest";
import {
  extractSlidesDeckFromEnvelope,
  type StudioDocumentAssetRef,
  type StudioDocumentPatchRequest,
  studioDocumentSchemaVersion,
  studioMaxDocumentPatchOps,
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
  studioSlidesThemeNotReapplied,
} from "../src/renderer/lib/studioSlidesSession.ts";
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
