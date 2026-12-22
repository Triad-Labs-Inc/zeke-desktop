import { assert, describe, it } from "@effect/vitest";
import {
  collectReferencedSlideAssetIds,
  extractSlidesDeckFromEnvelope,
  type StudioDocumentAssetRef,
  studioDocumentSchemaVersion,
  studioMaxDocumentAssets,
  studioMaxDocumentPatchOps,
  studioMaxSlideImageBytes,
  studioSlideImageRefusals,
  type StudioSlidesDeck,
  type StudioSlideTableElement,
} from "@zeke/shared";
import { newStudioSlideChart } from "@zeke/shared/studioSlidesCharts";
import { Effect } from "effect";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { Studio, type StudioService } from "../src/main/studio/Studio.ts";
import {
  createStudioSlidesSession,
  makeStudioSlidesSave,
  type StudioSlidesImportImage,
  type StudioSlidesSave,
  type StudioSlidesSaveAnswer,
  type StudioSlidesSession,
  studioSlidesTableEditsNotReapplied,
  studioSlidesUndoLimit,
} from "../src/renderer/lib/studioSlidesSession.ts";
import type { SlidesSessionProblem } from "../src/renderer/lib/slidesSession.ts";
import { studioMaxAssetOpsPerSave } from "../src/renderer/lib/studioSlidesAssetChoice.ts";
import {
  keptTakenPreviews,
  keptUnusedAssets,
  type StudioSlidesAssetChanges,
} from "../src/renderer/lib/studioSlidesSessionAssets.ts";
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

const withPhoto = (deck: StudioSlidesDeck, assetId: string): StudioSlidesDeck => ({
  ...deck,
  slides: deck.slides.map((slide, index) =>
    index === 0
      ? {
          ...slide,
          elements: [
            ...slide.elements,
            { id: "photo", kind: "image", assetId, x: 10, y: 10, width: 100, height: 100 },
          ],
        }
      : slide,
  ),
});

const tinyPng = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    "base64",
  ),
);

interface Opened {
  readonly session: StudioSlidesSession;
  readonly fileId: string;
  /** Delivers the latest saved version to the session, as the Studio preview does. */
  readonly deliverLatest: () => Promise<void>;
  readonly latestDeck: () => Promise<StudioSlidesDeck>;
  readonly agentEdit: (edit: (deck: StudioSlidesDeck) => StudioSlidesDeck) => Promise<void>;
  readonly requestLatestCalls: () => number;
}

const openDeck = (studio: StudioService, saveDelayMs = 0) =>
  Effect.gen(function* () {
    const created = yield* studio.createDocument({
      kind: "slides",
      title: "Session deck",
      initialDocument: {
        schemaVersion: studioDocumentSchemaVersion,
        kind: "slides",
        docId: "session-deck",
        title: "Session deck",
        elements: [],
        assets: [],
        charts: [],
        metadata: {},
        body: { deck: makeRichDeck() },
      },
    });
    if (!created.ok) {
      return yield* Effect.die(new Error(created.message));
    }
    const fileId = created.data.file.fileId;
    const readLatest = async () => {
      const answer = await Effect.runPromise(studio.readDocument({ fileId }));
      if (!answer.ok) {
        throw new Error(answer.message);
      }
      const deck = extractSlidesDeckFromEnvelope(answer.data.document);
      if (deck === null) {
        throw new Error("No deck.");
      }
      return { deck, assets: answer.data.document.assets, version: answer.data.version };
    };
    let requestLatestCalls = 0;
    let session: StudioSlidesSession | null = null;
    const deliverLatest = async () => {
      const { deck, assets, version } = await readLatest();
      session?.receiveVersion({
        deck,
        assets,
        versionId: version.versionId,
        versionNumber: version.versionNumber,
      });
    };
    session = createStudioSlidesSession({
      deck: makeRichDeck(),
      assets: [],
      versionId: created.data.version.versionId,
      versionNumber: created.data.version.versionNumber,
      canEdit: true,
      saveDelayMs,
      save: makeStudioSlidesSave(fileId, (request) =>
        Effect.runPromise(studio.patchDocument(request)),
      ),
      requestLatest: () => {
        requestLatestCalls += 1;
        void deliverLatest();
      },
      importImage: (request) => Effect.runPromise(studio.importSlidesImage(request)),
    });
    const opened: Opened = {
      session,
      fileId,
      deliverLatest,
      latestDeck: async () => (await readLatest()).deck,
      agentEdit: async (edit) => {
        const { deck, version } = await readLatest();
        const answer = await Effect.runPromise(
          studio.patchDocument({
            fileId,
            expectedBaseVersionId: version.versionId,
            ops: [{ op: "replace_body", body: { deck: edit(deck) } }],
          }),
        );
        if (!answer.ok) {
          throw new Error(answer.message);
        }
      },
      requestLatestCalls: () => requestLatestCalls,
    };
    return opened;
  });

/** A deck whose added slides show `count` pictures, each its own, as declared assets. */
const deckShowing = (count: number) => {
  const base = makeRichDeck();
  const slides = Array.from({ length: Math.ceil(count / 64) }, (_slide, s) => ({
    id: `pictures-${s}`,
    elements: Array.from({ length: Math.min(64, count - s * 64) }, (_, i) => ({
      id: `photo-${s}-${i}`,
      kind: "image" as const,
      assetId: `asset-${s * 64 + i}`,
      x: 0,
      y: 0,
      width: 10,
      height: 10,
    })),
  }));
  return {
    deck: { ...base, slides: [...base.slides, ...slides] },
    assets: slides.flatMap((slide) =>
      slide.elements.map((el) => ({ assetId: el.assetId, libraryFileId: `lib-${el.assetId}` })),
    ),
  };
};

/**
 * Saves as main applies a patch: a document holds at most
 * `studioMaxDocumentAssets`, a patch holds at most `studioMaxDocumentPatchOps`
 * operations, its deck shows only pictures it declares, each id is removed at
 * most once and only while declared, a picture whose library file was
 * deleted can be declared only while the deck shows it, and one the base
 * version declared is dropped once the deck no longer shows it. Every
 * picture's library file here is `lib-<assetId>`, so matching by id stands
 * in for main's check that the base declared the same library file.
 */
const mainLikeSave = (
  declaredAtOpen: ReadonlyArray<string>,
  deletedFiles: ReadonlySet<string> = new Set(),
) => {
  const state = {
    declared: new Set(declaredAtOpen),
    deck: null as StudioSlidesDeck | null,
    version: 1,
    refused: 0,
  };
  const save: StudioSlidesSave = async (deck, _base, assets) => {
    const next = new Set(state.declared);
    for (const id of assets.remove) next.delete(id);
    for (const asset of assets.declare) next.add(asset.assetId);
    const shown = collectReferencedSlideAssetIds(deck);
    const undeclared = [...shown].some((id) => !next.has(id));
    const removesUndeclared = assets.remove.some((id) => !state.declared.has(id));
    const removedTwice = new Set(assets.remove).size < assets.remove.length;
    const deleted = assets.declare.some(
      (asset) =>
        deletedFiles.has(asset.assetId) &&
        !shown.has(asset.assetId) &&
        !state.declared.has(asset.assetId),
    );
    const tooManyOps = assets.remove.length + assets.declare.length + 1 > studioMaxDocumentPatchOps;
    if (
      next.size > studioMaxDocumentAssets ||
      undeclared ||
      removesUndeclared ||
      removedTwice ||
      deleted ||
      tooManyOps
    ) {
      state.refused += 1;
      return { ok: false, conflict: false, message: "Refused." };
    }
    for (const id of next) {
      if (deletedFiles.has(id) && !shown.has(id) && state.declared.has(id)) next.delete(id);
    }
    state.declared = next;
    state.deck = deck;
    state.version += 1;
    return {
      ok: true,
      versionId: `v${state.version}`,
      versionNumber: state.version,
      assets: [...next].map((assetId) => ({ assetId, libraryFileId: `lib-${assetId}` })),
    };
  };
  return { state, save };
};

/** Takes every picture into a pretend library. */
const takeIntoLibrary = (): StudioSlidesImportImage => {
  let imports = 0;
  return () => {
    imports += 1;
    return Promise.resolve({
      ok: true,
      data: { libraryFileId: `lib-new-${imports}`, mimeType: "image/png", size: null },
    });
  };
};

const pngFile = () => new File([tinyPng], "p.png", { type: "image/png" });

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const expectConflict = (problem: SlidesSessionProblem | null) => {
  if (problem?.kind !== "conflict") {
    throw new Error(`Expected a conflict, got ${problem?.kind ?? "none"}.`);
  }
  return problem;
};

const withStudio = <A>(body: (studio: StudioService) => Effect.Effect<A>) =>
  Effect.gen(function* () {
    const harness = makeStudioHarness();
    return yield* Effect.gen(function* () {
      const studio = yield* Studio;
      return yield* body(studio);
    }).pipe(Effect.provide(harness.layer));
  });

const retitleSlide2 = (deck: StudioSlidesDeck, title: string): StudioSlidesDeck => ({
  ...deck,
  slides: deck.slides.map((slide) => (slide.id === "slide-2" ? { ...slide, title } : slide)),
});

/** The rich deck with a table of regions on its second slide. */
const makeTableDeck = (): StudioSlidesDeck => {
  const deck = makeRichDeck();
  const table: StudioSlideTableElement = {
    id: "s2-table",
    kind: "table",
    x: 48,
    y: 80,
    width: 540,
    height: 300,
    rows: [
      ["Region", "Q3", "Q4"],
      ["North America", "$110M", "$142M"],
      ["Europe", "$64M", "$78M"],
    ],
  };
  return {
    ...deck,
    slides: deck.slides.map((slide) =>
      slide.id === "slide-2" ? { ...slide, elements: [...slide.elements, table] } : slide,
    ),
  };
};

const regionTable = (deck: StudioSlidesDeck): StudioSlideTableElement => {
  const el = deck.slides[1]!.elements.find((candidate) => candidate.id === "s2-table");
  if (el?.kind !== "table") throw new Error("No table.");
  return el;
};

const withRegionRows = (
  deck: StudioSlidesDeck,
  rows: (rows: ReadonlyArray<ReadonlyArray<string>>) => ReadonlyArray<ReadonlyArray<string>>,
): StudioSlidesDeck => ({
  ...deck,
  slides: deck.slides.map((slide) =>
    slide.id === "slide-2"
      ? {
          ...slide,
          elements: slide.elements.map((el) =>
            el.kind === "table" ? { ...el, rows: rows(el.rows) } : el,
          ),
        }
      : slide,
  ),
});

/** The rows of the table on the slide copied as "copy". */
const copyRows = (deck: StudioSlidesDeck) => {
  const copy = deck.slides.find((slide) => slide.id === "copy")!;
  const el = copy.elements.find((candidate) => candidate.kind === "table");
  if (el?.kind !== "table") throw new Error("No copied table.");
  return el.rows;
};

/** A session on the rich deck whose saves always succeed, and wait a minute to start. */
const openUnsavedSession = () => {
  const saved: Array<StudioSlidesDeck> = [];
  let declared: ReadonlyArray<StudioDocumentAssetRef> = [];
  const session = createStudioSlidesSession({
    deck: makeTableDeck(),
    assets: [],
    versionId: "v1",
    versionNumber: 1,
    canEdit: true,
    saveDelayMs: 60_000,
    save: async (deck, _base, changes) => {
      saved.push(deck);
      declared = declaredAfter(declared, changes);
      return savedAnswer(10 + saved.length, declared, `mine-${saved.length}`);
    },
    requestLatest: () => undefined,
    importImage: takeIntoLibrary(),
  });
  return { session, saved };
};

describe("Studio slides session", () => {
  it.effect("saves edits on its own, one at a time, each on the version it was made on", () =>
    withStudio((studio) =>
      Effect.gen(function* () {
        const { session, latestDeck } = yield* openDeck(studio);
        assert.isNull(session.apply([{ type: "set_notes", slideId: "slide-1", notes: "First" }]));
        assert.isNull(session.apply([{ type: "remove_slide", slideId: "slide-2" }]));
        assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
        const saved = yield* Effect.promise(() => latestDeck());
        assert.strictEqual(saved.slides.length, 1);
        assert.strictEqual(saved.slides[0]!.notes, "First");
        assert.deepStrictEqual(session.getSnapshot().deck, saved);
        assert.isFalse(session.getSnapshot().saving);
        assert.isNull(session.getSnapshot().problem);
      }),
    ),
  );

  it.effect("takes an agent's version as it arrives when nothing is unsaved, and clears undo", () =>
    withStudio((studio) =>
      Effect.gen(function* () {
        const { session, agentEdit, deliverLatest } = yield* openDeck(studio);
        session.apply([{ type: "set_notes", slideId: "slide-1", notes: "Mine" }]);
        yield* Effect.promise(() => session.whenSaved());
        assert.isTrue(session.getSnapshot().canUndo);

        yield* Effect.promise(() => agentEdit((deck) => retitleSlide2(deck, "From the agent")));
        yield* Effect.promise(() => deliverLatest());
        const snapshot = session.getSnapshot();
        assert.strictEqual(snapshot.deck.slides[1]!.title, "From the agent");
        assert.strictEqual(snapshot.deck.slides[0]!.notes, "Mine");
        assert.isFalse(snapshot.canUndo, "undo never reaches back past the agent's edit");
        assert.isNull(snapshot.problem);
      }),
    ),
  );

  it.effect("keeps an unsaved change when an agent saves first, then reapplies it on top", () =>
    withStudio((studio) =>
      Effect.gen(function* () {
        const { session, agentEdit, deliverLatest, latestDeck, requestLatestCalls } =
          yield* openDeck(studio);
        yield* Effect.promise(() => agentEdit((deck) => retitleSlide2(deck, "Agent title")));
        session.apply([{ type: "set_notes", slideId: "slide-1", notes: "Unsaved" }]);
        assert.isFalse(yield* Effect.promise(() => session.whenSaved()));
        // The conflict asked for the latest version; have it arrive before choosing.
        yield* Effect.promise(() => deliverLatest());

        const conflicted = session.getSnapshot();
        const problem = expectConflict(conflicted.problem);
        const reapply = problem.reapply;
        assert.isNotNull(reapply);
        assert.strictEqual(conflicted.deck.slides[0]!.notes, "Unsaved", "the change is kept");
        assert.isFalse(conflicted.canUndo);
        assert.isAtLeast(requestLatestCalls(), 1);

        reapply();
        assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
        const saved = yield* Effect.promise(() => latestDeck());
        assert.strictEqual(saved.slides[0]!.notes, "Unsaved");
        assert.strictEqual(saved.slides[1]!.title, "Agent title");
        assert.isNull(session.getSnapshot().problem);
        assert.isFalse(session.getSnapshot().canUndo);
      }),
    ),
  );

  it.effect("reload drops the unsaved change and shows the agent's version", () =>
    withStudio((studio) =>
      Effect.gen(function* () {
        // A long save delay keeps the change unsaved while the agent saves.
        const { session, agentEdit, deliverLatest } = yield* openDeck(studio, 60_000);
        session.apply([{ type: "set_notes", slideId: "slide-1", notes: "Typing" }]);
        // The agent's version arrives while the change is still waiting to save.
        yield* Effect.promise(() => agentEdit((deck) => retitleSlide2(deck, "Agent again")));
        yield* Effect.promise(() => deliverLatest());
        const problem = session.getSnapshot().problem;
        assert.strictEqual(problem?.kind, "conflict");
        assert.strictEqual(session.getSnapshot().deck.slides[0]!.notes, "Typing");

        if (problem?.kind === "conflict") {
          problem.reload();
        }
        const snapshot = session.getSnapshot();
        assert.isNull(snapshot.problem);
        assert.strictEqual(snapshot.deck.slides[1]!.title, "Agent again");
        assert.strictEqual(snapshot.deck.slides[0]!.notes, "Rich text notes.");
      }),
    ),
  );

  it.effect("cannot reapply an unsaved undo onto a newer version", () =>
    withStudio((studio) =>
      Effect.gen(function* () {
        const { session, agentEdit, deliverLatest } = yield* openDeck(studio, 60_000);
        session.apply([{ type: "set_notes", slideId: "slide-1", notes: "One" }]);
        yield* Effect.promise(() => session.whenSaved());
        session.undo();
        yield* Effect.promise(() => agentEdit((deck) => retitleSlide2(deck, "Agent")));
        yield* Effect.promise(() => deliverLatest());
        const problem = session.getSnapshot().problem;
        assert.isTrue(problem?.kind === "conflict" && problem.reapply === null);
      }),
    ),
  );

  it.effect("undoes and redoes, merges quick edits with the same key, and caps history", () =>
    withStudio((studio) =>
      Effect.gen(function* () {
        const { session, latestDeck } = yield* openDeck(studio);
        session.apply([{ type: "set_notes", slideId: "slide-1", notes: "a" }], {
          mergeKey: "notes",
        });
        session.apply([{ type: "set_notes", slideId: "slide-1", notes: "ab" }], {
          mergeKey: "notes",
        });
        session.undo();
        assert.strictEqual(
          session.getSnapshot().deck.slides[0]!.notes,
          "Rich text notes.",
          "one step for the burst",
        );
        session.redo();
        assert.strictEqual(session.getSnapshot().deck.slides[0]!.notes, "ab");
        yield* Effect.promise(() => session.whenSaved());
        assert.strictEqual((yield* Effect.promise(() => latestDeck())).slides[0]!.notes, "ab");

        for (let i = 0; i < studioSlidesUndoLimit + 20; i += 1) {
          session.apply([{ type: "set_notes", slideId: "slide-1", notes: `n${i}` }]);
        }
        let undone = 0;
        while (session.getSnapshot().canUndo) {
          session.undo();
          undone += 1;
        }
        assert.strictEqual(undone, studioSlidesUndoLimit);
        yield* Effect.promise(() => session.whenSaved());
      }),
    ),
  );

  it.effect("ignores its own saved versions when the host shows them", () =>
    withStudio((studio) =>
      Effect.gen(function* () {
        const { session, deliverLatest } = yield* openDeck(studio);
        session.apply([{ type: "set_notes", slideId: "slide-1", notes: "Mine" }]);
        yield* Effect.promise(() => session.whenSaved());
        yield* Effect.promise(() => deliverLatest());
        assert.isTrue(session.getSnapshot().canUndo);
        assert.isNull(session.getSnapshot().problem);
      }),
    ),
  );

  it.effect("refuses edits on a read-only deck", () =>
    Effect.sync(() => {
      const session = createStudioSlidesSession({
        deck: makeRichDeck(),
        assets: [],
        versionId: "v1",
        versionNumber: 1,
        canEdit: false,
        save: () => Promise.reject(new Error("never saves")),
        requestLatest: () => undefined,
        importImage: refuseSlidesImages,
      });
      assert.strictEqual(
        session.apply([{ type: "remove_slide", slideId: "slide-2" }]),
        "This deck is read-only.",
      );
      assert.isFalse(session.getSnapshot().canEdit);
    }),
  );

  it.effect("waits for a save tried again after one failed, and answers how that one went", () =>
    Effect.gen(function* () {
      const saves: Array<(answer: StudioSlidesSaveAnswer) => void> = [];
      const session = createStudioSlidesSession({
        deck: makeRichDeck(),
        assets: [],
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        saveDelayMs: 0,
        save: () =>
          new Promise((resolve) => {
            saves.push(resolve);
          }),
        requestLatest: () => undefined,
        importImage: refuseSlidesImages,
      });
      session.apply([{ type: "set_notes", slideId: "slide-2", notes: "First" }]);
      yield* Effect.promise(settle);
      saves[0]!({ ok: false, conflict: false, message: "The disk is full." });
      yield* Effect.promise(settle);
      let answered: boolean | null = null;
      void session.whenSaved().then((saved) => (answered = saved));
      yield* Effect.promise(settle);
      assert.strictEqual(saves.length, 2);
      assert.isNull(answered);
      saves[1]!(savedAnswer(2, []));
      yield* Effect.promise(settle);
      assert.isTrue(answered);
    }),
  );

  it.effect("judges a version that arrived mid-save before saving the next edit", () =>
    Effect.gen(function* () {
      const deck = makeRichDeck();
      const saves: Array<(answer: StudioSlidesSaveAnswer) => void> = [];
      const session = createStudioSlidesSession({
        deck,
        assets: [],
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        saveDelayMs: 0,
        save: () =>
          new Promise((resolve) => {
            saves.push(resolve);
          }),
        requestLatest: () => undefined,
        importImage: refuseSlidesImages,
      });
      session.apply([{ type: "set_notes", slideId: "slide-2", notes: "First" }]);
      yield* Effect.promise(settle);
      assert.strictEqual(saves.length, 1);
      session.apply([{ type: "set_notes", slideId: "slide-2", notes: "Second" }]);
      // An agent saves v3 while our v2 is on its way.
      session.receiveVersion({ deck, assets: [], versionId: "agent-v3", versionNumber: 3 });
      saves[0]!(savedAnswer(2, []));
      yield* Effect.promise(settle);
      // The second edit is not saved over the agent's version; the person chooses.
      assert.strictEqual(saves.length, 1);
      assert.strictEqual(session.getSnapshot().problem?.kind, "conflict");
    }),
  );

  it.effect("ignores late clicks on a cleared or older conflict's banner", () =>
    Effect.gen(function* () {
      const deck = makeRichDeck();
      let requests = 0;
      let saves = 0;
      const session = createStudioSlidesSession({
        deck,
        assets: [],
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        saveDelayMs: 0,
        save: async () => {
          saves += 1;
          return { ok: false, conflict: true, message: "Moved.", latestVersionNumber: 2 };
        },
        requestLatest: () => {
          requests += 1;
        },
        importImage: refuseSlidesImages,
      });
      session.apply([{ type: "set_notes", slideId: "slide-2", notes: "Mine" }]);
      yield* Effect.promise(settle);
      const stale = expectConflict(session.getSnapshot().problem);
      const staleReapply = stale.reapply;
      assert.isNotNull(staleReapply);
      session.receiveVersion({ deck, assets: [], versionId: "agent-v2", versionNumber: 2 });
      stale.reload();
      assert.isNull(session.getSnapshot().problem);

      // With no conflict, late clicks on the old banner do nothing.
      const requestsBefore = requests;
      staleReapply();
      stale.reload();
      assert.strictEqual(requests, requestsBefore);

      // A newer conflict over an undone edit cannot be reapplied, and the old
      // banner's Reapply must not do it anyway, dropping the undo.
      session.apply([{ type: "set_notes", slideId: "slide-2", notes: "Later" }]);
      session.undo();
      const agentDeck = { ...deck, slides: deck.slides.slice(0, 1) };
      session.receiveVersion({
        deck: agentDeck,
        assets: [],
        versionId: "agent-v3",
        versionNumber: 3,
      });
      const newer = expectConflict(session.getSnapshot().problem);
      assert.isNull(newer.reapply);
      const savesBefore = saves;
      staleReapply();
      stale.reload();
      yield* Effect.promise(settle);
      assert.strictEqual(session.getSnapshot().problem, newer);
      assert.strictEqual(session.getSnapshot().deck.slides.length, deck.slides.length);
      assert.strictEqual(saves, savesBefore);
    }),
  );

  it.effect("takes a picture into the library and declares it with the save that shows it", () =>
    withStudio((studio) =>
      Effect.gen(function* () {
        const { session, fileId, agentEdit, deliverLatest } = yield* openDeck(studio);
        const picture = new File([tinyPng], "offsite.png", { type: "image/png" });
        const taken = yield* Effect.promise(() => session.addImage(picture, { adds: 1 }));
        assert.isTrue(taken.ok);
        if (!taken.ok) return;
        assert.deepStrictEqual(taken.size, { width: 1, height: 1 });
        // Made from the bytes the window holds; Studio does not send them back.
        assert.strictEqual(
          session.getSnapshot().addedImages[taken.assetId]?.dataUrl,
          `data:image/png;base64,${Buffer.from(tinyPng).toString("base64")}`,
        );
        // Taking a picture is no edit: nothing to undo yet.
        assert.isFalse(session.getSnapshot().canUndo);

        // An agent saves first, so the picture's edit is reapplied on top and still declared.
        yield* Effect.promise(() => agentEdit((deck) => retitleSlide2(deck, "From the agent")));
        assert.isNull(
          session.apply([
            {
              type: "add_element",
              slideId: "slide-1",
              element: {
                id: "photo",
                kind: "image",
                assetId: taken.assetId,
                x: 10,
                y: 10,
                width: 100,
                height: 100,
              },
            },
          ]),
        );
        yield* Effect.promise(() => session.whenSaved());
        const conflict = expectConflict(session.getSnapshot().problem);
        yield* Effect.promise(() => deliverLatest());
        conflict.reapply?.();
        assert.isTrue(yield* Effect.promise(() => session.whenSaved()));

        const saved = yield* studio.readDocument({ fileId });
        assert.isTrue(saved.ok);
        if (!saved.ok) return;
        assert.deepStrictEqual(
          saved.data.document.assets.map((asset) => asset.assetId),
          [taken.assetId],
        );
        const deck = extractSlidesDeckFromEnvelope(saved.data.document);
        assert.strictEqual(deck?.slides[1]!.title, "From the agent");
        assert.isTrue(deck?.slides[0]!.elements.some((el) => el.id === "photo"));
      }),
    ),
  );

  it.effect("keeps a deck that takes picture after picture saving, past the asset limit", () =>
    Effect.gen(function* () {
      const main = mainLikeSave(["old-1"]);
      const session = createStudioSlidesSession({
        deck: withPhoto(makeRichDeck(), "old-1"),
        assets: [{ assetId: "old-1", libraryFileId: "lib-old-1" }],
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        saveDelayMs: 0,
        save: main.save,
        requestLatest: () => undefined,
        importImage: takeIntoLibrary(),
      });
      const shown = ["old-1"];
      for (let i = 0; i < studioMaxDocumentAssets + 40; i += 1) {
        const taken = yield* Effect.promise(() => session.addImage(pngFile(), { adds: 1 }));
        if (!taken.ok) throw new Error(taken.message);
        shown.push(taken.assetId);
        session.apply([
          {
            type: "update_element",
            slideId: "slide-1",
            elementId: "photo",
            kind: "image",
            changes: { assetId: taken.assetId },
          },
        ]);
        assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      }
      // The picture shown, the ones the undo history may bring back, and the
      // newest unused ones before them.
      assert.deepStrictEqual(
        [...main.state.declared],
        shown.slice(-(1 + studioSlidesUndoLimit + keptUnusedAssets)),
      );
    }),
  );

  it.effect(
    "keeps a picture only undo can bring back declared, and no taken one nothing shows",
    () =>
      Effect.gen(function* () {
        const main = mainLikeSave(["old-1"]);
        const session = createStudioSlidesSession({
          deck: withPhoto(makeRichDeck(), "old-1"),
          assets: [{ assetId: "old-1", libraryFileId: "lib-old-1" }],
          versionId: "v1",
          versionNumber: 1,
          canEdit: true,
          saveDelayMs: 0,
          save: main.save,
          requestLatest: () => undefined,
          importImage: takeIntoLibrary(),
        });
        session.apply([{ type: "remove_elements", slideId: "slide-1", elementIds: ["photo"] }]);
        for (let i = 0; i < keptUnusedAssets + 4; i += 1) {
          const taken = yield* Effect.promise(() => session.addImage(pngFile(), { adds: 1 }));
          if (!taken.ok) throw new Error(taken.message);
        }
        session.apply([{ type: "set_notes", slideId: "slide-2", notes: "Pictures taken" }]);
        assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
        assert.deepStrictEqual([...main.state.declared], ["old-1"]);

        session.undo();
        session.undo();
        assert.isTrue(collectReferencedSlideAssetIds(session.getSnapshot().deck).has("old-1"));
        assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
        assert.isTrue(main.state.declared.has("old-1"));
        assert.strictEqual(main.state.refused, 0);
      }),
  );

  it.effect("declares a taken picture only once a slide shows it", () =>
    withStudio((studio) =>
      Effect.gen(function* () {
        const { session, fileId } = yield* openDeck(studio);
        const taken: Array<string> = [];
        for (let i = 0; i < 2; i += 1) {
          const answer = yield* Effect.promise(() =>
            session.addImage(new File([tinyPng], `p${i}.png`, { type: "image/png" }), { adds: 1 }),
          );
          if (!answer.ok) throw new Error(answer.message);
          taken.push(answer.assetId);
        }
        session.apply([{ type: "set_notes", slideId: "slide-2", notes: "Pictures taken" }]);
        assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
        const unshown = yield* studio.readDocument({ fileId });
        assert.isTrue(unshown.ok && unshown.data.document.assets.length === 0);
        session.apply([
          {
            type: "add_element",
            slideId: "slide-2",
            element: {
              id: "shown",
              kind: "image",
              assetId: taken[1]!,
              x: 0,
              y: 0,
              width: 9,
              height: 9,
            },
          },
        ]);
        assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
        const saved = yield* studio.readDocument({ fileId });
        assert.isTrue(saved.ok);
        if (!saved.ok) return;
        assert.deepStrictEqual(
          saved.data.document.assets.map((asset) => asset.assetId),
          [taken[1]],
        );
      }),
    ),
  );

  it.effect("removes declared pictures nothing uses, keeping the most recent", () =>
    Effect.gen(function* () {
      const assetIds = Array.from({ length: 40 }, (_, i) => `old-${i + 1}`);
      const assets = assetIds.map((assetId) => ({ assetId, libraryFileId: `lib-${assetId}` }));
      const sent: Array<StudioSlidesAssetChanges> = [];
      const session = createStudioSlidesSession({
        deck: withPhoto(makeRichDeck(), "old-1"),
        assets,
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        saveDelayMs: 0,
        save: (_deck, _base, changes) => {
          sent.push(changes);
          return Promise.resolve(savedAnswer(2, declaredAfter(assets, changes)));
        },
        requestLatest: () => undefined,
        importImage: refuseSlidesImages,
      });
      session.apply([{ type: "set_notes", slideId: "slide-2", notes: "Tidy" }]);
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      // old-1 is shown; old-25 to old-40 are the most recent unused ones.
      assert.deepStrictEqual(sent, [
        { declare: [], remove: assetIds.slice(1, 40 - keptUnusedAssets) },
      ]);
    }),
  );

  it.effect("removes no more unused pictures in one save than a patch holds, the rest later", () =>
    Effect.gen(function* () {
      const assetIds = Array.from({ length: studioMaxDocumentAssets }, (_, i) => `old-${i}`);
      const main = mainLikeSave(assetIds);
      const session = createStudioSlidesSession({
        deck: makeRichDeck(),
        assets: assetIds.map((assetId) => ({ assetId, libraryFileId: `lib-${assetId}` })),
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        saveDelayMs: 0,
        save: main.save,
        requestLatest: () => undefined,
        importImage: refuseSlidesImages,
      });
      session.apply([{ type: "set_notes", slideId: "slide-2", notes: "First" }]);
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.strictEqual(main.state.refused, 0);
      // The deck's own replacement takes one operation; the oldest go first.
      const removedFirst = studioMaxDocumentPatchOps - 1;
      assert.deepStrictEqual([...main.state.declared], assetIds.slice(removedFirst));

      session.apply([{ type: "set_notes", slideId: "slide-2", notes: "Second" }]);
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.strictEqual(main.state.refused, 0);
      assert.deepStrictEqual([...main.state.declared], assetIds.slice(-keptUnusedAssets));
    }),
  );

  it.effect("refuses a paste of more removed pictures than one save can declare", () =>
    Effect.gen(function* () {
      const assetIds = Array.from({ length: studioMaxDocumentAssets }, (_, i) => `old-${i}`);
      const main = mainLikeSave(assetIds);
      const { deck: emptySlides } = deckShowing(studioMaxDocumentAssets);
      const session = createStudioSlidesSession({
        deck: {
          ...emptySlides,
          slides: emptySlides.slides.map((slide) => ({ ...slide, elements: [] })),
        },
        assets: assetIds.map((assetId) => ({ assetId, libraryFileId: `lib-${assetId}` })),
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        saveDelayMs: 0,
        save: main.save,
        requestLatest: () => undefined,
        importImage: takeIntoLibrary(),
      });
      session.apply([{ type: "set_notes", slideId: "slide-2", notes: "Tidy" }]);
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      const removed = assetIds.filter((id) => !main.state.declared.has(id));
      assert.strictEqual(removed.length, studioMaxDocumentPatchOps - 1);
      const taken = yield* Effect.promise(() => session.addImage(pngFile(), { adds: 1 }));
      if (!taken.ok) throw new Error(taken.message);
      const paste = (shown: ReadonlyArray<string>) =>
        session.apply(
          shown.map((assetId, i) => ({
            type: "add_element" as const,
            slideId: `pictures-${Math.floor(i / 64)}`,
            element: {
              id: `pasted-${assetId}`,
              kind: "image" as const,
              assetId,
              x: 0,
              y: 0,
              width: 9,
              height: 9,
            },
          })),
        );
      const before = session.getSnapshot().deck;
      // Every removed picture and the taken one: one more than a save can declare.
      assert.strictEqual(
        paste([...removed, taken.assetId]),
        studioSlideImageRefusals.tooManyAtOnce,
      );
      assert.strictEqual(session.getSnapshot().deck, before);
      assert.isNull(paste([...removed.slice(1), taken.assetId]));
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.strictEqual(main.state.refused, 0);
    }),
  );

  it.effect("refuses an undo that brings back more pictures than one save can declare", () =>
    Effect.gen(function* () {
      const { deck, assets } = deckShowing(200);
      const unused = Array.from({ length: studioMaxDocumentAssets - 200 }, (_, i) => ({
        assetId: `unused-${i}`,
        libraryFileId: `lib-unused-${i}`,
      }));
      const main = mainLikeSave([...assets, ...unused].map((asset) => asset.assetId));
      const session = createStudioSlidesSession({
        deck,
        assets: [...assets, ...unused],
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        saveDelayMs: 0,
        save: main.save,
        requestLatest: () => undefined,
        importImage: takeIntoLibrary(),
      });
      session.apply(
        [0, 1, 2, 3].map((s) => ({
          type: "remove_elements" as const,
          slideId: `pictures-${s}`,
          elementIds: Array.from({ length: s < 3 ? 64 : 8 }, (_, i) => `photo-${s}-${i}`),
        })),
      );
      // New pictures push the deleted ones out of the document, a save's worth at a time.
      let added = 0;
      for (const batch of [90, 90, 20]) {
        const shown: Array<string> = [];
        for (let i = 0; i < batch; i += 1) {
          const taken = yield* Effect.promise(() => session.addImage(pngFile(), { adds: 1 }));
          if (!taken.ok) throw new Error(taken.message);
          shown.push(taken.assetId);
        }
        const first = added;
        added += batch;
        assert.isNull(
          session.apply(
            shown.map((assetId, i) => ({
              type: "add_element" as const,
              slideId: `pictures-${Math.floor((first + i) / 64)}`,
              element: {
                id: `new-${assetId}`,
                kind: "image" as const,
                assetId,
                x: 0,
                y: 0,
                width: 9,
                height: 9,
              },
            })),
          ),
        );
        assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      }
      assert.strictEqual(main.state.refused, 0);
      session.undo();
      session.undo();
      session.undo();
      const withoutNew = session.getSnapshot().deck;
      session.undo();
      assert.strictEqual(session.getSnapshot().deck, withoutNew);
      assert.strictEqual(
        session.getSnapshot().notice?.message,
        studioSlideImageRefusals.tooManyAtOnce,
      );
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.strictEqual(main.state.refused, 0);
    }),
  );

  it.effect("declares again a picture a save removed at the limit, when undo shows it", () =>
    Effect.gen(function* () {
      const { deck, assets } = deckShowing(studioMaxDocumentAssets);
      const main = mainLikeSave(assets.map((asset) => asset.assetId));
      const session = createStudioSlidesSession({
        deck,
        assets,
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        saveDelayMs: 0,
        save: main.save,
        requestLatest: () => undefined,
        importImage: takeIntoLibrary(),
      });
      session.apply([
        { type: "remove_elements", slideId: "pictures-0", elementIds: ["photo-0-0"] },
      ]);
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      const taken = yield* Effect.promise(() => session.addImage(pngFile(), { adds: 1 }));
      if (!taken.ok) throw new Error(taken.message);
      session.apply([
        {
          type: "add_element",
          slideId: "pictures-0",
          element: {
            id: "new",
            kind: "image",
            assetId: taken.assetId,
            x: 0,
            y: 0,
            width: 9,
            height: 9,
          },
        },
      ]);
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      // The limit left no room for the deleted picture; a paste may still bring it back.
      assert.isFalse(main.state.declared.has("asset-0"));
      assert.isTrue(session.getSnapshot().pictureIds.has("asset-0"));

      session.undo();
      session.undo();
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.isTrue(main.state.declared.has("asset-0"));
      assert.strictEqual(main.state.refused, 0);
    }),
  );

  it.effect("keeps the same set of pictures the deck may show until one is added", () =>
    Effect.gen(function* () {
      const assets = [{ assetId: "photo", libraryFileId: "lib-photo" }];
      const session = createStudioSlidesSession({
        deck: makeRichDeck(),
        assets,
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        saveDelayMs: 0,
        save: (_deck, _base, changes) =>
          Promise.resolve(savedAnswer(2, declaredAfter(assets, changes))),
        requestLatest: () => undefined,
        importImage: takeIntoLibrary(),
      });
      const opened = session.getSnapshot().pictureIds;
      session.receiveVersion({ deck: makeRichDeck(), assets, versionId: "a3", versionNumber: 3 });
      session.apply([{ type: "set_notes", slideId: "slide-2", notes: "Mine" }]);
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.strictEqual(session.getSnapshot().pictureIds, opened);

      const taken = yield* Effect.promise(() => session.addImage(pngFile(), { adds: 1 }));
      if (!taken.ok) throw new Error(taken.message);
      assert.notStrictEqual(session.getSnapshot().pictureIds, opened);
      assert.isTrue(session.getSnapshot().pictureIds.has(taken.assetId));
    }),
  );

  it.effect("keeps the pictures an agent's version declared for it to show later", () =>
    Effect.gen(function* () {
      const sent: Array<StudioSlidesAssetChanges> = [];
      const agentAssets = Array.from({ length: keptUnusedAssets + 4 }, (_, i) => ({
        assetId: `agent-${i}`,
        libraryFileId: `lib-agent-${i}`,
      }));
      const session = createStudioSlidesSession({
        deck: makeRichDeck(),
        assets: [],
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        saveDelayMs: 0,
        // The save is made on the agent's version.
        save: (_deck, _base, changes) => {
          sent.push(changes);
          return Promise.resolve(savedAnswer(3, declaredAfter(agentAssets, changes)));
        },
        requestLatest: () => undefined,
        importImage: refuseSlidesImages,
      });
      session.receiveVersion({
        deck: makeRichDeck(),
        assets: agentAssets,
        versionId: "agent-v2",
        versionNumber: 2,
      });
      session.apply([{ type: "set_notes", slideId: "slide-2", notes: "Mine" }]);
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.deepStrictEqual(sent, [{ declare: [], remove: [] }]);
    }),
  );

  it.effect("declares a pasted picture with the file another writer's version gave it", () =>
    Effect.gen(function* () {
      const spares = Array.from({ length: keptUnusedAssets }, (_, i) => ({
        assetId: `spare-${i}`,
        libraryFileId: `lib-spare-${i}`,
      }));
      const sent: Array<StudioSlidesAssetChanges> = [];
      let version = 2;
      let declared: ReadonlyArray<StudioDocumentAssetRef> = [
        { assetId: "photo", libraryFileId: "lib-first" },
        ...spares,
      ];
      const session = createStudioSlidesSession({
        deck: makeRichDeck(),
        assets: declared,
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        saveDelayMs: 0,
        save: (_deck, _base, changes) => {
          sent.push(changes);
          version += 1;
          declared = declaredAfter(declared, changes);
          return Promise.resolve(savedAnswer(version, declared));
        },
        requestLatest: () => undefined,
        importImage: refuseSlidesImages,
      });
      // An agent points the picture at another file.
      declared = [{ assetId: "photo", libraryFileId: "lib-second" }, ...spares];
      session.receiveVersion({
        deck: makeRichDeck(),
        assets: declared,
        versionId: "agent-v2",
        versionNumber: 2,
      });
      // Nothing shows it and newer spares fill the room, so a save removes it.
      session.apply([{ type: "set_notes", slideId: "slide-2", notes: "Tidy" }]);
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.deepStrictEqual(sent.at(-1)?.remove, ["photo"]);

      session.apply([
        {
          type: "add_element",
          slideId: "slide-1",
          element: { id: "back", kind: "image", assetId: "photo", x: 0, y: 0, width: 9, height: 9 },
        },
      ]);
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.deepStrictEqual(sent.at(-1)?.declare, [
        { assetId: "photo", libraryFileId: "lib-second" },
      ]);
    }),
  );

  it.effect(
    "forgets a taken picture's preview once another writer's version replaces its file",
    () =>
      Effect.gen(function* () {
        const main = mainLikeSave([]);
        const session = createStudioSlidesSession({
          deck: makeRichDeck(),
          assets: [],
          versionId: "v1",
          versionNumber: 1,
          canEdit: true,
          saveDelayMs: 0,
          save: main.save,
          requestLatest: () => undefined,
          importImage: takeIntoLibrary(),
        });
        const taken = yield* Effect.promise(() => session.addImage(pngFile(), { adds: 1 }));
        if (!taken.ok) throw new Error(taken.message);
        const shown = withPhoto(makeRichDeck(), taken.assetId);
        session.receiveVersion({
          deck: shown,
          assets: [{ assetId: taken.assetId, libraryFileId: "lib-agent" }],
          versionId: "agent-v9",
          versionNumber: 9,
        });
        assert.isFalse(Object.hasOwn(session.getSnapshot().addedImages, taken.assetId));
      }),
  );

  it.effect("keeps a taken picture's preview only while a save may still declare it", () =>
    Effect.gen(function* () {
      const main = mainLikeSave([]);
      const session = createStudioSlidesSession({
        deck: makeRichDeck(),
        assets: [],
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        saveDelayMs: 0,
        save: main.save,
        requestLatest: () => undefined,
        importImage: takeIntoLibrary(),
      });
      const taken: Array<string> = [];
      for (let i = 0; i < keptTakenPreviews + 2; i += 1) {
        const answer = yield* Effect.promise(() => session.addImage(pngFile(), { adds: 1 }));
        if (!answer.ok) throw new Error(answer.message);
        taken.push(answer.assetId);
      }
      assert.strictEqual(Object.keys(session.getSnapshot().addedImages).length, taken.length);
      session.apply([{ type: "set_notes", slideId: "slide-2", notes: "Pictures taken" }]);
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      // The two oldest were not declared; a paste of them loads from the library instead.
      assert.deepStrictEqual(Object.keys(session.getSnapshot().addedImages), taken.slice(2));
      assert.isTrue(session.getSnapshot().pictureIds.has(taken[0] ?? ""));
    }),
  );

  it.effect("keeps the preview of every taken picture the deck shows when a save ends", () =>
    Effect.gen(function* () {
      const main = mainLikeSave([]);
      let holdSaves = false;
      const held: Array<() => void> = [];
      const session = createStudioSlidesSession({
        deck: makeRichDeck(),
        assets: [],
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        saveDelayMs: 0,
        save: async (deck, base, changes) => {
          if (holdSaves) await new Promise<void>((resolve) => held.push(resolve));
          return main.save(deck, base, changes);
        },
        requestLatest: () => undefined,
        importImage: takeIntoLibrary(),
      });
      holdSaves = true;
      session.apply([{ type: "set_notes", slideId: "slide-2", notes: "Saving" }]);
      yield* Effect.promise(settle);
      assert.isTrue(session.getSnapshot().saving);
      // More pictures than keep a preview unshown go in while that save is in flight.
      const taken: Array<string> = [];
      for (let i = 0; i < keptTakenPreviews + 1; i += 1) {
        const answer = yield* Effect.promise(() => session.addImage(pngFile(), { adds: 1 }));
        if (!answer.ok) throw new Error(answer.message);
        taken.push(answer.assetId);
        session.apply([
          {
            type: "add_element",
            slideId: "slide-2",
            element: {
              id: `photo-${i}`,
              kind: "image",
              assetId: answer.assetId,
              x: 0,
              y: 0,
              width: 9,
              height: 9,
            },
          },
        ]);
      }
      holdSaves = false;
      for (const release of held.splice(0)) release();
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.deepStrictEqual(Object.keys(session.getSnapshot().addedImages), taken);
      assert.strictEqual(main.state.refused, 0);
    }),
  );

  it.effect("never declares again a picture another writer removed, unless the deck shows it", () =>
    Effect.gen(function* () {
      const main = mainLikeSave(["old-1", "old-2"], new Set(["old-1", "old-2"]));
      const session = createStudioSlidesSession({
        deck: makeRichDeck(),
        assets: [
          { assetId: "old-1", libraryFileId: "lib-old-1" },
          { assetId: "old-2", libraryFileId: "lib-old-2" },
        ],
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        saveDelayMs: 0,
        save: main.save,
        requestLatest: () => undefined,
        importImage: refuseSlidesImages,
      });
      // An agent removed both pictures and deleted their library files.
      main.state.declared = new Set();
      session.receiveVersion({
        deck: makeRichDeck(),
        assets: [],
        versionId: "a2",
        versionNumber: 2,
      });
      session.apply([{ type: "set_notes", slideId: "slide-2", notes: "Mine" }]);
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.strictEqual(main.state.refused, 0);
      assert.deepStrictEqual([...main.state.declared], []);
    }),
  );

  it.effect("lets the person undo or delete a shown picture whose library file was deleted", () =>
    Effect.gen(function* () {
      const { deck, assets } = deckShowing(studioMaxDocumentAssets);
      const main = mainLikeSave(
        assets.map((asset) => asset.assetId),
        new Set(["asset-0"]),
      );
      const session = createStudioSlidesSession({
        deck,
        assets,
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        saveDelayMs: 0,
        save: main.save,
        requestLatest: () => undefined,
        importImage: takeIntoLibrary(),
      });
      session.apply([
        { type: "remove_elements", slideId: "pictures-0", elementIds: ["photo-0-0"] },
      ]);
      const taken = yield* Effect.promise(() => session.addImage(pngFile(), { adds: 1 }));
      if (!taken.ok) throw new Error(taken.message);
      const photo = { kind: "image" as const, x: 0, y: 0, width: 9, height: 9 };
      session.apply([
        {
          type: "add_element",
          slideId: "pictures-0",
          element: { ...photo, id: "new", assetId: taken.assetId },
        },
      ]);
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.isFalse(main.state.declared.has("asset-0"));

      // Room again: the picture only undo may bring back is not declared again before it shows.
      session.apply([
        { type: "remove_elements", slideId: "pictures-0", elementIds: ["photo-0-1"] },
      ]);
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.strictEqual(main.state.refused, 0);

      // Undo shows it; main keeps a shown picture whose file is gone, so it is declared again.
      session.undo();
      session.undo();
      session.undo();
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.isTrue(main.state.declared.has("asset-0"));
      // Deleting it saves again, and main drops it.
      assert.isNull(
        session.apply([
          { type: "remove_elements", slideId: "pictures-0", elementIds: ["photo-0-0"] },
        ]),
      );
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.isNull(session.getSnapshot().problem);
      assert.strictEqual(main.state.refused, 0);
      assert.isFalse(main.state.declared.has("asset-0"));
    }),
  );

  it.effect("saves a deck that unshows more pictures whose file is gone than a save removes", () =>
    Effect.gen(function* () {
      const { deck, assets } = deckShowing(studioMaxDocumentAssets);
      const gone = assets.slice(0, studioMaxAssetOpsPerSave + 51).map((asset) => asset.assetId);
      const main = mainLikeSave(
        assets.map((asset) => asset.assetId),
        new Set(gone),
      );
      const session = createStudioSlidesSession({
        deck,
        assets,
        unavailableAssetIds: gone,
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        saveDelayMs: 0,
        save: main.save,
        requestLatest: () => undefined,
        importImage: takeIntoLibrary(),
      });
      const removeGonePhotos = deck.slides.flatMap((slide) => {
        const ids = slide.elements
          .filter((el) => el.kind === "image" && gone.includes(el.assetId))
          .map((el) => el.id);
        return ids.length > 0
          ? [{ type: "remove_elements" as const, slideId: slide.id, elementIds: ids }]
          : [];
      });
      assert.isNull(session.apply(removeGonePhotos));
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.isFalse(gone.some((id) => main.state.declared.has(id)));
      // The next save removes none of the pictures main dropped.
      session.apply([{ type: "set_notes", slideId: "pictures-0", notes: "After" }]);
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.strictEqual(main.state.refused, 0);
    }),
  );

  it.effect(
    "saves every undo that brings back pictures main dropped while a save was in flight",
    () =>
      Effect.gen(function* () {
        const { deck, assets } = deckShowing(studioMaxDocumentAssets);
        const goneFiles = new Set<string>();
        const main = mainLikeSave(
          assets.map((asset) => asset.assetId),
          goneFiles,
        );
        let holdSaves = false;
        const held: Array<() => void> = [];
        const session = createStudioSlidesSession({
          deck,
          assets,
          versionId: "v1",
          versionNumber: 1,
          canEdit: true,
          saveDelayMs: 0,
          save: async (saved, base, changes) => {
            if (holdSaves) await new Promise<void>((resolve) => held.push(resolve));
            return main.save(saved, base, changes);
          },
          requestLatest: () => undefined,
          importImage: takeIntoLibrary(),
        });
        // Files go after the deck opened, so the session does not know they are gone.
        // 220, more than one save can declare: three full slides of 64 and 28
        // of the fourth, so the last of the four undos below goes past it.
        const goneCount = studioMaxAssetOpsPerSave + 21;
        for (const asset of assets.slice(0, goneCount)) goneFiles.add(asset.assetId);
        // The person deletes those pictures, one slide at a time.
        for (const slide of deck.slides.filter((s) => s.id.startsWith("pictures-"))) {
          const ids = slide.elements
            .filter((el) => el.kind === "image" && goneFiles.has(el.assetId))
            .map((el) => el.id);
          if (ids.length > 0) {
            assert.isNull(
              session.apply([{ type: "remove_elements", slideId: slide.id, elementIds: ids }]),
            );
          }
        }
        // That save is in flight, and main will drop every picture it deleted.
        holdSaves = true;
        yield* Effect.promise(settle);
        assert.isTrue(session.getSnapshot().saving);
        // Undo slide after slide while it runs: no undo may make the next save too large.
        for (let i = 0; i < 4; i += 1) session.undo();
        assert.strictEqual(
          session.getSnapshot().notice?.message,
          studioSlideImageRefusals.tooManyAtOnce,
        );
        holdSaves = false;
        for (const release of held.splice(0)) release();
        assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
        // Each undo the save in flight held back works now, and saves.
        while (session.getSnapshot().deck !== deck && session.getSnapshot().canUndo) {
          session.undo();
          assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
        }
        assert.strictEqual(session.getSnapshot().deck, deck);
        assert.isNull(session.getSnapshot().problem);
        assert.strictEqual(main.state.refused, 0);
        assert.strictEqual(main.state.deck, deck);
        // Every picture shows again, declared, though its file is gone.
        assert.deepStrictEqual(
          [...main.state.declared].toSorted(),
          assets.map((asset) => asset.assetId).toSorted(),
        );
      }),
  );

  it.effect(
    "saves a deck whose taken picture nothing shows lost its file, and an undo shows it as unavailable",
    () =>
      Effect.gen(function* () {
        const goneFiles = new Set<string>();
        const main = mainLikeSave([], goneFiles);
        const session = createStudioSlidesSession({
          deck: makeRichDeck(),
          assets: [],
          versionId: "v1",
          versionNumber: 1,
          canEdit: true,
          saveDelayMs: 0,
          save: main.save,
          requestLatest: () => undefined,
          importImage: takeIntoLibrary(),
        });
        const taken = yield* Effect.promise(() => session.addImage(pngFile(), { adds: 1 }));
        if (!taken.ok) throw new Error(taken.message);
        const photo = { kind: "image" as const, x: 0, y: 0, width: 9, height: 9 };
        // Shown and deleted again before any save, then its library file goes.
        session.apply([
          {
            type: "add_element",
            slideId: "slide-2",
            element: { ...photo, id: "photo", assetId: taken.assetId },
          },
        ]);
        session.apply([{ type: "remove_elements", slideId: "slide-2", elementIds: ["photo"] }]);
        goneFiles.add(taken.assetId);
        assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
        assert.isFalse(main.state.declared.has(taken.assetId));

        // Undo shows it again: that save declares it, and it shows as unavailable.
        session.undo();
        assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
        assert.isTrue(main.state.declared.has(taken.assetId));
        assert.isDefined(main.state.deck);
        session.receiveVersion({
          deck: main.state.deck!,
          assets: [...main.state.declared].map((assetId) => ({
            assetId,
            libraryFileId: `lib-${assetId}`,
          })),
          unavailableAssetIds: [taken.assetId],
          versionId: `v${main.state.version}`,
          versionNumber: main.state.version,
        });
        assert.notProperty(session.getSnapshot().addedImages, taken.assetId);

        // Deleting it again saves, and main drops it.
        session.redo();
        assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
        assert.isFalse(main.state.declared.has(taken.assetId));
        assert.strictEqual(main.state.refused, 0);
        assert.isNull(session.getSnapshot().problem);
      }),
  );

  it.effect("removes a picture a version declares twice only once", () =>
    Effect.gen(function* () {
      const oldest = { assetId: "old-0", libraryFileId: "lib-old-0" };
      const newer = Array.from({ length: keptUnusedAssets }, (_, i) => ({
        assetId: `old-${i + 1}`,
        libraryFileId: `lib-old-${i + 1}`,
      }));
      const main = mainLikeSave(["old-0", ...newer.map((asset) => asset.assetId)]);
      const session = createStudioSlidesSession({
        deck: makeRichDeck(),
        assets: [oldest, oldest, ...newer],
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        saveDelayMs: 0,
        save: main.save,
        requestLatest: () => undefined,
        importImage: refuseSlidesImages,
      });
      session.apply([{ type: "set_notes", slideId: "slide-2", notes: "Tidy" }]);
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.strictEqual(main.state.refused, 0);
      assert.isFalse(main.state.declared.has("old-0"));
    }),
  );

  it.effect("refuses an edit that would show more pictures than a document holds", () =>
    Effect.gen(function* () {
      const { deck, assets } = deckShowing(studioMaxDocumentAssets);
      const main = mainLikeSave(assets.map((asset) => asset.assetId));
      const session = createStudioSlidesSession({
        deck,
        assets,
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        saveDelayMs: 0,
        save: main.save,
        requestLatest: () => undefined,
        importImage: takeIntoLibrary(),
      });
      session.apply([
        { type: "remove_elements", slideId: "pictures-0", elementIds: ["photo-0-0"] },
      ]);
      const taken = yield* Effect.promise(() => session.addImage(pngFile(), { adds: 1 }));
      if (!taken.ok) throw new Error(taken.message);
      const photo = { kind: "image" as const, x: 0, y: 0, width: 9, height: 9 };
      assert.isNull(
        session.apply([
          {
            type: "add_element",
            slideId: "pictures-0",
            element: { ...photo, id: "new", assetId: taken.assetId },
          },
        ]),
      );
      const full = session.getSnapshot().deck;
      // As pasting the deleted picture back would.
      assert.strictEqual(
        session.apply([
          {
            type: "add_element",
            slideId: "pictures-1",
            element: { ...photo, id: "pasted", assetId: "asset-0" },
          },
        ]),
        studioSlideImageRefusals.tooMany,
      );
      assert.strictEqual(session.getSnapshot().deck, full);
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.strictEqual(main.state.refused, 0);
    }),
  );

  it.effect("reapplies no edit past the picture limit onto another writer's fuller deck", () =>
    Effect.gen(function* () {
      const ours = deckShowing(studioMaxDocumentAssets - keptUnusedAssets);
      const theirs = deckShowing(studioMaxDocumentAssets);
      const main = mainLikeSave(theirs.assets.map((asset) => asset.assetId));
      const session = createStudioSlidesSession({
        deck: ours.deck,
        assets: theirs.assets,
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        saveDelayMs: 60_000,
        save: main.save,
        requestLatest: () => undefined,
        importImage: takeIntoLibrary(),
      });
      for (let i = 0; i < 6; i += 1) {
        const taken = yield* Effect.promise(() => session.addImage(pngFile(), { adds: 1 }));
        if (!taken.ok) throw new Error(taken.message);
        assert.isNull(
          session.apply([
            {
              type: "add_element",
              slideId: "slide-1",
              element: {
                id: `new-${i}`,
                kind: "image",
                assetId: taken.assetId,
                x: 0,
                y: 0,
                width: 9,
                height: 9,
              },
            },
          ]),
        );
      }
      // An agent shows the spare pictures first.
      session.receiveVersion({
        deck: theirs.deck,
        assets: theirs.assets,
        versionId: "a2",
        versionNumber: 2,
      });
      expectConflict(session.getSnapshot().problem).reapply?.();
      const after = session.getSnapshot();
      assert.strictEqual(collectReferencedSlideAssetIds(after.deck).size, studioMaxDocumentAssets);
      assert.strictEqual(after.notice?.message, studioSlideImageRefusals.notReapplied);
      assert.isNull(session.apply([{ type: "set_notes", slideId: "slide-2", notes: "Mine" }]));
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.strictEqual(main.state.refused, 0);
    }),
  );

  it.effect(
    "leaves out edits to a chart the picture limit kept from being added, for that limit alone",
    () =>
      Effect.gen(function* () {
        const ours = deckShowing(studioMaxDocumentAssets - keptUnusedAssets);
        const theirs = deckShowing(studioMaxDocumentAssets);
        const main = mainLikeSave(theirs.assets.map((asset) => asset.assetId));
        const session = createStudioSlidesSession({
          deck: ours.deck,
          assets: theirs.assets,
          versionId: "v1",
          versionNumber: 1,
          canEdit: true,
          saveDelayMs: 60_000,
          save: main.save,
          requestLatest: () => undefined,
          importImage: takeIntoLibrary(),
        });
        const taken = yield* Effect.promise(() => session.addImage(pngFile(), { adds: 1 }));
        if (!taken.ok) throw new Error(taken.message);
        // As pasting a slide that holds a new picture and a chart would.
        const photo = { kind: "image" as const, x: 0, y: 0, width: 9, height: 9 };
        const slide = {
          id: "pasted",
          elements: [
            { ...photo, id: "pasted-photo", assetId: taken.assetId },
            newStudioSlideChart("pasted-chart", "pie"),
          ],
        };
        assert.isNull(session.apply([{ type: "add_slide", index: 0, slide }]));
        assert.isNull(
          session.apply([
            {
              type: "edit_chart_cells",
              slideId: "pasted",
              elementId: "pasted-chart",
              row: 1,
              column: 1,
              cells: [["9"]],
            },
          ]),
        );
        session.receiveVersion({
          deck: theirs.deck,
          assets: theirs.assets,
          versionId: "a2",
          versionNumber: 2,
        });
        expectConflict(session.getSnapshot().problem).reapply?.();
        const after = session.getSnapshot();
        assert.deepStrictEqual(after.deck, theirs.deck);
        assert.strictEqual(after.notice?.message, studioSlideImageRefusals.notReapplied);
      }),
  );

  it.effect("counts the pictures taken for one edit against the limit", () =>
    Effect.gen(function* () {
      const { deck, assets } = deckShowing(studioMaxDocumentAssets - 2);
      const session = createStudioSlidesSession({
        deck,
        assets,
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        save: () => Promise.reject(new Error("never saves")),
        requestLatest: () => undefined,
        importImage: takeIntoLibrary(),
      });
      const answers = [];
      for (let alongside = 0; alongside < 3; alongside += 1) {
        answers.push(
          yield* Effect.promise(() => session.addImage(pngFile(), { adds: alongside + 1 })),
        );
      }
      assert.deepStrictEqual(
        answers.map((answer) => answer.ok),
        [true, true, false],
      );
    }),
  );

  it.effect("takes a picture that replaces one in a full deck", () =>
    Effect.gen(function* () {
      const { deck, assets } = deckShowing(studioMaxDocumentAssets);
      const main = mainLikeSave(assets.map((asset) => asset.assetId));
      const session = createStudioSlidesSession({
        deck,
        assets,
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        saveDelayMs: 0,
        save: main.save,
        requestLatest: () => undefined,
        importImage: takeIntoLibrary(),
      });
      const taken = yield* Effect.promise(() => session.addImage(pngFile(), { adds: 0 }));
      if (!taken.ok) throw new Error(taken.message);
      assert.isNull(
        session.apply([
          {
            type: "update_element",
            slideId: "pictures-0",
            elementId: "photo-0-0",
            kind: "image",
            changes: { assetId: taken.assetId },
          },
        ]),
      );
      assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
      assert.isTrue(main.state.declared.has(taken.assetId));
      assert.isFalse(main.state.declared.has("asset-0"));
    }),
  );

  it.effect("refuses a picture once the deck shows as many as a document holds", () =>
    Effect.gen(function* () {
      const { deck, assets } = deckShowing(studioMaxDocumentAssets);
      const session = createStudioSlidesSession({
        deck,
        assets,
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        save: () => Promise.reject(new Error("never saves")),
        requestLatest: () => undefined,
        importImage: refuseSlidesImages,
      });
      const answer = yield* Effect.promise(() => session.addImage(pngFile(), { adds: 1 }));
      assert.deepStrictEqual(answer, { ok: false, message: studioSlideImageRefusals.tooMany });
    }),
  );

  it.effect("refuses a picture over the size limit before reading it", () =>
    Effect.gen(function* () {
      let imports = 0;
      const session = createStudioSlidesSession({
        deck: makeRichDeck(),
        assets: [],
        versionId: "v1",
        versionNumber: 1,
        canEdit: true,
        save: () => Promise.reject(new Error("never saves")),
        requestLatest: () => undefined,
        importImage: () => {
          imports += 1;
          return refuseSlidesImages({ name: "", bytes: new Uint8Array() });
        },
      });
      const huge = new File([new Uint8Array(studioMaxSlideImageBytes + 1)], "huge.png");
      const answer = yield* Effect.promise(() => session.addImage(huge, { adds: 1 }));
      assert.deepStrictEqual(answer, { ok: false, message: studioSlideImageRefusals.tooLarge });
      assert.strictEqual(imports, 0);
    }),
  );

  describe("reapplying table edits onto another writer's version", () => {
    const tableTarget = { slideId: "slide-2", elementId: "s2-table" } as const;
    // The person renames Europe, the third row, while it waits to save.
    const renameEurope = {
      type: "edit_table_cell",
      ...tableTarget,
      row: 2,
      column: 0,
      from: 0,
      to: 6,
      text: "EMEA",
    } as const;
    const agentChanges = [
      {
        name: "deletes a row above",
        rows: (rows: ReadonlyArray<ReadonlyArray<string>>) => [rows[0]!, rows[2]!],
      },
      {
        name: "inserts a row above",
        rows: (rows: ReadonlyArray<ReadonlyArray<string>>) => [
          rows[0]!,
          ["APAC", "$40M", "$51M"],
          ...rows.slice(1),
        ],
      },
      {
        name: "deletes the edited row",
        rows: (rows: ReadonlyArray<ReadonlyArray<string>>) => rows.slice(0, 2),
      },
      {
        name: "deletes the edited column",
        rows: (rows: ReadonlyArray<ReadonlyArray<string>>) => rows.map((row) => row.slice(1)),
      },
    ];

    for (const change of agentChanges) {
      it.effect(`leaves the person's cell edit out when an agent ${change.name}`, () =>
        Effect.gen(function* () {
          const { session, saved } = openUnsavedSession();
          assert.isNull(session.apply([renameEurope]));
          const theirs = withRegionRows(makeTableDeck(), change.rows);
          session.receiveVersion({ deck: theirs, assets: [], versionId: "a2", versionNumber: 2 });
          expectConflict(session.getSnapshot().problem).reapply?.();

          const after = session.getSnapshot();
          assert.deepStrictEqual(regionTable(after.deck).rows, regionTable(theirs).rows);
          assert.strictEqual(after.notice?.message, studioSlidesTableEditsNotReapplied);
          yield* Effect.promise(() => session.whenSaved());
          assert.isFalse(saved.some((deck) => regionTable(deck).rows.flat().includes("EMEA")));
        }),
      );
    }

    it("never removes the agent's inserted row in place of the one the person removed", () => {
      const { session } = openUnsavedSession();
      assert.isNull(session.apply([{ type: "remove_table_row", ...tableTarget, row: 1 }]));
      const theirs = withRegionRows(makeTableDeck(), (rows) => [
        rows[0]!,
        ["APAC", "$40M", "$51M"],
        ...rows.slice(1),
      ]);
      session.receiveVersion({ deck: theirs, assets: [], versionId: "a2", versionNumber: 2 });
      expectConflict(session.getSnapshot().problem).reapply?.();
      assert.deepStrictEqual(
        regionTable(session.getSnapshot().deck).rows,
        regionTable(theirs).rows,
      );
    });

    it.effect("reapplies the cell edit when the agent changed something else", () =>
      Effect.gen(function* () {
        const { session, saved } = openUnsavedSession();
        assert.isNull(session.apply([renameEurope]));
        const theirs = retitleSlide2(makeTableDeck(), "From the agent");
        session.receiveVersion({ deck: theirs, assets: [], versionId: "a2", versionNumber: 2 });
        expectConflict(session.getSnapshot().problem).reapply?.();

        assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
        const last = saved.at(-1)!;
        assert.strictEqual(last.slides[1]!.title, "From the agent");
        assert.deepStrictEqual(regionTable(last).rows[2], ["EMEA", "$64M", "$78M"]);
        assert.isNull(session.getSnapshot().notice);
      }),
    );

    it("skips the cell edit without the table notice when the agent removed the table", () => {
      const { session } = openUnsavedSession();
      assert.isNull(session.apply([renameEurope]));
      const table = makeTableDeck();
      const theirs = {
        ...table,
        slides: table.slides.map((slide) => ({
          ...slide,
          elements: slide.elements.filter((el) => el.id !== "s2-table"),
        })),
      };
      session.receiveVersion({ deck: theirs, assets: [], versionId: "a2", versionNumber: 2 });
      expectConflict(session.getSnapshot().problem).reapply?.();

      const after = session.getSnapshot();
      assert.deepStrictEqual(after.deck, theirs);
      assert.isNull(after.notice);
    });

    // The person duplicates the slide and renames the copy's Europe row; a
    // duplicate's elements are named `${newSlideId}-${index + 1}`.
    const tableIndex = makeTableDeck().slides[1]!.elements.findIndex((el) => el.id === "s2-table");
    const duplicateAndRenameCopy = [
      { type: "duplicate_slide", slideId: "slide-2", newSlideId: "copy" },
      {
        ...renameEurope,
        slideId: "copy",
        elementId: `copy-${tableIndex + 1}`,
      },
    ] as const;

    it.effect(
      "leaves out an edit in a duplicated slide's table whose original the agent changed",
      () =>
        Effect.gen(function* () {
          const { session, saved } = openUnsavedSession();
          assert.isNull(session.apply(duplicateAndRenameCopy));
          const theirs = withRegionRows(makeTableDeck(), (rows) => [
            rows[0]!,
            ["APAC", "$40M", "$51M"],
            ...rows.slice(1),
          ]);
          session.receiveVersion({ deck: theirs, assets: [], versionId: "a2", versionNumber: 2 });
          expectConflict(session.getSnapshot().problem).reapply?.();

          const after = session.getSnapshot();
          assert.deepStrictEqual(copyRows(after.deck), regionTable(theirs).rows);
          assert.strictEqual(after.notice?.message, studioSlidesTableEditsNotReapplied);
          assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
          assert.deepStrictEqual(copyRows(saved.at(-1)!), regionTable(theirs).rows);
        }),
    );

    it.effect(
      "reapplies an edit in a duplicated slide's table whose original the agent left alone",
      () =>
        Effect.gen(function* () {
          const { session, saved } = openUnsavedSession();
          assert.isNull(session.apply(duplicateAndRenameCopy));
          const theirs = retitleSlide2(makeTableDeck(), "From the agent");
          session.receiveVersion({ deck: theirs, assets: [], versionId: "a2", versionNumber: 2 });
          expectConflict(session.getSnapshot().problem).reapply?.();

          assert.isTrue(yield* Effect.promise(() => session.whenSaved()));
          assert.deepStrictEqual(copyRows(saved.at(-1)!)[2], ["EMEA", "$64M", "$78M"]);
          assert.isNull(session.getSnapshot().notice);
        }),
    );
  });

  it("keeps editor components on the slides session alone, never Studio IPC", () => {
    const editorFiles = [
      "components/studio/studio-slides-editor.tsx",
      "components/studio/studio-slides-rail.tsx",
      "components/studio/studio-slides-notes.tsx",
      "components/studio/studio-slides-present.tsx",
      "components/studio/studio-slides-format-panel.tsx",
      "components/studio/studio-slides-format-fields.tsx",
      "components/studio/studio-slides-colour-picker.tsx",
      "components/studio/studio-slides-object-format.tsx",
      "components/studio/studio-slides-text-format.tsx",
      "components/studio/studio-slides-text-toolbar.tsx",
      "components/studio/studio-slides-insert.tsx",
      "components/studio/studio-slides-insert-actions.ts",
      "components/studio/studio-slides-gestures.ts",
      "components/studio/studio-slides-object-actions.ts",
      "components/studio/studio-slides-selection-frame.tsx",
      "components/studio/studio-slides-stage.tsx",
      "components/studio/studio-slide-canvas.tsx",
      "components/studio/studio-document-banners.tsx",
      "lib/slidesSession.ts",
      "lib/useLeaveAfterSave.ts",
    ];
    for (const file of editorFiles) {
      const source = readFileSync(path.join(import.meta.dirname, "../src/renderer", file), "utf8");
      assert.notMatch(source, /from "[^"]*(studioIpc|studioStore|studioSlidesSession)[^"]*"/, file);
      assert.notInclude(source, "window.zeke", file);
    }
  });
});
