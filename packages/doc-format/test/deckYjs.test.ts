import {
  defaultStudioSlideTheme,
  replaceSlideInDeck,
  studioMaxElementsPerSlide,
  studioMaxSlideNotesLength,
  studioMaxSlides,
  studioMaxSlideTextLength,
  studioMaxSlideTextParagraphs,
  type StudioSlide,
  type StudioSlideElement,
  type StudioSlidesDeck,
  type StudioSlideTextElement,
} from "@zeke/shared/studioSlides";
import { validateSlideElement } from "@zeke/shared/studioSlidesElementValidation";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  deckFromYjsUpdate,
  deckRootNames,
  deckToYjsUpdate,
  readDeckFromYDoc,
  writeDeckToYDoc,
} from "../src/deck.ts";
import { propertyOfPath, readDeckFromYDocWithin } from "../src/deckYjsRead.ts";
import { yMapAt, yTextAt } from "../src/yjsEntries.ts";
import { denseDeck, everyObjectDeck, everyObjectSlide, validDeck } from "./deckFixtures.ts";

/**
 * A Space deck's Yjs layout (`deckYjsLayout.ts`): the conversion both ways,
 * how it is stored, and that concurrent edits to one element's different
 * properties, and concurrent typing in one text box, both survive.
 */

const docOf = (deck: StudioSlidesDeck): Y.Doc => {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, deckToYjsUpdate(deck));
  return ydoc;
};

/** Two people holding `deck`, each with their own copy. */
const twoCopies = (deck: StudioSlidesDeck) => {
  const base = deckToYjsUpdate(deck);
  const copies = [new Y.Doc(), new Y.Doc()] as const;
  for (const copy of copies) Y.applyUpdate(copy, base);
  return copies;
};

/** Each copy's changes applied to the other, as the room relays them. */
const exchange = (a: Y.Doc, b: Y.Doc) => {
  const fromA = Y.encodeStateAsUpdate(a, Y.encodeStateVector(b));
  const fromB = Y.encodeStateAsUpdate(b, Y.encodeStateVector(a));
  Y.applyUpdate(a, fromB);
  Y.applyUpdate(b, fromA);
};

/** `ydoc`'s deck with `change` made to the element `elementId` of `slideId`, written back. */
const editElement = (
  ydoc: Y.Doc,
  slideId: string,
  elementId: string,
  change: (element: StudioSlideElement) => StudioSlideElement,
) => {
  const before = readDeckFromYDoc(ydoc);
  writeDeckToYDoc(
    ydoc,
    replaceSlideInDeck(before, slideId, (slide) => ({
      ...slide,
      elements: slide.elements.map((element) =>
        element.id === elementId ? change(element) : element,
      ),
    })),
    before,
  );
};

const textOf = (deck: StudioSlidesDeck, slideId: string, elementId: string) => {
  const element = deck.slides
    .find((slide) => slide.id === slideId)
    ?.elements.find((candidate) => candidate.id === elementId);
  if (element?.kind !== "text") throw new Error(`No text box ${elementId}.`);
  return element;
};

const withParagraphs = (
  paragraphs: StudioSlideTextElement["paragraphs"],
): ((element: StudioSlideElement) => StudioSlideElement) => {
  return (element) => (element.kind === "text" ? { ...element, paragraphs } : element);
};

const must = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new Error(`No ${what}.`);
  return value;
};

const slideMap = (ydoc: Y.Doc, slideId: string) =>
  must(yMapAt(ydoc.getMap<unknown>(deckRootNames.slides), slideId), slideId);

const elementsOf = (ydoc: Y.Doc, slideId: string) =>
  must(yMapAt(slideMap(ydoc, slideId), "elements"), "elements");

const elementMap = (ydoc: Y.Doc, slideId: string, elementId: string) =>
  must(yMapAt(elementsOf(ydoc, slideId), elementId), elementId);

const textAt = (map: Y.Map<unknown>, key: string) => must(yTextAt(map, key), key);

const deckOfSlides = (ids: ReadonlyArray<string>): StudioSlidesDeck =>
  validDeck({ ...everyObjectDeck, slides: ids.map((id) => ({ id, elements: [] })) });

/** `ydoc`'s deck with its slides changed by `change`, written back. */
const withSlides = (ydoc: Y.Doc, change: (slides: Array<StudioSlide>) => Array<StudioSlide>) => {
  const before = readDeckFromYDoc(ydoc);
  writeDeckToYDoc(ydoc, { ...before, slides: change([...before.slides]) }, before);
};

const move = (from: number, to: number) => (slides: Array<StudioSlide>) => {
  const [moved] = slides.splice(from, 1);
  slides.splice(to, 0, moved!);
  return slides;
};

const setNotes = (ydoc: Y.Doc, notes: string) =>
  withSlides(ydoc, (slides) =>
    slides.map((slide) => (slide.id === "slide-blank" ? { ...slide, notes } : slide)),
  );

/** A table with the first cell of its second row set to `value`. */
const editCell = (value: string) => (element: StudioSlideElement) =>
  element.kind === "table"
    ? {
        ...element,
        rows: element.rows.map((row, r) => (r === 1 ? [value, ...row.slice(1)] : row)),
      }
    : element;

/** Counts the updates `write` makes `ydoc` send. */
const updatesOf = (ydoc: Y.Doc, write: () => void) => {
  let count = 0;
  const count1 = () => {
    count += 1;
  };
  ydoc.on("update", count1);
  write();
  ydoc.off("update", count1);
  return count;
};

describe("converting a deck to its Yjs layout and back", () => {
  it("gives an equal deck: theme, size, backgrounds, rotation, layer order, every object", () => {
    expect(deckFromYjsUpdate(deckToYjsUpdate(everyObjectDeck))).toEqual(everyObjectDeck);
  });

  it("gives an equal dense deck of 80 slides", () => {
    const deck = denseDeck(80);
    expect(deckFromYjsUpdate(deckToYjsUpdate(deck))).toEqual(deck);
  });

  it("keeps the element order as the layer order, whatever the zIndex or id order", () => {
    const deck = validDeck({
      ...everyObjectDeck,
      slides: [
        {
          id: "s",
          elements: ["z", "a", "m"].map((id, index) => ({
            id,
            kind: "shape",
            shape: "rect",
            x: index,
            y: 0,
            width: 10,
            height: 10,
            ...(id === "a" ? { zIndex: -5 } : {}),
          })),
        },
      ],
    });
    expect(
      deckFromYjsUpdate(deckToYjsUpdate(deck)).slides[0]?.elements.map((element) => element.id),
    ).toEqual(["z", "a", "m"]);
  });

  it("stores each element property as its own entry, text as Y.Text, a table's grid and a chart as one value", () => {
    const ydoc = docOf(everyObjectDeck);
    const shape = elementMap(ydoc, "slide-every", "el-shape");
    expect(shape.get("rotation")).toBe(15);
    expect(shape.get("fill")).toBe("#c9a227");
    expect(shape.get("label")).toEqual({
      text: "Launch",
      color: "#ffffff",
      fontSize: 20,
      fontWeight: "bold",
      align: "right",
    });
    expect(shape.has("id")).toBe(false);

    expect(textAt(elementMap(ydoc, "slide-every", "el-text"), "paragraphs").toDelta()).toEqual([
      { insert: "Revenue " },
      { insert: "grew", attributes: { bold: true, color: "#c9a227" } },
      { insert: " 24% ", attributes: { italic: true, underline: true } },
      { insert: "🚀 fast\n\nFirst point" },
      { insert: "\n", attributes: { bullet: true } },
      { insert: "Second ", attributes: { bold: true } },
      { insert: "point" },
      { insert: "\n", attributes: { bullet: true } },
    ]);

    const table = elementMap(ydoc, "slide-every", "el-table");
    expect(table.get("tableGrid")).toEqual({
      rows: [
        ["Region", "Q1", "Q2"],
        ["North", "120", "140"],
        ["South", "90", "110"],
      ],
      columnWidths: [2, 1, 1],
      columnAligns: ["left", "right", "center"],
      cellFills: [
        [null, null, null],
        ["#ffeeaa", null, null],
        [null, null, "#eef2f7"],
      ],
    });
    expect(table.get("headerFill")).toBe("#1d2b44");
    expect(table.has("rows")).toBe(false);
    const chart = elementMap(ydoc, "slide-every", "el-chart");
    expect(chart.get("chartContent")).toMatchObject({ chartId: "chart-revenue" });
    expect(chart.has("chart")).toBe(false);

    const slide = slideMap(ydoc, "slide-every");
    expect(slide.get("notes")).toBeInstanceOf(Y.Text);
    expect(slide.get("background")).toEqual(everyObjectSlide.background);
    const order = slide.get("elementOrder");
    expect(order instanceof Y.Array ? order.toArray() : null).toEqual(
      everyObjectSlide.elements.map((element) => element.id),
    );
    expect(ydoc.getMap(deckRootNames.meta).toJSON()).toEqual({
      schemaVersion: 2,
      width: 1280,
      height: 720,
      theme: everyObjectDeck.theme,
    });
  });

  it("keeps an empty text box and an empty paragraph apart", () => {
    const read = deckFromYjsUpdate(deckToYjsUpdate(everyObjectDeck));
    expect(textOf(read, "slide-section", "el-empty-box").paragraphs).toEqual([]);
    expect(textOf(read, "slide-every", "el-text").paragraphs[1]).toEqual({ runs: [] });
  });

  it("reads empty notes as none, as Studio stores them", () => {
    const ydoc = docOf(everyObjectDeck);
    const notes = textAt(slideMap(ydoc, "slide-every"), "notes");
    notes.delete(0, notes.length);
    expect(readDeckFromYDoc(ydoc).slides[0]).not.toHaveProperty("notes");
  });

  it("reads an empty document as a deck with no slides and the default theme", () => {
    const deck = readDeckFromYDoc(new Y.Doc());
    expect(deck.slides).toEqual([]);
    expect(deck.theme).toEqual(defaultStudioSlideTheme);
  });

  it("writes nothing when the deck it is given is the one it holds", () => {
    const ydoc = docOf(everyObjectDeck);
    expect(updatesOf(ydoc, () => writeDeckToYDoc(ydoc, everyObjectDeck))).toBe(0);
    expect(
      updatesOf(ydoc, () => writeDeckToYDoc(ydoc, readDeckFromYDoc(ydoc), readDeckFromYDoc(ydoc))),
    ).toBe(0);
  });
});

describe("a deck document with entries not of the layout", () => {
  it("skips them instead of failing, the same on every client", () => {
    const ydoc = docOf(everyObjectDeck);
    const slides = ydoc.getMap<unknown>(deckRootNames.slides);
    ydoc.transact(() => {
      slides.set("not-a-map", "slide");
      slides.set("bad id/../x", new Y.Map());
      ydoc.getArray<unknown>(deckRootNames.slideOrder).push([42, "missing", "not-a-map"]);
      ydoc.getMap(deckRootNames.meta).set("theme", { accent: "red", background: "#000000" });
      const shape = elementMap(ydoc, "slide-every", "el-shape");
      // An optional property that does not check is left out; the element stays.
      shape.set("fill", "not a colour");
      shape.set("strokeWidth", 1e9);
      shape.set("futureProperty", { anything: true });
      // An element whose position does not check is not read.
      elementMap(ydoc, "slide-every", "el-line").set("x", Number.NaN);
      // An image without a picture is not read.
      elementMap(ydoc, "slide-every", "el-image").delete("assetId");
      // Version 1 text on a stored text box is not Studio's to migrate here.
      elementMap(ydoc, "slide-every", "el-text").set("text", "old text");
      slideMap(ydoc, "slide-every").set("layout", "madeUp");
      slideMap(ydoc, "slide-blank").set("title", "x".repeat(500));
    });
    const deck = readDeckFromYDoc(ydoc);
    // A theme part that does not check takes the default theme's, as Studio's does.
    expect(deck.theme).toEqual({ ...defaultStudioSlideTheme, background: "#000000" });
    expect(deck.slides.map((slide) => slide.id)).toEqual([
      "slide-every",
      "slide-blank",
      "slide-section",
    ]);
    const [every, blank] = deck.slides;
    expect(every).not.toHaveProperty("layout");
    expect(blank).not.toHaveProperty("title");
    expect(every?.elements.map((element) => element.id)).toEqual([
      "el-text",
      "el-shape",
      "el-table",
      "el-chart",
    ]);
    const original = everyObjectSlide.elements[1];
    if (original?.kind !== "shape") throw new Error("The fixture's second element is a shape.");
    const { fill: _fill, strokeWidth: _strokeWidth, ...shape } = original;
    expect(every?.elements[1]).toStrictEqual(shape);
    expect(textOf(deck, "slide-every", "el-text").paragraphs).toHaveLength(4);
  });

  it("keeps an entry it does not know through edits of the element", () => {
    const ydoc = docOf(everyObjectDeck);
    elementMap(ydoc, "slide-every", "el-shape").set("futureProperty", 7);
    editElement(ydoc, "slide-every", "el-shape", (element) => ({ ...element, x: 5 }));
    expect(elementMap(ydoc, "slide-every", "el-shape").get("futureProperty")).toBe(7);
    expect(elementMap(ydoc, "slide-every", "el-shape").get("x")).toBe(5);
  });

  it("drops what a text box holds that Studio refuses: control characters, embeds, bad colours", () => {
    const ydoc = docOf(everyObjectDeck);
    const text = textAt(elementMap(ydoc, "slide-section", "el-section-title"), "paragraphs");
    ydoc.transact(() => {
      text.insert(0, "A\u0001\rB", { color: "red", bold: "yes" });
      text.insertEmbed(1, { image: "x" });
    });
    expect(textOf(readDeckFromYDoc(ydoc), "slide-section", "el-section-title").paragraphs).toEqual([
      { runs: [{ text: "ABNext: plans" }] },
    ]);
  });

  it("reads text after the last line break as one more paragraph", () => {
    const ydoc = docOf(everyObjectDeck);
    const text = textAt(elementMap(ydoc, "slide-section", "el-section-title"), "paragraphs");
    text.insert(text.length, "tail");
    expect(textOf(readDeckFromYDoc(ydoc), "slide-section", "el-section-title").paragraphs).toEqual([
      { runs: [{ text: "Next: plans" }] },
      { runs: [{ text: "tail" }] },
    ]);
  });
});

describe("a document past Studio Slides' limits", () => {
  it("reads at most its limit of slides and of elements on a slide, the same ones every time", () => {
    const ydoc = docOf(denseDeck(6));
    const deck = readDeckFromYDocWithin(ydoc, { slides: 4, elementsPerSlide: 2 });
    expect(deck.slides.map((slide) => slide.id)).toEqual([
      "slide-1",
      "slide-2",
      "slide-3",
      "slide-4",
    ]);
    expect(deck.slides[0]?.elements.map((element) => element.id)).toEqual([
      "slide-1-title",
      "slide-1-body",
    ]);
  });

  it("reads a huge, repetitive slide order once per id", () => {
    const ydoc = docOf(denseDeck(3));
    ydoc
      .getArray<string>(deckRootNames.slideOrder)
      .push(Array.from({ length: 50_000 }, (_, index) => `slide-${(index % 3) + 1}`));
    expect(readDeckFromYDoc(ydoc).slides.map((slide) => slide.id)).toEqual([
      "slide-1",
      "slide-2",
      "slide-3",
    ]);
  });

  it("cuts text and notes at Studio's limits, never between the halves of a character", () => {
    const ydoc = docOf(everyObjectDeck);
    const text = textAt(elementMap(ydoc, "slide-section", "el-section-title"), "paragraphs");
    const notes = textAt(slideMap(ydoc, "slide-blank"), "notes");
    ydoc.transact(() => {
      text.delete(0, text.length);
      text.insert(0, `${"a".repeat(studioMaxSlideTextLength - 1)}😀 more\n`);
      notes.insert(0, `${"n".repeat(studioMaxSlideNotesLength - 1)}😀`);
    });
    const deck = readDeckFromYDoc(ydoc);
    expect(textOf(deck, "slide-section", "el-section-title").paragraphs).toEqual([
      { runs: [{ text: "a".repeat(studioMaxSlideTextLength - 1) }] },
    ]);
    expect(deck.slides[1]?.notes).toBe("n".repeat(studioMaxSlideNotesLength - 1));
    expect(validDeck(deck)).toEqual(deck);
  });

  it("keeps a full text box's bullets and the empty paragraphs after it", () => {
    const full = "a".repeat(studioMaxSlideTextLength);
    const paragraphs: StudioSlideTextElement["paragraphs"] = [
      { runs: [{ text: full }], bullet: true },
      { runs: [] },
      { runs: [], bullet: true },
    ];
    const deck = validDeck({
      ...everyObjectDeck,
      slides: [
        {
          id: "full",
          elements: [{ id: "box", kind: "text", x: 0, y: 0, width: 100, height: 100, paragraphs }],
        },
      ],
    });
    expect(deckFromYjsUpdate(deckToYjsUpdate(deck))).toEqual(deck);
    expect(textOf(deckFromYjsUpdate(deckToYjsUpdate(deck)), "full", "box").paragraphs).toEqual(
      paragraphs,
    );
  });

  it("leaves out characters past the limit, but not the paragraph ends after them", () => {
    const ydoc = docOf(everyObjectDeck);
    const text = textAt(elementMap(ydoc, "slide-section", "el-section-title"), "paragraphs");
    ydoc.transact(() => {
      text.delete(0, text.length);
      text.insert(0, "a".repeat(studioMaxSlideTextLength + 5));
      text.insert(text.length, "\n", { bullet: true });
      text.insert(text.length, "more", { bullet: null });
      text.insert(text.length, "\n", { bullet: true });
      text.insert(text.length, "\n", { bullet: null });
    });
    const read = textOf(readDeckFromYDoc(ydoc), "slide-section", "el-section-title");
    expect(read.paragraphs).toEqual([
      { runs: [{ text: "a".repeat(studioMaxSlideTextLength) }], bullet: true },
      { runs: [], bullet: true },
      { runs: [] },
    ]);
    expect(problemsOf(read)).toEqual([]);
  });

  it("reads paragraph ends past the character limit only up to the paragraph limit", () => {
    const ydoc = docOf(everyObjectDeck);
    const text = textAt(elementMap(ydoc, "slide-section", "el-section-title"), "paragraphs");
    ydoc.transact(() => {
      text.delete(0, text.length);
      text.insert(0, "a".repeat(studioMaxSlideTextLength));
      text.insert(text.length, "\n".repeat(studioMaxSlideTextParagraphs + 5), { bullet: true });
    });
    const read = textOf(readDeckFromYDoc(ydoc), "slide-section", "el-section-title");
    expect(read.paragraphs).toHaveLength(studioMaxSlideTextParagraphs);
    expect(read.paragraphs[0]).toEqual({
      runs: [{ text: "a".repeat(studioMaxSlideTextLength) }],
      bullet: true,
    });
    expect(read.paragraphs.at(-1)).toEqual({ runs: [], bullet: true });
    expect(problemsOf(read)).toEqual([]);
  });

  it("reads each element id once over the deck, at its first place", () => {
    const ydoc = docOf(everyObjectDeck);
    const elements = elementsOf(ydoc, "slide-blank");
    const copy = new Y.Map<unknown>();
    elements.set("el-shape", copy);
    for (const [key, value] of elementMap(ydoc, "slide-every", "el-shape").entries()) {
      copy.set(key, value);
    }
    const deck = readDeckFromYDoc(ydoc);
    expect(deck.slides[1]?.elements).toEqual([]);
    expect(validDeck(deck)).toEqual(deck);
  });
});

describe("two people editing one element at once", () => {
  it("keeps both when they change different properties", () => {
    const [ada, bram] = twoCopies(everyObjectDeck);
    editElement(ada, "slide-every", "el-shape", (element) => ({ ...element, x: 400, y: 50 }));
    editElement(bram, "slide-every", "el-shape", (element) =>
      element.kind === "shape" ? { ...element, fill: "#123456", rotation: 45 } : element,
    );
    exchange(ada, bram);
    const deck = readDeckFromYDoc(ada);
    expect(readDeckFromYDoc(bram)).toEqual(deck);
    expect(deck.slides[0]?.elements[1]).toMatchObject({
      x: 400,
      y: 50,
      fill: "#123456",
      rotation: 45,
    });
  });

  it("keeps both people's typing in one text box, and a format set at the same time", () => {
    const [ada, bram] = twoCopies(everyObjectDeck);
    editElement(
      ada,
      "slide-section",
      "el-section-title",
      withParagraphs([{ runs: [{ text: "Up next: plans" }] }]),
    );
    editElement(
      bram,
      "slide-section",
      "el-section-title",
      withParagraphs([
        { runs: [{ text: "Next" }, { text: ": plans for 2027", bold: true }] },
        { runs: [{ text: "Owner: Bram" }], bullet: true },
      ]),
    );
    exchange(ada, bram);
    const deck = readDeckFromYDoc(ada);
    expect(readDeckFromYDoc(bram)).toEqual(deck);
    expect(textOf(deck, "slide-section", "el-section-title").paragraphs).toEqual([
      { runs: [{ text: "Up next" }, { text: ": plans for 2027", bold: true }] },
      { runs: [{ text: "Owner: Bram" }], bullet: true },
    ]);
  });

  it("writes a format change as formatting, so typing in the same words survives", () => {
    const [ada, bram] = twoCopies(everyObjectDeck);
    editElement(
      ada,
      "slide-section",
      "el-section-title",
      withParagraphs([{ runs: [{ text: "Next: plans", italic: true }] }]),
    );
    editElement(
      bram,
      "slide-section",
      "el-section-title",
      withParagraphs([{ runs: [{ text: "Next: new plans" }] }]),
    );
    exchange(ada, bram);
    // The new words sit inside the words made italic, so they read italic too.
    expect(textOf(readDeckFromYDoc(ada), "slide-section", "el-section-title").paragraphs).toEqual([
      { runs: [{ text: "Next: new plans", italic: true }] },
    ]);
    expect(readDeckFromYDoc(bram)).toEqual(readDeckFromYDoc(ada));
  });

  it("ends both with one table when both edit it at once: the last write wins for the grid", () => {
    const [ada, bram] = twoCopies(everyObjectDeck);
    editElement(ada, "slide-every", "el-table", editCell("Northwest"));
    editElement(bram, "slide-every", "el-table", (element) =>
      element.kind === "table" ? { ...editCell("Nord")(element), headerFill: "#000000" } : element,
    );
    exchange(ada, bram);
    const deck = readDeckFromYDoc(ada);
    expect(readDeckFromYDoc(bram)).toEqual(deck);
    const table = deck.slides[0]?.elements.find((element) => element.id === "el-table");
    if (table?.kind !== "table") throw new Error("The table is gone.");
    expect(["Northwest", "Nord"]).toContain(table.rows[1]?.[0]);
    expect(table.headerFill).toBe("#000000");
  });
});

describe("two people changing a deck's slides at once", () => {
  it("keeps both moves of different slides", () => {
    const [ada, bram] = twoCopies(deckOfSlides(["a", "b", "c", "d", "e"]));
    withSlides(ada, move(0, 4));
    withSlides(bram, move(3, 1));
    exchange(ada, bram);
    const ids = readDeckFromYDoc(ada).slides.map((slide) => slide.id);
    expect(readDeckFromYDoc(bram).slides.map((slide) => slide.id)).toEqual(ids);
    expect(ids).toEqual(["d", "b", "c", "e", "a"]);
  });

  it("keeps both slides two people add at once", () => {
    const [ada, bram] = twoCopies(deckOfSlides(["a", "b"]));
    withSlides(ada, (slides) => [...slides, { id: "from-ada", elements: [] }]);
    withSlides(bram, (slides) => [{ id: "from-bram", elements: [] }, ...slides]);
    exchange(ada, bram);
    expect(readDeckFromYDoc(ada).slides.map((slide) => slide.id)).toEqual([
      "from-bram",
      "a",
      "b",
      "from-ada",
    ]);
  });

  it("keeps a slide deleted while someone else moves it or edits it", () => {
    const base = validDeck({
      ...everyObjectDeck,
      slides: [...everyObjectDeck.slides, { id: "last", elements: [] }],
    });
    const [ada, bram] = twoCopies(base);
    withSlides(ada, (slides) => slides.filter((slide) => slide.id !== "slide-every"));
    withSlides(bram, move(0, 3));
    editElement(bram, "slide-every", "el-shape", (element) => ({ ...element, x: 1 }));
    exchange(ada, bram);
    const deck = readDeckFromYDoc(ada);
    expect(readDeckFromYDoc(bram)).toEqual(deck);
    expect(deck.slides.map((slide) => slide.id)).toEqual(["slide-blank", "slide-section", "last"]);
  });

  it("keeps an element deleted while someone else edits it", () => {
    const [ada, bram] = twoCopies(everyObjectDeck);
    withSlides(ada, (slides) =>
      slides.map((slide) =>
        slide.id === "slide-every"
          ? { ...slide, elements: slide.elements.filter((element) => element.id !== "el-shape") }
          : slide,
      ),
    );
    editElement(bram, "slide-every", "el-shape", (element) => ({ ...element, x: 1 }));
    exchange(ada, bram);
    expect(
      readDeckFromYDoc(bram).slides[0]?.elements.some((element) => element.id === "el-shape"),
    ).toBe(false);
  });

  it("keeps both people's speaker notes typed at once", () => {
    const [ada, bram] = twoCopies(everyObjectDeck);
    setNotes(ada, "Ada's point.");
    exchange(ada, bram);
    setNotes(ada, "Ada's point. Then the demo.");
    setNotes(bram, "Intro. Ada's point.");
    exchange(ada, bram);
    expect(readDeckFromYDoc(ada).slides[1]?.notes).toBe("Intro. Ada's point. Then the demo.");
    expect(readDeckFromYDoc(bram)).toEqual(readDeckFromYDoc(ada));
  });

  it("removes a property set to nothing, and the text of a box that is no longer text", () => {
    const ydoc = docOf(everyObjectDeck);
    editElement(ydoc, "slide-every", "el-shape", (element) => {
      const { rotation: _rotation, groupId: _groupId, ...rest } = element;
      return rest;
    });
    const shape = elementMap(ydoc, "slide-every", "el-shape");
    expect(shape.has("rotation")).toBe(false);
    expect(shape.has("groupId")).toBe(false);
    editElement(ydoc, "slide-section", "el-section-title", (element) => ({
      id: element.id,
      kind: "shape",
      shape: "ellipse",
      x: element.x,
      y: element.y,
      width: element.width,
      height: element.height,
    }));
    expect(elementMap(ydoc, "slide-section", "el-section-title").has("paragraphs")).toBe(false);
    expect(readDeckFromYDoc(ydoc).slides[2]?.elements[0]).toMatchObject({ kind: "shape" });
  });
});

/** The ids `slideId`'s element order lists, as stored. */
const elementOrderOf = (ydoc: Y.Doc, slideId: string) => {
  const order = slideMap(ydoc, slideId).get("elementOrder");
  if (!(order instanceof Y.Array)) throw new Error(`No element order on ${slideId}.`);
  const ids: ReadonlyArray<unknown> = order.toArray();
  return ids;
};

/** A slide `id` of `elements` small boxes. */
const boxesSlide = (id: string, elements: number): StudioSlide => ({
  id,
  elements: Array.from({ length: elements }, (_, index) => ({
    id: `${id}-box-${index}`,
    kind: "shape",
    shape: "rect",
    x: index,
    y: 0,
    width: 10,
    height: 10,
  })),
});

/** The ids of the elements `ydoc` reads on `slideId`. */
const elementIdsOf = (ydoc: Y.Doc, slideId: string) =>
  readDeckFromYDoc(ydoc)
    .slides.find((slide) => slide.id === slideId)
    ?.elements.map((element) => element.id);

/** `deck` without the element `elementId`. */
const withoutElement = (deck: StudioSlidesDeck, elementId: string): StudioSlidesDeck => ({
  ...deck,
  slides: deck.slides.map((slide) => ({
    ...slide,
    elements: slide.elements.filter((element) => element.id !== elementId),
  })),
});

/** The properties `validateSlideElement` finds a problem in, as the reader names them. */
const problemsOf = (raw: unknown) => {
  const problems: Array<string> = [];
  validateSlideElement(raw, "e", {
    push: (path) => problems.push(propertyOfPath(path, "e")),
    seenElementIds: new Set(),
    seenInlineChartIds: new Set(),
    pendingChartRefs: [],
  });
  return problems;
};

describe("what the reader skips", () => {
  /** `everyObjectDeck` with its line drawn diagonally, 100 wide and 50 high. */
  const diagonalLineDeck = validDeck({
    ...everyObjectDeck,
    slides: everyObjectDeck.slides.map((slide) => ({
      ...slide,
      elements: slide.elements.map((element) =>
        element.id === "el-line" ? { ...element, width: 100, height: 50 } : element,
      ),
    })),
  });

  it("keeps a line two people flattened at once through the next edit of its slide", () => {
    const [ada, bram] = twoCopies(diagonalLineDeck);
    editElement(ada, "slide-every", "el-line", (element) => ({ ...element, height: 0 }));
    editElement(bram, "slide-every", "el-line", (element) => ({ ...element, width: 0 }));
    exchange(ada, bram);
    // Zero wide and zero high, the line is not one Studio reads.
    expect(elementIdsOf(ada, "slide-every")).not.toContain("el-line");

    editElement(ada, "slide-every", "el-shape", (element) => ({ ...element, x: 5 }));
    withSlides(bram, (slides) => slides.map((slide) => ({ ...slide, title: "Renamed" })));
    writeDeckToYDoc(ada, readDeckFromYDoc(ada));
    exchange(ada, bram);
    for (const ydoc of [ada, bram]) {
      const line = elementMap(ydoc, "slide-every", "el-line");
      expect(line.get("width")).toBe(0);
      expect(line.get("height")).toBe(0);
      expect(elementOrderOf(ydoc, "slide-every")).toEqual([
        "el-text",
        "el-shape",
        "el-line",
        "el-image",
        "el-table",
        "el-chart",
      ]);
    }
    expect(elementIdsOf(ada, "slide-every")).toContain("el-shape");
    expect(readDeckFromYDoc(bram)).toEqual(readDeckFromYDoc(ada));
  });

  it("still deletes an element it read, with or without the deck it read", () => {
    const ydoc = docOf(diagonalLineDeck);
    elementMap(ydoc, "slide-every", "el-line").set("x", Number.NaN);
    const read = readDeckFromYDoc(ydoc);
    writeDeckToYDoc(ydoc, withoutElement(read, "el-shape"), read);
    writeDeckToYDoc(ydoc, withoutElement(withoutElement(read, "el-shape"), "el-table"));
    const elements = elementsOf(ydoc, "slide-every");
    expect(elements.has("el-shape")).toBe(false);
    expect(elements.has("el-table")).toBe(false);
    expect(elements.has("el-line")).toBe(true);
    expect(elementOrderOf(ydoc, "slide-every")).toEqual([
      "el-text",
      "el-line",
      "el-image",
      "el-chart",
    ]);
  });

  it("keeps the elements and slides past Studio's limits that two people added at once", () => {
    const base = validDeck({
      ...everyObjectDeck,
      slides: [
        boxesSlide("crowded", studioMaxElementsPerSlide - 1),
        ...Array.from({ length: studioMaxSlides - 2 }, (_, index) => boxesSlide(`s${index}`, 0)),
      ],
    });
    const [ada, bram] = twoCopies(base);
    const add = (ydoc: Y.Doc, who: string) =>
      withSlides(ydoc, (slides) => [
        ...slides.map((each) =>
          each.id === "crowded"
            ? { ...each, elements: [...each.elements, { ...boxesSlide(who, 1).elements[0]! }] }
            : each,
        ),
        boxesSlide(`${who}-slide`, 0),
      ]);
    add(ada, "ada");
    add(bram, "bram");
    exchange(ada, bram);
    const deck = readDeckFromYDoc(ada);
    expect(deck.slides).toHaveLength(studioMaxSlides);
    expect(deck.slides[0]?.elements).toHaveLength(studioMaxElementsPerSlide);
    expect(readDeckFromYDoc(bram)).toEqual(deck);

    withSlides(ada, (slides) => slides.map((each) => ({ ...each, title: "Edited" })));
    writeDeckToYDoc(bram, readDeckFromYDoc(bram));
    exchange(ada, bram);
    for (const ydoc of [ada, bram]) {
      const slides = ydoc.getMap<unknown>(deckRootNames.slides);
      expect(slides.has("ada-slide") && slides.has("bram-slide")).toBe(true);
      expect(elementsOf(ydoc, "crowded").has("ada-box-0")).toBe(true);
      expect(elementsOf(ydoc, "crowded").has("bram-box-0")).toBe(true);
      expect(ydoc.getArray<unknown>(deckRootNames.slideOrder).length).toBe(studioMaxSlides + 1);
    }

    // Deleting a slide frees room for the one past the limit.
    withSlides(ada, (slides) => slides.filter((each) => each.id !== "s0"));
    expect(readDeckFromYDoc(ada).slides.map((each) => each.id)).toContain("bram-slide");
  });
});

describe("reading an element Studio's check finds a problem in", () => {
  const shape = { id: "s", kind: "shape", shape: "rect", x: 0, y: 0, width: 10, height: 10 };

  it("names a nested optional property by its own, and a required one by its name", () => {
    expect(problemsOf({ ...shape, label: { text: 7 } })).toEqual(["label"]);
    expect(problemsOf({ ...shape, width: undefined })).toEqual(["width"]);
    expect(problemsOf({ ...shape, kind: "text", paragraphs: [{ runs: [{ text: 1 }] }] })).toEqual([
      "paragraphs",
    ]);
    expect(problemsOf({ ...shape, kind: "table", rows: "x" })).toEqual(["rows"]);
    expect(problemsOf("not an element")).toEqual([""]);
  });

  it("leaves out an optional property that does not check, and skips one missing a required one", () => {
    const ydoc = docOf(everyObjectDeck);
    elementMap(ydoc, "slide-every", "el-shape").set("label", { text: 7 });
    elementMap(ydoc, "slide-every", "el-line").delete("width");
    const elements = readDeckFromYDoc(ydoc).slides[0]?.elements ?? [];
    expect(elements.map((element) => element.id)).not.toContain("el-line");
    const read = elements.find((element) => element.id === "el-shape");
    expect(read).toBeDefined();
    expect(read).not.toHaveProperty("label");
  });
});

describe("how long reading a deck at Studio's limits takes", () => {
  it("reads 100 slides of 80 elements each in linear time", () => {
    const slides = studioMaxSlides;
    const perSlide = studioMaxElementsPerSlide;
    const deck = validDeck({
      ...everyObjectDeck,
      slides: Array.from({ length: slides }, (_, slide) => boxesSlide(`slide-${slide}`, perSlide)),
    });
    const ydoc = docOf(deck);
    readDeckFromYDoc(ydoc);
    // CPU time, not wall-clock: CI runs every package's suite at once, which stretched
    // wall-clock time here past 400 ms. Vitest's default forks pool gives this file its
    // own process, so the count is this read's alone.
    const before = process.cpuUsage();
    const read = readDeckFromYDoc(ydoc);
    const spent = process.cpuUsage(before);
    const cpuMs = (spent.user + spent.system) / 1_000;
    expect(read.slides.flatMap((slide) => slide.elements)).toHaveLength(slides * perSlide);
    // About 13 ms on a laptop; copying the deck's ids for each element took about 500.
    expect(cpuMs).toBeLessThan(300);
  });
});
