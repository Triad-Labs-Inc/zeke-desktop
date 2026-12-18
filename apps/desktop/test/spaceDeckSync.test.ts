import { assert, describe, it } from "@effect/vitest";
import { writeDeckToYDoc } from "@zeke/doc-format/deckEditing";
import { docSendDelayMillis } from "@zeke/doc-sync";
import {
  defaultStudioSlideTheme,
  type StudioSlideElement,
  type StudioSlidesDeck,
  studioSlideHeight,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { newStudioSlideChart } from "@zeke/shared/studioSlidesCharts";
import type { StudioSlidesCommand } from "@zeke/shared/studioSlidesCommands";
import { newStudioSlideShape, newStudioSlideTextBox } from "@zeke/shared/studioSlidesObjects";
import { newStudioSlideTable } from "@zeke/shared/studioSlidesTables";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { afterEach } from "vitest";
import * as Y from "yjs";
import { DocSync } from "../src/main/docs/DocSync.ts";
import {
  makeSpaceDeck,
  newSpaceDeckSlideId,
  type SpaceDeck,
} from "../src/renderer/lib/spaceDeck.ts";
import { ada as adaUser, grace as graceUser, settle } from "./accountsFakes.ts";
import { removeCacheFolders } from "./cacheFakes.ts";
import { adaWorld, openAsAda, run, type Setup, waitForState } from "./docSyncFakes.ts";
import { waitUntil } from "./liveFakes.ts";

/**
 * Two people editing one Space deck at once (#434): Ada on this computer,
 * through main's real `DocSync` and the window's copy, and Grace on
 * another, a second client of the same fake room. Each edit is a Slides
 * editor command written by `spaceDeck.ts`, as the Space's slides session
 * writes it. Once synced, both read the same deck.
 */

afterEach(removeCacheFolders);

const newElementId = () => `el-${crypto.randomUUID()}`;

const seed: StudioSlidesDeck = {
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    {
      id: "slide-a",
      title: "Plan",
      elements: [
        {
          ...newStudioSlideTextBox("el-text"),
          paragraphs: [{ runs: [{ text: "Hello world" }] }],
        },
        { ...newStudioSlideTable("el-table", 2, 2), y: 400 },
        newStudioSlideChart("el-chart", "column"),
      ],
    },
    {
      id: "slide-b",
      elements: [newStudioSlideShape("el-shape", "rect", defaultStudioSlideTheme)],
    },
  ],
};

/** A deck doc of Ada's, which Grace may edit, holding `seed` in the room. */
const deckDoc = (setup: Setup) => {
  const doc = setup.routes.addDoc(setup.engine, adaUser, "Q3 review");
  doc.kind = "slides";
  doc.access.set(graceUser.id, "edit");
  setup.room.edit(doc.id, (ydoc) => writeDeckToYDoc(ydoc, seed));
  return doc;
};

const remote = "remote";

/**
 * Ada's window: one copy fed from main's events (`useDocSession`'s part),
 * whose own edits wait in `outbox` until `send` hands them to main.
 */
const adaWindow = () => {
  const ydoc = new Y.Doc();
  const outbox: Array<Uint8Array> = [];
  ydoc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== remote) outbox.push(update);
  });
  return {
    ydoc,
    deck: makeSpaceDeck(ydoc),
    take: (update: Uint8Array) => Y.applyUpdate(ydoc, update, remote),
    send: (sessionId: string) =>
      Effect.gen(function* () {
        const docSync = yield* DocSync;
        for (const update of outbox.splice(0)) {
          yield* docSync.applyLocalUpdate(sessionId, update);
        }
        yield* settle;
        yield* TestClock.adjust(docSendDelayMillis);
        yield* settle;
      }),
  };
};

/** Applies `commands` as the editor's session does; fails the test if refused. */
const edit = (deck: SpaceDeck, commands: ReadonlyArray<StudioSlidesCommand>) => {
  const refused = deck.apply(commands);
  if (refused !== null) throw new Error(refused);
};

const elementOf = (deck: SpaceDeck, slideId: string, elementId: string) => {
  const element = deck
    .deck()
    .slides.find((slide) => slide.id === slideId)
    ?.elements.find((each) => each.id === elementId);
  if (element === undefined) throw new Error(`No element ${elementId}`);
  return element;
};

const textOf = (element: StudioSlideElement) =>
  element.kind === "text"
    ? element.paragraphs.map((paragraph) => paragraph.runs.map((piece) => piece.text).join(""))
    : [];

interface People {
  readonly ada: ReturnType<typeof adaWindow>;
  readonly grace: {
    readonly deck: SpaceDeck;
    readonly peer: ReturnType<Setup["room"]["peer"]>;
  };
  readonly setup: Setup;
  readonly docId: string;
  readonly sessionId: string;
  /** Waits until both copies hold everything the room holds. */
  readonly synced: Effect.Effect<void>;
}

/** Whether two copies hold the same edits, deletions included (an undo may only delete). */
const sameState = (a: Y.Doc, b: Y.Doc) => Y.equalSnapshots(Y.snapshot(a), Y.snapshot(b));

/**
 * Ada's window and Grace's client both open on the deck, synced; runs
 * `use`, then checks both read the same deck.
 */
const twoPeople = (use: (people: People) => Effect.Effect<void, never, DocSync>) =>
  Effect.gen(function* () {
    const setup = adaWorld();
    const doc = deckDoc(setup);
    const adaCopy = adaWindow();
    yield* run(
      setup,
      (events) =>
        Effect.gen(function* () {
          const { sessionId } = yield* openAsAda(setup, doc);
          yield* waitForState(events, "synced", (state) => state.synced && state.status === "live");
          const peer = setup.room.peer(doc.id, graceUser.id);
          const grace = { deck: makeSpaceDeck(peer.ydoc), peer };
          const room = setup.room.ydocOf(doc.id);
          const synced = waitUntil(
            "both copies the room's",
            () => sameState(adaCopy.ydoc, room) && sameState(peer.ydoc, room),
          );
          yield* waitUntil(
            "Ada's copy holds the deck",
            () => adaCopy.deck.deck().slides.length === 2,
          );
          yield* use({ ada: adaCopy, grace, setup, docId: doc.id, sessionId, synced });
          yield* synced;
          assert.deepStrictEqual(adaCopy.deck.deck(), grace.deck.deck());
        }),
      {
        onEvent: (event) =>
          Effect.sync(() => {
            if (event.kind === "snapshot" || event.kind === "update") adaCopy.take(event.update);
          }),
      },
    );
  });

describe("Two people in one Space deck", () => {
  it.effect(
    "edits to different slides and objects merge, and slides and objects added at once both stay",
    () =>
      twoPeople(({ ada, grace, sessionId, synced }) =>
        Effect.gen(function* () {
          grace.peer.disconnect();
          const graceSlide = newSpaceDeckSlideId();
          const graceBox = newElementId();
          edit(grace.deck, [
            {
              type: "update_element",
              slideId: "slide-b",
              elementId: "el-shape",
              kind: "shape",
              changes: { fill: "#c9a227" },
            },
            { type: "add_layout_slide", index: 2, slideId: graceSlide, layout: "titleAndBody" },
            {
              type: "add_element",
              slideId: "slide-a",
              element: newStudioSlideTextBox(graceBox),
            },
          ]);
          const adaSlide = newSpaceDeckSlideId();
          const adaBox = newElementId();
          edit(ada.deck, [
            {
              type: "update_element",
              slideId: "slide-b",
              elementId: "el-shape",
              kind: "shape",
              changes: { x: 40 },
            },
            { type: "add_layout_slide", index: 2, slideId: adaSlide, layout: "title" },
            { type: "add_element", slideId: "slide-a", element: newStudioSlideTextBox(adaBox) },
          ]);
          yield* ada.send(sessionId);
          grace.peer.connect();
          yield* synced;
          const deck = ada.deck.deck();
          assert.sameMembers(
            deck.slides.map((slide) => slide.id),
            ["slide-a", "slide-b", graceSlide, adaSlide],
          );
          assert.deepStrictEqual(
            deck.slides.slice(0, 2).map((slide) => slide.id),
            ["slide-a", "slide-b"],
          );
          assert.includeMembers(
            deck.slides[0]!.elements.map((element) => element.id),
            [graceBox, adaBox],
          );
          const shape = elementOf(ada.deck, "slide-b", "el-shape");
          assert.strictEqual(shape.kind === "shape" ? shape.fill : null, "#c9a227");
          assert.strictEqual(shape.x, 40);
        }),
      ),
    30_000,
  );

  it.effect(
    "two people typing and formatting in one text box both keep their text and formatting",
    () =>
      twoPeople(({ ada, grace, sessionId, synced }) =>
        Effect.gen(function* () {
          grace.peer.disconnect();
          edit(grace.deck, [
            {
              type: "insert_text",
              slideId: "slide-a",
              elementId: "el-text",
              at: { paragraph: 0, offset: 0 },
              text: "Big ",
            },
          ]);
          edit(grace.deck, [
            {
              type: "insert_text",
              slideId: "slide-a",
              elementId: "el-text",
              at: { paragraph: 0, offset: 15 },
              text: "\nSecond line",
            },
          ]);
          edit(ada.deck, [
            {
              type: "format_text",
              slideId: "slide-a",
              elementId: "el-text",
              range: { start: { paragraph: 0, offset: 6 }, end: { paragraph: 0, offset: 11 } },
              format: { bold: true },
            },
            {
              type: "insert_text",
              slideId: "slide-a",
              elementId: "el-text",
              at: { paragraph: 0, offset: 5 },
              text: ",",
            },
          ]);
          yield* ada.send(sessionId);
          grace.peer.connect();
          yield* synced;
          const box = elementOf(grace.deck, "slide-a", "el-text");
          assert.deepStrictEqual(textOf(box), ["Big Hello, world", "Second line"]);
          const runs = box.kind === "text" ? box.paragraphs[0]!.runs : [];
          assert.deepStrictEqual(
            runs.map((piece) => [piece.text, piece.bold === true]),
            [
              ["Big Hello, ", false],
              ["world", true],
            ],
          );
        }),
      ),
    30_000,
  );

  it.effect(
    "one table's cells or one chart edited by both at once: the last write wins whole",
    () =>
      twoPeople(({ ada, grace, sessionId, synced }) =>
        Effect.gen(function* () {
          grace.peer.disconnect();
          edit(grace.deck, [
            {
              type: "edit_table_cell",
              slideId: "slide-a",
              elementId: "el-table",
              row: 0,
              column: 0,
              from: 0,
              to: 0,
              text: "Region",
            },
            {
              type: "format_chart",
              slideId: "slide-a",
              elementId: "el-chart",
              changes: { title: "Grace's" },
            },
            // Another property of the same table is an entry of its own: it stays.
            {
              type: "update_element",
              slideId: "slide-a",
              elementId: "el-table",
              kind: "table",
              changes: { fontSize: 20 },
            },
          ]);
          edit(ada.deck, [
            {
              type: "edit_table_cell",
              slideId: "slide-a",
              elementId: "el-table",
              row: 1,
              column: 1,
              from: 0,
              to: 0,
              text: "42",
            },
            {
              type: "format_chart",
              slideId: "slide-a",
              elementId: "el-chart",
              changes: { title: "Ada's" },
            },
          ]);
          yield* ada.send(sessionId);
          grace.peer.connect();
          yield* synced;
          const table = elementOf(ada.deck, "slide-a", "el-table");
          const rows = table.kind === "table" ? table.rows : [];
          assert.oneOf(JSON.stringify(rows), [
            JSON.stringify([
              ["Region", ""],
              ["", ""],
            ]),
            JSON.stringify([
              ["", ""],
              ["", "42"],
            ]),
          ]);
          assert.strictEqual(table.kind === "table" ? table.fontSize : null, 20);
          const chart = elementOf(ada.deck, "slide-a", "el-chart");
          assert.oneOf(chart.kind === "chart" ? chart.chart?.title : null, ["Grace's", "Ada's"]);
        }),
      ),
    30_000,
  );

  it.effect(
    "edits made offline go on reconnect and merge with the other person's",
    () =>
      twoPeople(({ ada, grace, setup, docId, sessionId, synced }) =>
        Effect.gen(function* () {
          setup.room.hang = true;
          setup.room.closeAll(docId, 1006);
          yield* settle;
          edit(ada.deck, [
            { type: "set_notes", slideId: "slide-a", notes: "Ada's notes, offline" },
            { type: "move_slide", slideId: "slide-b", toIndex: 0 },
          ]);
          yield* ada.send(sessionId);
          edit(grace.deck, [
            {
              type: "update_element",
              slideId: "slide-a",
              elementId: "el-text",
              kind: "text",
              changes: { fontSize: 40 },
            },
          ]);
          // Nothing of Ada's reached the room while offline.
          assert.isUndefined(grace.deck.deck().slides[0]?.notes);
          setup.room.hang = false;
          yield* TestClock.adjust("16 seconds");
          yield* settle;
          yield* TestClock.adjust("5 seconds");
          yield* synced;
          const deck = grace.deck.deck();
          assert.deepStrictEqual(
            deck.slides.map((slide) => slide.id),
            ["slide-b", "slide-a"],
          );
          assert.strictEqual(deck.slides[1]?.notes, "Ada's notes, offline");
          const box = elementOf(grace.deck, "slide-a", "el-text");
          assert.strictEqual(box.kind === "text" ? box.fontSize : null, 40);
        }),
      ),
    30_000,
  );

  it.effect(
    "undo takes back only one's own edit, never the other person's",
    () =>
      twoPeople(({ ada, grace, sessionId, synced }) =>
        Effect.gen(function* () {
          const added = newSpaceDeckSlideId();
          edit(ada.deck, [{ type: "add_layout_slide", index: 2, slideId: added, layout: "title" }]);
          yield* ada.send(sessionId);
          yield* synced;
          edit(grace.deck, [{ type: "set_notes", slideId: "slide-b", notes: "Grace's" }]);
          yield* synced;
          edit(ada.deck, [
            {
              type: "update_element",
              slideId: "slide-a",
              elementId: "el-text",
              kind: "text",
              changes: { fontSize: 50 },
            },
          ]);
          yield* ada.send(sessionId);
          yield* synced;
          // Ada's undo: her font size goes back; Grace's notes stay.
          assert.isTrue(ada.deck.undo());
          yield* ada.send(sessionId);
          yield* synced;
          const box = elementOf(grace.deck, "slide-a", "el-text");
          assert.strictEqual(box.kind === "text" ? box.fontSize : null, 24);
          assert.strictEqual(grace.deck.deck().slides[1]?.notes, "Grace's");
          // Again: her slide goes too, and there is nothing more of hers.
          assert.isTrue(ada.deck.undo());
          assert.isFalse(ada.deck.canUndo());
          assert.isTrue(ada.deck.canRedo());
          yield* ada.send(sessionId);
          yield* synced;
          assert.notInclude(
            grace.deck.deck().slides.map((slide) => slide.id),
            added,
          );
          assert.strictEqual(grace.deck.deck().slides[1]?.notes, "Grace's");
          // Grace's own undo is hers alone.
          assert.isTrue(grace.deck.undo());
          yield* synced;
          assert.isUndefined(ada.deck.deck().slides[1]?.notes);
          assert.isFalse(grace.deck.canUndo());
        }),
      ),
    30_000,
  );

  it.effect(
    "both deleting the last slides at once empties the deck, and one slide can be put back",
    () =>
      twoPeople(({ ada, grace, sessionId, synced }) =>
        Effect.gen(function* () {
          grace.peer.disconnect();
          edit(grace.deck, [{ type: "remove_slide", slideId: "slide-a" }]);
          edit(ada.deck, [{ type: "remove_slide", slideId: "slide-b" }]);
          yield* ada.send(sessionId);
          grace.peer.connect();
          yield* synced;
          assert.deepStrictEqual(ada.deck.deck().slides, []);
          // An emptied deck takes no command that needs a slide…
          assert.isNotNull(ada.deck.apply([{ type: "remove_slide", slideId: "slide-a" }]));
          // …and takes one slide back, out of undo.
          const back = newSpaceDeckSlideId();
          assert.isTrue(ada.deck.addInitialSlide(back));
          assert.isFalse(ada.deck.addInitialSlide());
          yield* ada.send(sessionId);
          yield* synced;
          assert.deepStrictEqual(
            grace.deck.deck().slides.map((slide) => slide.id),
            [back],
          );
          assert.deepStrictEqual(
            grace.deck.deck().slides[0]?.elements.map((element) => element.id),
            [`${back}-title`, `${back}-subtitle`],
          );
          // Ada's undo takes back her deleted slide, never the slide put back.
          assert.isTrue(ada.deck.undo());
          yield* ada.send(sessionId);
          yield* synced;
          assert.sameMembers(
            grace.deck.deck().slides.map((slide) => slide.id),
            [back, "slide-b"],
          );
        }),
      ),
    30_000,
  );
});
