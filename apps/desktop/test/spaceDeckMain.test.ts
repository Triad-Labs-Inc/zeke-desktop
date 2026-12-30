import { assert, describe, it } from "@effect/vitest";
import {
  collectDeckImageIdsFromYjsUpdate,
  deckFormatVersionKey,
  deckFromYjsUpdate,
  deckRootNames,
  newSpaceSlideId,
  writeDeckToYDoc,
} from "@zeke/doc-format/deckEditing";
import { Doc } from "@zeke/shared";
import { docImageUrl } from "@zeke/shared/docImageRules";
import { studioDocumentToolNames, studioDocumentToolSchemas } from "@zeke/shared";
import { studioMaxDocumentAssets } from "@zeke/shared/studioDocumentContracts";
import {
  defaultStudioSlideTheme,
  studioMaxSlideImageBytes,
  studioSlideHeight,
  studioSlideImageRefusals,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { isSafeIdString } from "@zeke/shared/studioSlidesElementValidation";
import { newStudioSlideImage, newStudioSlideTextBox } from "@zeke/shared/studioSlidesObjects";
import { Effect, Schema } from "effect";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import * as Y from "yjs";
import type { DocSessionState } from "../src/docsIpc.ts";
import { DocSync } from "../src/main/docs/DocSync.ts";
import { newDeckTitle, newSpaceDocRequest } from "../src/main/docs/newSpaceDocs.ts";
import { getStudioDocumentToolSchemas } from "../src/runner/adapters/documentOpsTools.ts";
import {
  deckPageViewOf,
  makeSpaceDeck,
  spaceDeckMergeWindowMs,
  spaceDeckReadOnly,
} from "../src/renderer/lib/spaceDeck.ts";
import {
  makeSpaceSlidesSession,
  type SpaceDeckImageUpload,
  spaceDeckPictureAddresses,
} from "../src/renderer/lib/spaceSlidesSession.ts";
import { ada, grace } from "./accountsFakes.ts";
import { removeCacheFolders } from "./cacheFakes.ts";
import { adaWorld, lastState, openAsAda, run, type Setup, waitForState } from "./docSyncFakes.ts";
import { fakeDoc } from "./fakeDocs.ts";
import type { FakeDoc } from "./docsFakes.ts";

/**
 * The main process's and the window's sides of a Space deck (#434) apart
 * from two people editing (`spaceDeckSync.test.ts`): a new deck's seed, a
 * deck opening from this computer's copy, a deck of a newer format staying
 * read-only, pictures as the doc's images, undo steps, the page's states,
 * and no agent tool reaching a deck.
 */

afterEach(removeCacheFolders);

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const seed: StudioSlidesDeck = {
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    { id: "slide-a", elements: [newStudioSlideTextBox("el-text")] },
    { id: "slide-b", elements: [] },
  ],
};

const seededDoc = (deck: StudioSlidesDeck = seed) => {
  const ydoc = new Y.Doc();
  writeDeckToYDoc(ydoc, deck);
  return ydoc;
};

const formatMarkers = (ydoc: Y.Doc) =>
  [...ydoc.getMap(deckRootNames.meta).keys()].filter((key) => key.startsWith("formatVersion"));

describe("A new deck in a Space", () => {
  it("is Untitled deck, one Title slide in the default theme, of the first format", () => {
    const request = newSpaceDocRequest("slides", "slide-first");
    assert.strictEqual(request.title, newDeckTitle);
    assert.strictEqual(request.kind, "slides");
    const bytes = Buffer.from(request.seed?.snapshot ?? "", "base64");
    const deck = deckFromYjsUpdate(bytes);
    assert.deepStrictEqual(deck.theme, defaultStudioSlideTheme);
    assert.deepStrictEqual(
      deck.slides.map((slide) => [slide.id, slide.layout, slide.elements.map((el) => el.id)]),
      [["slide-first", "title", ["slide-first-title", "slide-first-subtitle"]]],
    );
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, bytes);
    assert.deepStrictEqual(formatMarkers(ydoc), []);
  });

  it("takes a random slide id when none is given, one Studio accepts", () => {
    const ids = [0, 1].map(
      () =>
        deckFromYjsUpdate(Buffer.from(newSpaceDocRequest("slides").seed?.snapshot ?? "", "base64"))
          .slides[0]?.id ?? "",
    );
    for (const id of ids) {
      assert.match(id, /^slide-/);
      assert.match(id.slice("slide-".length), uuidPattern);
      assert.isTrue(isSafeIdString(`${id}-subtitle`));
    }
    assert.notStrictEqual(ids[0], ids[1]);
    assert.notStrictEqual(newSpaceSlideId(), newSpaceSlideId());
  });
});

/** `doc` as the docs list names it to Ada. */
const listedDoc = (doc: FakeDoc): Doc =>
  Schema.decodeSync(Doc)(
    fakeDoc(doc.id, doc.title, {
      kind: doc.kind ?? "doc",
      spaceId: null,
      ownerId: doc.ownerId,
      ownerName: "Owner",
      isOwner: doc.ownerId === ada.id,
      isShared: doc.access.size > 0,
      role: "edit",
      formatVersion: doc.formatVersion,
    }),
  );

const deckDoc = (setup: Setup) => {
  const doc = setup.routes.addDoc(setup.engine, ada, "Q3 review");
  doc.kind = "slides";
  doc.access.set(grace.id, "edit");
  setup.room.edit(doc.id, (ydoc) => writeDeckToYDoc(ydoc, seed));
  return doc;
};

describe("Opening a Space deck", () => {
  it.effect("opens from this computer's copy at once, without waiting for the server", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const doc = deckDoc(setup);
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          yield* openAsAda(setup, doc);
          yield* waitForState(events, "synced", (state) => state.synced);
          yield* (yield* DocSync).docsListed(ada.id, setup.engine, [listedDoc(doc)]);
        }),
      );
      // A new start with the room out of reach: the deck shows from the cache.
      setup.room.hang = true;
      yield* run(setup, () =>
        Effect.gen(function* () {
          const opened = yield* openAsAda(setup, doc);
          assert.strictEqual(opened.state.status, "connecting");
          assert.deepStrictEqual(
            deckFromYjsUpdate(opened.snapshot).slides.map((slide) => slide.id),
            ["slide-a", "slide-b"],
          );
        }),
      );
    }),
  );

  it.effect("opens a deck of a newer format read-only", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const doc = deckDoc(setup);
      doc.formatVersion = 2;
      yield* run(setup, (events) =>
        Effect.gen(function* () {
          yield* openAsAda(setup, doc);
          yield* (yield* DocSync).docsListed(ada.id, setup.engine, [listedDoc(doc)]);
          yield* waitForState(events, "live", (state) => state.status === "live");
          const state = lastState(events);
          assert.isTrue(state?.unsupportedFormat);
          assert.isFalse(state?.canEdit);
        }),
      );
    }),
  );

  it("is read-only in the window when the deck names a newer format, whatever the session says", () => {
    const ydoc = seededDoc();
    ydoc.getMap(deckRootNames.meta).set(deckFormatVersionKey(2), true);
    const deck = makeSpaceDeck(ydoc);
    const session = makeSpaceSlidesSession({
      deck,
      canEdit: true,
      uploadImage: () => Promise.reject(new Error("never asked")),
    });
    assert.isTrue(deck.unsupportedFormat());
    assert.isFalse(session.getSnapshot().canEdit);
    const before = Y.encodeStateVector(ydoc);
    assert.strictEqual(
      session.apply([{ type: "set_notes", slideId: "slide-a", notes: "No" }]),
      spaceDeckReadOnly,
    );
    assert.isFalse(deck.addInitialSlide());
    assert.deepStrictEqual(Y.encodeStateVector(ydoc), before);
    // The first format's marker is never one: a deck of it stays editable.
    const firstFormat = seededDoc();
    firstFormat.getMap(deckRootNames.meta).set(deckFormatVersionKey(1), true);
    assert.isFalse(makeSpaceDeck(firstFormat).unsupportedFormat());
  });
});

const sessionOf = (
  ydoc: Y.Doc,
  upload: (bytes: Uint8Array) => Promise<SpaceDeckImageUpload> = () =>
    Promise.reject(new Error("never asked")),
) => {
  const deck = makeSpaceDeck(ydoc);
  return { deck, session: makeSpaceSlidesSession({ deck, canEdit: true, uploadImage: upload }) };
};

const picture = (type: string, size = 4) => new File([new Uint8Array(size)], "p", { type });

describe("A Space deck's session", () => {
  it("never has a problem or anything to save, and edits only while the doc lets it", async () => {
    const { session } = sessionOf(seededDoc());
    const snapshot = session.getSnapshot();
    assert.isNull(snapshot.problem);
    assert.isFalse(snapshot.saving);
    assert.isTrue(snapshot.canEdit);
    assert.isTrue(await session.whenSaved());
    assert.isNull(session.apply([{ type: "set_notes", slideId: "slide-a", notes: "Hi" }]));
    assert.isTrue(session.getSnapshot().canUndo);
    session.setCanEdit(false);
    const readOnly = session.getSnapshot();
    assert.isFalse(readOnly.canEdit);
    assert.isFalse(readOnly.canUndo);
    assert.strictEqual(
      session.apply([{ type: "set_notes", slideId: "slide-a", notes: "No" }]),
      spaceDeckReadOnly,
    );
    session.undo();
    assert.strictEqual(session.getSnapshot().deck.slides[0]?.notes, "Hi");
  });

  it("refuses an edit as soon as the doc session's say turns, before setCanEdit", () => {
    const ydoc = seededDoc();
    const deck = makeSpaceDeck(ydoc);
    let allowed = true;
    const session = makeSpaceSlidesSession({
      deck,
      canEdit: true,
      canEditNow: () => allowed,
      uploadImage: () => Promise.reject(new Error("never asked")),
    });
    assert.isNull(session.apply([{ type: "set_notes", slideId: "slide-a", notes: "Hi" }]));
    allowed = false;
    const before = Y.encodeStateVector(ydoc);
    assert.strictEqual(
      session.apply([{ type: "set_notes", slideId: "slide-a", notes: "No" }]),
      spaceDeckReadOnly,
    );
    session.undo();
    assert.deepStrictEqual(Y.encodeStateVector(ydoc), before);
    assert.strictEqual(deck.deck().slides[0]?.notes, "Hi");
  });

  it("keeps the objects of slides an edit did not change", () => {
    const { deck } = sessionOf(seededDoc());
    const before = deck.deck();
    assert.strictEqual(deck.deck(), before);
    assert.isNull(deck.apply([{ type: "set_notes", slideId: "slide-b", notes: "Changed" }]));
    const after = deck.deck();
    assert.notStrictEqual(after, before);
    assert.strictEqual(after.slides[0], before.slides[0]);
    assert.notStrictEqual(after.slides[1], before.slides[1]);
  });

  it("takes a picture as one of the doc's images, at the first format, shown at once", async () => {
    const ydoc = seededDoc();
    const imageId = "8b4c55d6-61ac-4c7a-9f56-1c0c3ab0f001";
    const uploads: Array<Uint8Array> = [];
    const { session } = sessionOf(ydoc, (bytes) => {
      uploads.push(bytes);
      return Promise.resolve({
        ok: true,
        imageId,
        contentType: "image/png",
        width: 64,
        height: 48,
      });
    });
    const bytes = new Uint8Array([137, 80, 78, 71]);
    const answer = await session.addImage(new File([bytes], "p.png", { type: "image/png" }), {
      adds: 1,
    });
    assert.deepStrictEqual(answer, { ok: true, assetId: imageId, size: { width: 64, height: 48 } });
    assert.deepStrictEqual(Array.from(uploads[0] ?? []), Array.from(bytes));
    const taken = session.getSnapshot();
    assert.match(taken.addedImages[imageId]?.dataUrl ?? "", /^data:image\/png;base64,/);
    assert.isTrue(taken.pictureIds.has(imageId));
    assert.isNull(
      session.apply([
        {
          type: "add_element",
          slideId: "slide-b",
          element: newStudioSlideImage(`el-${crypto.randomUUID()}`, imageId, {
            width: 64,
            height: 48,
          }),
        },
      ]),
    );
    assert.deepStrictEqual(formatMarkers(ydoc), []);
    assert.deepStrictEqual(collectDeckImageIdsFromYjsUpdate(Y.encodeStateAsUpdate(ydoc)), [
      imageId,
    ]);
    const doc = { accountId: ada.id, workspaceId: "w", docId: "d" };
    assert.deepStrictEqual(spaceDeckPictureAddresses(session.getSnapshot().deck, doc), {
      [imageId]: docImageUrl({ ...doc, imageId }),
    });
  });

  it("refuses a picture that is not one, too large, past the deck's limit, or refused upstream", async () => {
    const refusal = "Full.";
    const { session } = sessionOf(seededDoc(), () =>
      Promise.resolve({ ok: false, message: refusal }),
    );
    assert.deepStrictEqual(await session.addImage(picture("image/svg+xml"), { adds: 1 }), {
      ok: false,
      message: studioSlideImageRefusals.notAPicture,
    });
    assert.deepStrictEqual(
      await session.addImage(picture("image/png", studioMaxSlideImageBytes + 1), { adds: 1 }),
      { ok: false, message: studioSlideImageRefusals.tooLarge },
    );
    assert.deepStrictEqual(
      await session.addImage(picture("image/png"), { adds: studioMaxDocumentAssets + 1 }),
      { ok: false, message: studioSlideImageRefusals.tooMany },
    );
    assert.deepStrictEqual(await session.addImage(picture("image/png"), { adds: 1 }), {
      ok: false,
      message: refusal,
    });
  });
});

const notes = (key: string | undefined, text: string, across?: true) =>
  [
    [{ type: "set_notes" as const, slideId: "slide-a", notes: text }],
    key === undefined
      ? undefined
      : { mergeKey: key, ...(across === undefined ? {} : { mergeAcrossPauses: across }) },
  ] as const;

describe("A Space deck's undo steps", () => {
  it("joins edits with one key close together, and splits them by key or by a pause", () => {
    let time = 1_000;
    const deck = makeSpaceDeck(seededDoc(), { now: () => time });
    const notesNow = () => deck.deck().slides[0]?.notes;
    deck.apply(...notes("notes", "H"));
    time += 100;
    deck.apply(...notes("notes", "Hi"));
    time += spaceDeckMergeWindowMs;
    deck.apply(...notes("notes", "Hi there"));
    time += spaceDeckMergeWindowMs * 10;
    deck.apply(...notes("notes", "Hi there!", true));
    deck.apply(...notes("other", "Hi there!?"));
    deck.apply(...notes(undefined, "Hi there!?."));
    assert.isTrue(deck.undo());
    assert.strictEqual(notesNow(), "Hi there!?");
    assert.isTrue(deck.undo());
    assert.strictEqual(notesNow(), "Hi there!");
    // The pause split "Hi" from "Hi there"; across pauses "!" joined it.
    assert.isTrue(deck.undo());
    assert.strictEqual(notesNow(), "Hi");
    assert.isTrue(deck.undo());
    assert.isUndefined(notesNow());
    assert.isFalse(deck.canUndo());
    assert.isTrue(deck.redo());
    assert.strictEqual(notesNow(), "Hi");
  });
});

const state = (overrides: Partial<DocSessionState>): DocSessionState => ({
  sessionId: "s",
  accountId: ada.id,
  workspaceId: "w",
  docId: "d",
  status: "connecting",
  role: "edit",
  canEdit: true,
  unsupportedFormat: false,
  synced: false,
  unsentCount: 0,
  unsentConflict: null,
  hasUnsentRescue: false,
  problem: null,
  sizeLimit: "under",
  ...overrides,
});

describe("A Space deck's page", () => {
  it("loads, shows, or fails as a workbook's does, and shows an emptied deck once synced", () => {
    const base = { error: null, everReady: false };
    assert.strictEqual(deckPageViewOf({ ...base, state: null, slideCount: 0 }), "loading");
    assert.strictEqual(
      deckPageViewOf({ ...base, state: state({ status: "connecting" }), slideCount: 2 }),
      "ready",
    );
    assert.strictEqual(
      deckPageViewOf({ ...base, state: state({ status: "live", synced: true }), slideCount: 0 }),
      "ready",
    );
    assert.strictEqual(
      deckPageViewOf({ ...base, state: state({ status: "offline" }), slideCount: 0 }),
      "failed",
    );
    // Connected, but the room's copy not here yet: an empty copy is not an emptied deck.
    assert.strictEqual(
      deckPageViewOf({ ...base, state: state({ status: "live", synced: false }), slideCount: 0 }),
      "loading",
    );
    // Ended: whatever the copy holds is all there is (the frame says why).
    for (const status of ["deleted", "access-ended", "closed"] as const) {
      assert.strictEqual(
        deckPageViewOf({ ...base, state: state({ status, synced: false }), slideCount: 0 }),
        "ready",
      );
    }
    assert.strictEqual(
      deckPageViewOf({ error: "No.", everReady: false, state: null, slideCount: 0 }),
      "failed",
    );
    assert.strictEqual(
      deckPageViewOf({ error: "No.", everReady: true, state: null, slideCount: 0 }),
      "ready",
    );
  });
});

/**
 * Every module `entry` reaches through relative imports, and every package
 * it names, read from the source: what an agent's process and its document
 * tools can call at all.
 */
const reachedFrom = (entries: ReadonlyArray<string>) => {
  const files = new Set<string>();
  const packages = new Set<string>();
  const pending = [...entries];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (files.has(file)) continue;
    files.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(
      /(?:import|export)\s[^;]*?from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g,
    )) {
      const specifier = match[1] ?? match[2]!;
      if (specifier.startsWith(".")) pending.push(path.resolve(path.dirname(file), specifier));
      else packages.add(specifier);
    }
  }
  return { files: [...files], packages: [...packages] };
};

describe("Agents and Space decks", () => {
  it("no agent tool can read or change a deck in the workspace", () => {
    const src = path.resolve(import.meta.dirname, "../src");
    // The agent's process, and main's side of its tools: Studio's own library, and of the workspace
    // only what `StudioWorkspace` reads, which has no call that changes something.
    const { files, packages } = reachedFrom(
      [
        "runner/index.ts",
        "main/studio/RunnerSupervisor.ts",
        "main/studio/studioDispatch.ts",
        "main/studio/studioDocumentOps.ts",
        "main/studio/studioZekeTools.ts",
        "main/studio/studioFileOperations.ts",
      ].map((file) => path.join(src, file)),
    );
    assert.isAbove(files.length, 20);
    const reached = files.map((file) => path.relative(src, file));
    const workspaceSide = reached.filter(
      (file) =>
        file.startsWith("main/docs/") ||
        file.startsWith("main/cache/") ||
        file.startsWith("renderer/") ||
        file === "main/ServerApi.ts" ||
        file.startsWith("main/serverApi/"),
    );
    assert.deepStrictEqual(workspaceSide, []);
    // Publishing to a Space and copying from one are the person's, never an agent's.
    const spaceSide = [
      "main/studio/studioPublish.ts",
      "main/studio/studioPublishIpcHandlers.ts",
      "main/studio/studioPrivateCopy.ts",
      "main/studio/studioPrivateCopyIpcHandlers.ts",
    ];
    assert.isTrue(spaceSide.every((file) => existsSync(path.join(src, file))));
    assert.deepStrictEqual(
      reached.filter((file) => spaceSide.includes(file)),
      [],
    );
    // `@zeke/doc-format` is allowed: pure format code (no network, no storage) Studio's private docs use.
    assert.deepStrictEqual(
      packages.filter((name) => /^@zeke\/(?:doc-sync|doc-editor|db)(?:\/|$)/.test(name)),
      [],
    );
    // Its document tools are Studio's own (six for documents, two for their history), over Studio's own files.
    assert.sameMembers(
      getStudioDocumentToolSchemas().map((tool) => tool.name),
      Object.values(studioDocumentToolNames),
    );
    assert.strictEqual(studioDocumentToolSchemas.length, 8);
  });
});
