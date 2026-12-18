import { docKindFormatVersions, docStartFormatVersion } from "@zeke/shared/docRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { studioMaxSlides } from "@zeke/shared/studioSlides";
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
  rewriteDeckImageIdsInYjsUpdate,
} from "../src/deck.ts";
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
    const bytes = deckToYjsUpdate(denseDeck(80)).byteLength;
    expect(bytes).toBe(321_750);
    expect(bytes).toBeLessThan(docMaxEncodedBytes * 0.8);
  });

  it("fits at Studio's most slides", () => {
    expect(deckToYjsUpdate(denseDeck(studioMaxSlides)).byteLength).toBeLessThan(
      docMaxEncodedBytes * 0.8,
    );
  });
});
