import { docKindFormatVersions, docStartFormatVersion } from "@zeke/shared/docRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import {
  studioMaxElementsPerSlide,
  studioMaxSlides,
  type StudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  collectDeckImageIdsFromYjsUpdate,
  deckFormatVersionKey,
  deckFromYjsUpdate,
  deckRootNames,
  deckSearchTextMaxLength,
  deckToYjsUpdate,
  extractDeckBlocks,
  inspectDeckUpdateFormat,
  readDeckFromYDoc,
  rewriteDeckImageIdsInYjsUpdate,
  writeDeckToYDoc,
} from "../src/deck.ts";
import { yMapAt } from "../src/yjsEntries.ts";
import { denseDeck, everyObjectDeck, validDeck } from "./deckFixtures.ts";

/**
 * What the server reads in a deck's Yjs state (`deckReading.ts`,
 * `deckMediaYjs.ts`): its text for search, the format an update needs,
 * and its pictures' image ids; and how large a dense deck is.
 */

/** A slide holding one text box of `text`. */
const longSlide = (id: string, text: string) => ({
  id,
  elements: [
    {
      id: `${id}-text`,
      kind: "text",
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      paragraphs: [{ runs: [{ text }] }],
    },
  ],
});

describe("a deck's readable copy", () => {
  it("is one paragraph block per slide: title, objects' text bottom layer first, then notes", () => {
    expect(extractDeckBlocks(everyObjectDeck)).toEqual([
      {
        blockId: "slide-every",
        kind: "paragraph",
        position: 0,
        text: [
          "Quarterly review",
          "Revenue grew 24% 🚀 fast",
          "First point",
          "Second point",
          "Launch",
          "The launch team on stage",
          "Region\tQ1\tQ2",
          "North\t120\t140",
          "South\t90\t110",
          "Revenue by region",
          "In thousands",
          "Q1\tQ2",
          "North\tSouth",
          "Open with the headline.\nThen walk the table.\tPause for questions.",
        ].join("\n"),
      },
      { blockId: "slide-blank", kind: "paragraph", position: 1, text: "" },
      { blockId: "slide-section", kind: "paragraph", position: 2, text: "Next: plans" },
    ]);
  });

  it("keeps a table's cells one row each, whatever line breaks they hold", () => {
    const deck = validDeck({
      ...everyObjectDeck,
      slides: [
        {
          id: "s",
          elements: [
            {
              id: "t",
              kind: "table",
              x: 0,
              y: 0,
              width: 100,
              height: 100,
              rows: [["a\nb", "c\td"]],
            },
          ],
        },
      ],
    });
    expect(extractDeckBlocks(deck)[0]?.text).toBe("a b\tc d");
  });

  it("keeps at most deckSearchTextMaxLength characters over all slides, never half a character", () => {
    const deck = validDeck({
      ...everyObjectDeck,
      slides: [
        // Five full slides leave five characters, which end inside the emoji.
        ...Array.from({ length: 5 }, (_, index) => longSlide(`s${index}`, "x".repeat(19_999))),
        longSlide("s5", "yyyy😀"),
        longSlide("s6", "after"),
        longSlide("s7", "past the limit"),
      ],
    });
    const blocks = extractDeckBlocks(deck);
    const total = blocks.reduce((sum, block) => sum + block.text.length, 0);
    expect(total).toBe(deckSearchTextMaxLength);
    expect(blocks[5]?.text).toBe("yyyy");
    expect(blocks[6]?.text).toBe("a");
    expect(blocks[7]?.text).toBe("");
  });
});

/** A deck update that sets the meta entry `key` to `value`. */
const announcing = (key: string, value: unknown = true) => {
  const ydoc = new Y.Doc();
  ydoc.getMap(deckRootNames.meta).set(key, value);
  return Y.encodeStateAsUpdate(ydoc);
};

describe("the stored format a deck update needs", () => {
  it("is the first for the deck layout and for any plain Yjs", () => {
    expect(inspectDeckUpdateFormat(deckToYjsUpdate(everyObjectDeck))).toEqual({
      empty: false,
      requiredFormatVersion: docStartFormatVersion,
    });
    expect(inspectDeckUpdateFormat(Y.encodeStateAsUpdate(new Y.Doc()))).toEqual({
      empty: true,
      requiredFormatVersion: docStartFormatVersion,
    });
    expect(inspectDeckUpdateFormat(Uint8Array.from([255, 1, 2]))).toBeNull();
  });

  it("is the version an update announces when this code knows it", () => {
    expect(
      inspectDeckUpdateFormat(announcing(deckFormatVersionKey(docKindFormatVersions.slides))),
    ).toEqual({ empty: false, requiredFormatVersion: docKindFormatVersions.slides });
  });

  it("refuses an update announcing a version this code does not know, or not a version", () => {
    for (const version of [docKindFormatVersions.slides + 1, 2 ** 53 - 1, Number.MAX_VALUE]) {
      expect(inspectDeckUpdateFormat(announcing(deckFormatVersionKey(version)))).toBeNull();
    }
    for (const key of ["formatVersion", "formatVersion.0", "formatVersion.01", "formatVersion.x"]) {
      expect(inspectDeckUpdateFormat(announcing(key))).toBeNull();
    }
    const known = deckFormatVersionKey(docKindFormatVersions.slides);
    for (const value of [false, 1, "true", null, [true]]) {
      expect(inspectDeckUpdateFormat(announcing(known, value))).toBeNull();
    }
  });

  it("refuses a later update announcing an unknown version after a known one", () => {
    const ydoc = new Y.Doc();
    const meta = ydoc.getMap(deckRootNames.meta);
    meta.set(deckFormatVersionKey(docKindFormatVersions.slides), true);
    const known = Y.encodeStateVector(ydoc);
    meta.set(deckFormatVersionKey(docKindFormatVersions.slides + 1), true);
    expect(inspectDeckUpdateFormat(Y.encodeStateAsUpdate(ydoc, known))).toBeNull();
  });

  it("does not take a workbook's format entry for a deck's", () => {
    const ydoc = new Y.Doc();
    ydoc.getMap("workbook").set(deckFormatVersionKey(docKindFormatVersions.slides + 1), true);
    expect(inspectDeckUpdateFormat(Y.encodeStateAsUpdate(ydoc))).toEqual({
      empty: false,
      requiredFormatVersion: docStartFormatVersion,
    });
  });
});

const backgroundId = "8b4c55d6-61ac-4c7a-9f56-1c0c3ab0f001";
const imageId = "8b4c55d6-61ac-4c7a-9f56-1c0c3ab0f002";

describe("a deck's pictures", () => {
  it("are collected once each, in slide order, from backgrounds and image elements", () => {
    const deck = validDeck({
      ...everyObjectDeck,
      slides: [
        ...everyObjectDeck.slides,
        {
          id: "again",
          background: { assetId: imageId },
          elements: [
            {
              id: "again-image",
              kind: "image",
              x: 0,
              y: 0,
              width: 10,
              height: 10,
              assetId: backgroundId,
            },
          ],
        },
      ],
    });
    expect(collectDeckImageIdsFromYjsUpdate(deckToYjsUpdate(deck))).toEqual([
      backgroundId,
      imageId,
    ]);
    expect(collectDeckImageIdsFromYjsUpdate(Y.encodeStateAsUpdate(new Y.Doc()))).toEqual([]);
    expect(() => collectDeckImageIdsFromYjsUpdate(Uint8Array.from([255, 1, 2]))).toThrow(
      /Unexpected end of array/,
    );
  });

  it("are renamed by the copy's ids, and one the copy lacks is dropped, keeping all else", () => {
    const copiedImage = "0f0f0f0f-1111-4222-8333-444444444444";
    const rewritten = deckFromYjsUpdate(
      rewriteDeckImageIdsInYjsUpdate(
        deckToYjsUpdate(everyObjectDeck),
        new Map([[imageId, copiedImage]]),
      ),
    );
    const [every, ...rest] = rewritten.slides;
    const [original, ...otherOriginals] = everyObjectDeck.slides;
    expect(rest).toEqual(otherOriginals);
    // The background's picture is not one of the copy's: its colour stays.
    expect(every?.background).toEqual({ color: "#f3f5f8" });
    expect(every?.elements).toEqual(
      original?.elements.map((element) =>
        element.kind === "image" ? { ...element, assetId: copiedImage } : element,
      ),
    );

    // An image element whose picture the copy lacks is not read at all.
    const dropped = deckFromYjsUpdate(
      rewriteDeckImageIdsInYjsUpdate(deckToYjsUpdate(everyObjectDeck), new Map()),
    );
    expect(dropped.slides[0]?.elements.some((element) => element.kind === "image")).toBe(false);
    expect(dropped.slides[0]?.elements).toHaveLength(original!.elements.length - 1);
  });

  it("keeps Studio's own picture ids through a round trip", () => {
    const studio = validDeck({
      ...everyObjectDeck,
      slides: [
        {
          id: "s",
          background: { assetId: "asset-hero" },
          elements: [
            { id: "i", kind: "image", x: 0, y: 0, width: 10, height: 10, assetId: "asset-1.png" },
          ],
        },
      ],
    });
    expect(deckFromYjsUpdate(deckToYjsUpdate(studio))).toEqual(studio);
    expect(collectDeckImageIdsFromYjsUpdate(deckToYjsUpdate(studio))).toEqual([
      "asset-hero",
      "asset-1.png",
    ]);
  });
});

/** An image element's entries as the layout stores them. */
const imageEntries = (assetId: unknown, x = 0): Record<string, unknown> => ({
  kind: "image",
  x,
  y: 0,
  width: 10,
  height: 10,
  assetId,
});

/** Adds to `elements` (and to `order`, unless `listed` is false) an element of `entries`. */
const addElement = (
  elements: Y.Map<unknown>,
  order: Y.Array<unknown>,
  id: string,
  entries: Record<string, unknown>,
  listed = true,
) => {
  const element = new Y.Map<unknown>();
  elements.set(id, element);
  for (const [key, value] of Object.entries(entries)) element.set(key, value);
  if (listed) order.push([id]);
};

const mapAt = (map: Y.Map<unknown>, key: string): Y.Map<unknown> => {
  const found = yMapAt(map, key);
  if (found === undefined) throw new Error(`No ${key}.`);
  return found;
};

const slideMapOf = (ydoc: Y.Doc, id: string) =>
  mapAt(ydoc.getMap<unknown>(deckRootNames.slides), id);

const elementsAndOrderOf = (ydoc: Y.Doc, slideId: string) => {
  const slide = slideMapOf(ydoc, slideId);
  const order: unknown = slide.get("elementOrder");
  if (!(order instanceof Y.Array)) throw new Error(`No element order on ${slideId}.`);
  const elementOrder: Y.Array<unknown> = order;
  return { elements: mapAt(slide, "elements"), order: elementOrder };
};

/** The id a copy gives a picture `deckHidingPictures` holds. */
const copyOf = (id: string) => id.replace("0a000000", "0b000000");

const hiddenIds = {
  visible: "0a000000-0000-4000-8000-000000000001",
  overSlideBackground: "0a000000-0000-4000-8000-000000000002",
  overSlideImage: "0a000000-0000-4000-8000-000000000003",
  overElement: "0a000000-0000-4000-8000-000000000004",
  unreadable: "0a000000-0000-4000-8000-000000000005",
  unlisted: "0a000000-0000-4000-8000-000000000006",
};

/**
 * A full deck (Studio's limit of slides, its first slide full of
 * elements) whose document also stores pictures no reader shows: on a
 * slide and elements past the limits (one its slide's order does not
 * list, read after the listed ones), and on an image element missing its
 * width.
 */
const deckHidingPictures = () => {
  const deck = validDeck({
    ...everyObjectDeck,
    slides: Array.from({ length: studioMaxSlides }, (_unused, slide) => ({
      id: `slide-${slide}`,
      ...(slide === 1 ? { background: { assetId: hiddenIds.visible } } : {}),
      elements: Array.from({ length: slide === 0 ? studioMaxElementsPerSlide : 0 }, (_, index) => ({
        id: `slide-${slide}-box-${index}`,
        kind: "shape",
        shape: "rect",
        x: index,
        y: 0,
        width: 10,
        height: 10,
      })),
    })),
  });
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, deckToYjsUpdate(deck));
  ydoc.transact(() => {
    const crowded = elementsAndOrderOf(ydoc, "slide-0");
    addElement(crowded.elements, crowded.order, "over-image", imageEntries(hiddenIds.overElement));
    addElement(
      crowded.elements,
      crowded.order,
      "unlisted-image",
      imageEntries(hiddenIds.unlisted, 20),
      false,
    );
    const roomy = elementsAndOrderOf(ydoc, "slide-2");
    const unreadable = imageEntries(hiddenIds.unreadable);
    delete unreadable["width"];
    addElement(roomy.elements, roomy.order, "unreadable-image", unreadable);

    const over = new Y.Map<unknown>();
    ydoc.getMap<unknown>(deckRootNames.slides).set("over-slide", over);
    ydoc.getArray<unknown>(deckRootNames.slideOrder).push(["over-slide"]);
    over.set("background", { color: "#112233", assetId: hiddenIds.overSlideBackground });
    const elements = new Y.Map<unknown>();
    const order = new Y.Array<unknown>();
    over.set("elements", elements);
    over.set("elementOrder", order);
    addElement(elements, order, "over-slide-image", imageEntries(hiddenIds.overSlideImage));
  });
  return ydoc;
};

/** `ydoc`'s deck with `change` made, written back as a client would. */
const editDeck = (ydoc: Y.Doc, change: (deck: StudioSlidesDeck) => StudioSlidesDeck) => {
  const before = readDeckFromYDoc(ydoc);
  writeDeckToYDoc(ydoc, change(before), before);
};

describe("a deck's pictures no reader shows yet", () => {
  it("are collected and renamed with the others, and show under their new ids once room frees", () => {
    const ydoc = deckHidingPictures();
    const shown = readDeckFromYDoc(ydoc);
    expect(shown.slides.map((slide) => slide.id)).not.toContain("over-slide");
    expect(shown.slides[0]?.elements.map((element) => element.id)).not.toContain("over-image");
    expect(shown.slides[0]?.elements.map((element) => element.id)).not.toContain("unlisted-image");
    expect(shown.slides[2]?.elements).toEqual([]);

    const update = Y.encodeStateAsUpdate(ydoc);
    expect(collectDeckImageIdsFromYjsUpdate(update)).toEqual([
      hiddenIds.overElement,
      hiddenIds.unlisted,
      hiddenIds.visible,
      hiddenIds.unreadable,
      hiddenIds.overSlideBackground,
      hiddenIds.overSlideImage,
    ]);

    const copy = new Y.Doc();
    Y.applyUpdate(
      copy,
      rewriteDeckImageIdsInYjsUpdate(
        update,
        new Map(Object.values(hiddenIds).map((id) => [id, copyOf(id)])),
      ),
    );
    expect(collectDeckImageIdsFromYjsUpdate(Y.encodeStateAsUpdate(copy))).toEqual(
      collectDeckImageIdsFromYjsUpdate(update).map(copyOf),
    );

    // Deleting a slide and elements frees room for those past the limits.
    editDeck(copy, (deck) => ({
      ...deck,
      slides: deck.slides
        .filter((slide) => slide.id !== "slide-99")
        .map((slide) =>
          slide.id === "slide-0" ? { ...slide, elements: slide.elements.slice(2) } : slide,
        ),
    }));
    const { elements } = elementsAndOrderOf(copy, "slide-2");
    mapAt(elements, "unreadable-image").set("width", 10);
    const freed = readDeckFromYDoc(copy);
    const pictureOf = (slideId: string, elementId: string) => {
      const element = freed.slides
        .find((slide) => slide.id === slideId)
        ?.elements.find((each) => each.id === elementId);
      return element?.kind === "image" ? element.assetId : undefined;
    };
    expect(pictureOf("slide-0", "over-image")).toBe(copyOf(hiddenIds.overElement));
    expect(pictureOf("slide-2", "unreadable-image")).toBe(copyOf(hiddenIds.unreadable));
    expect(pictureOf("slide-0", "unlisted-image")).toBe(copyOf(hiddenIds.unlisted));
    const over = freed.slides.find((slide) => slide.id === "over-slide");
    expect(over?.background).toEqual({
      color: "#112233",
      assetId: copyOf(hiddenIds.overSlideBackground),
    });
    expect(pictureOf("over-slide", "over-slide-image")).toBe(copyOf(hiddenIds.overSlideImage));
  });

  it("drop, hidden or not, an id the copy lacks or that is no image id at all", () => {
    const ydoc = deckHidingPictures();
    ydoc.transact(() => {
      const { elements, order } = elementsAndOrderOf(ydoc, "slide-3");
      addElement(elements, order, "numbered", imageEntries(7));
      addElement(elements, order, "blank", imageEntries(""));
      addElement(elements, order, "shape-with-picture", {
        kind: "shape",
        shape: "rect",
        x: 0,
        y: 0,
        width: 10,
        height: 10,
        assetId: hiddenIds.visible,
      });
      slideMapOf(ydoc, "slide-4").set("background", { color: "#445566", assetId: 9 });
      slideMapOf(ydoc, "slide-5").set("background", "not a background");
    });
    const update = Y.encodeStateAsUpdate(ydoc);
    // Only non-empty strings are ids; a shape's is one, as a kind change could show it.
    expect(collectDeckImageIdsFromYjsUpdate(update)).toEqual([
      hiddenIds.overElement,
      hiddenIds.unlisted,
      hiddenIds.visible,
      hiddenIds.unreadable,
      hiddenIds.overSlideBackground,
      hiddenIds.overSlideImage,
    ]);

    const copy = new Y.Doc();
    Y.applyUpdate(
      copy,
      rewriteDeckImageIdsInYjsUpdate(update, new Map([[hiddenIds.visible, "copied"]])),
    );
    expect(collectDeckImageIdsFromYjsUpdate(Y.encodeStateAsUpdate(copy))).toEqual(["copied"]);
    const { elements } = elementsAndOrderOf(copy, "slide-3");
    const entryOf = (id: string) => mapAt(elements, id).toJSON();
    expect(entryOf("numbered")).not.toHaveProperty("assetId");
    expect(entryOf("blank")).not.toHaveProperty("assetId");
    expect(entryOf("shape-with-picture")).toHaveProperty("assetId", "copied");
    expect(slideMapOf(copy, "slide-4").get("background")).toEqual({ color: "#445566" });
    expect(slideMapOf(copy, "slide-5").get("background")).toBe("not a background");
    expect(slideMapOf(copy, "over-slide").get("background")).toEqual({ color: "#112233" });
    expect(slideMapOf(copy, "slide-1").get("background")).toEqual({ assetId: "copied" });
  });
});

describe("how large a dense deck is", () => {
  /*
   * A dense deck (`denseDeck` in `deckFixtures.ts`): per slide a title, a
   * six-bullet body with formatted words, a five-row table, a labelled
   * shape, a picture, background and notes, and a chart every fourth
   * slide; written fresh in one transaction. An edited deck keeps a small
   * record of each overwritten entry and deleted character.
   *
   * - 80 slides: 321,750 bytes, 21.45% of docMaxEncodedBytes.
   * - 100 slides (Studio's limit): 402,812 bytes, 26.85% of docMaxEncodedBytes.
   */
  it("is 321,750 bytes at 80 slides, well under the size limit and its 80% warning", () => {
    // Fix the Y.Doc clientID to a 5-byte varuint so random clientIDs (< 2^28) don't flake exact byte counts.
    const ydoc = new Y.Doc();
    ydoc.clientID = 0x1000_0000;
    try {
      writeDeckToYDoc(ydoc, denseDeck(80));
      const bytes = Y.encodeStateAsUpdate(ydoc).byteLength;
      expect(bytes).toBe(321_750);
      expect(bytes).toBeLessThan(docMaxEncodedBytes * 0.8);
    } finally {
      ydoc.destroy();
    }
  });

  it("fits at Studio's most slides", () => {
    expect(deckToYjsUpdate(denseDeck(studioMaxSlides)).byteLength).toBeLessThan(
      docMaxEncodedBytes * 0.8,
    );
  });
});
