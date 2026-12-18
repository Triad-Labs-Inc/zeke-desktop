import { replaceSlideInDeck, type StudioSlidesDeck } from "@zeke/shared/studioSlides";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  applyDeckCommentAnchorToYDoc,
  collectDeckImageIdsFromYjsUpdate,
  deckCommentAnchorFor,
  deckCommentTextRange,
  deckFormatVersionKey,
  deckFromYjsUpdate,
  deckRootNames,
  deckToYjsUpdate,
  extractDeckBlocks,
  inspectDeckUpdateFormat,
  readDeckCommentAnchors,
  readDeckFromYDoc,
  rewriteDeckImageIdsInYjsUpdate,
  stripDeckCommentAnchorsFromYjsUpdate,
  writeDeckToYDoc,
} from "../src/deck.ts";
import * as editing from "../src/deckEditing.ts";
import { yMapAt, yTextAt } from "../src/yjsEntries.ts";
import { everyObjectDeck } from "./deckFixtures.ts";

/**
 * A Space deck's comment anchors (`deckCommentAnchors.ts`): only where a
 * comment stands is in the deck, outside its slides, so readers, writers
 * and undo leave anchors alone, an anchor follows the text people type,
 * and a copy carries none.
 */

const slideId = "slide-every";
const textId = "el-text";
const shapeId = "el-shape";
const commentA = "aaaaaaaa-1111-4111-8111-111111111111";
const commentB = "bbbbbbbb-2222-4222-8222-222222222222";
const commentC = "cccccccc-3333-4333-8333-333333333333";

const docOf = (deck: StudioSlidesDeck = everyObjectDeck): Y.Doc => {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, deckToYjsUpdate(deck));
  return ydoc;
};

/** The `paragraphs` Y.Text of `elementId` on `slide`. */
const paragraphsOf = (ydoc: Y.Doc, elementId = textId, slide = slideId): Y.Text => {
  const map = yMapAt(ydoc.getMap<unknown>(deckRootNames.slides), slide);
  const elements = map === undefined ? undefined : yMapAt(map, "elements");
  const element = elements === undefined ? undefined : yMapAt(elements, elementId);
  const text = element === undefined ? undefined : yTextAt(element, "paragraphs");
  if (text === undefined) throw new Error(`No text box ${elementId}.`);
  return text;
};

/** `deck` with the text box's first paragraph replaced by `text`. */
const retyped = (deck: StudioSlidesDeck, text: string): StudioSlidesDeck =>
  replaceSlideInDeck(deck, slideId, (slide) => ({
    ...slide,
    elements: slide.elements.map((element) =>
      element.id === textId && element.kind === "text"
        ? {
            ...element,
            paragraphs: [{ runs: [{ text }] }, ...element.paragraphs.slice(1)],
          }
        : element,
    ),
  }));

const withoutElement = (deck: StudioSlidesDeck, elementId: string): StudioSlidesDeck =>
  replaceSlideInDeck(deck, slideId, (slide) => ({
    ...slide,
    elements: slide.elements.filter((element) => element.id !== elementId),
  }));

/** The text between `from` and `to` of the text box's paragraphs. */
const textOf = (ydoc: Y.Doc, range: { from: number; to: number } | null) =>
  range === null ? null : paragraphsOf(ydoc).toJSON().slice(range.from, range.to);

/** `ydoc` with a slide, an object and a text anchor (on "grew"). */
const anchoredDoc = () => {
  const ydoc = docOf();
  const paragraphs = paragraphsOf(ydoc);
  expect(paragraphs.toJSON().slice(8, 12)).toBe("grew");
  expect(applyDeckCommentAnchorToYDoc(ydoc, { slideId }, commentA)).not.toBeNull();
  expect(
    applyDeckCommentAnchorToYDoc(ydoc, { slideId, elementId: shapeId }, commentB),
  ).not.toBeNull();
  expect(
    applyDeckCommentAnchorToYDoc(
      ydoc,
      { slideId, elementId: textId, range: deckCommentTextRange(paragraphs, 8, 12) },
      commentC,
    ),
  ).not.toBeNull();
  return ydoc;
};

const containsText = (bytes: Uint8Array, text: string) =>
  Buffer.from(bytes).toString("latin1").includes(text);

describe("anchoring a comment on a deck", () => {
  it("writes only the anchor, outside the slides, and reads back where each stands", () => {
    const ydoc = docOf();
    const deckBefore = readDeckFromYDoc(ydoc);
    const slidesBefore = ydoc.getMap(deckRootNames.slides).toJSON();
    const base = Y.encodeStateAsUpdate(ydoc);
    const paragraphs = paragraphsOf(ydoc);
    const updates: Array<Uint8Array> = [];
    ydoc.on("update", (update: Uint8Array) => updates.push(update));

    const delta = applyDeckCommentAnchorToYDoc(
      ydoc,
      { slideId, elementId: textId, range: deckCommentTextRange(paragraphs, 8, 12) },
      commentC,
    );
    expect(delta).not.toBeNull();
    expect(updates).toHaveLength(1);
    expect(updates[0]).toEqual(delta);

    // The delta, applied to another copy of the deck, adds only the anchor.
    const other = new Y.Doc();
    Y.applyUpdate(other, base);
    Y.applyUpdate(other, delta!);
    expect(readDeckFromYDoc(other)).toEqual(deckBefore);
    expect(other.getMap(deckRootNames.slides).toJSON()).toEqual(slidesBefore);
    expect([...other.getMap(deckRootNames.commentAnchors).keys()]).toEqual([commentC]);
    expect(readDeckCommentAnchors(other)).toEqual(
      new Map([[commentC, { slideId, elementId: textId, range: { from: 8, to: 12 } }]]),
    );
    expect(readDeckFromYDoc(ydoc)).toEqual(deckBefore);
  });

  it("reads slide, object and text anchors", () => {
    const ydoc = anchoredDoc();
    const places = readDeckCommentAnchors(ydoc);
    expect(places.get(commentA)).toEqual({ slideId, elementId: null, range: null });
    expect(places.get(commentB)).toEqual({ slideId, elementId: shapeId, range: null });
    expect(textOf(ydoc, places.get(commentC)?.range ?? null)).toBe("grew");
  });

  it("refuses a target that is not in the deck, leaving it untouched", () => {
    const ydoc = docOf();
    const paragraphs = paragraphsOf(ydoc);
    const otherBox = paragraphsOf(ydoc, "el-section-title", "slide-section");
    const before = Y.encodeStateAsUpdate(ydoc);
    const range = deckCommentTextRange(paragraphs, 8, 12);
    const refused = [
      { slideId: "slide-missing" },
      { slideId, elementId: "el-missing" },
      // An object on another slide.
      { slideId, elementId: "el-section-title" },
      // A range needs a text box.
      { slideId, range },
      { slideId, elementId: shapeId, range },
      // Both ends in another box, or one end each.
      { slideId, elementId: textId, range: deckCommentTextRange(otherBox, 0, 4) },
      {
        slideId,
        elementId: textId,
        range: { start: range.start, end: deckCommentTextRange(otherBox, 0, 4).end },
      },
      // Empty, reversed, unreadable.
      { slideId, elementId: textId, range: deckCommentTextRange(paragraphs, 8, 8) },
      { slideId, elementId: textId, range: deckCommentTextRange(paragraphs, 12, 8) },
      {
        slideId,
        elementId: textId,
        range: { start: new Uint8Array([255, 255, 1]), end: range.end },
      },
      { slideId, elementId: textId, range: { start: new Uint8Array(), end: range.end } },
      { slideId, elementId: textId, range: { start: new Uint8Array(600), end: range.end } },
      // Ids no deck holds: too long, or a shape Studio refuses.
      { slideId: "s".repeat(129) },
      { slideId: "slide/../1" },
      { slideId: "__proto__" },
      { slideId, elementId: "x".repeat(10_000) },
    ];
    for (const anchor of refused) {
      expect(applyDeckCommentAnchorToYDoc(ydoc, anchor, commentA)).toBeNull();
    }
    expect(applyDeckCommentAnchorToYDoc(ydoc, { slideId }, "c".repeat(65))).toBeNull();
    expect(applyDeckCommentAnchorToYDoc(ydoc, { slideId }, "")).toBeNull();
    expect(Y.encodeStateAsUpdate(ydoc)).toEqual(before);
    expect(
      ydoc.share.has(deckRootNames.commentAnchors) ? readDeckCommentAnchors(ydoc).size : 0,
    ).toBe(0);
  });

  it("stores a text range's positions re-encoded, never bytes sent after them", () => {
    const ydoc = docOf();
    const paragraphs = paragraphsOf(ydoc);
    const canonical = deckCommentTextRange(paragraphs, 8, 12);
    const secret = new TextEncoder().encode("SECRET COMMENT BODY");
    const padded = (bytes: Uint8Array) => Uint8Array.from([...bytes, ...secret]);
    const delta = applyDeckCommentAnchorToYDoc(
      ydoc,
      {
        slideId,
        elementId: textId,
        range: { start: padded(canonical.start), end: padded(canonical.end) },
      },
      commentC,
    );
    expect(delta).not.toBeNull();
    expect(containsText(delta!, "SECRET")).toBe(false);
    expect(containsText(Y.encodeStateAsUpdate(ydoc), "SECRET")).toBe(false);
    const entry: unknown = ydoc.getMap(deckRootNames.commentAnchors).get(commentC);
    expect(entry).toEqual({ slideId, elementId: textId, range: canonical });
    expect(textOf(ydoc, readDeckCommentAnchors(ydoc).get(commentC)?.range ?? null)).toBe("grew");
  });

  it("never moves a comment's anchor once it has one", () => {
    const ydoc = docOf();
    expect(applyDeckCommentAnchorToYDoc(ydoc, { slideId }, commentA)).not.toBeNull();
    expect(applyDeckCommentAnchorToYDoc(ydoc, { slideId: "slide-blank" }, commentA)).toBeNull();
    expect(readDeckCommentAnchors(ydoc).get(commentA)?.slideId).toBe(slideId);
  });
});

describe("the anchor a new comment asks for", () => {
  it("names the slide, the object, or a range of a text box's text, which the room accepts", () => {
    const ydoc = docOf();
    const before = Y.encodeStateAsUpdate(ydoc);
    expect(deckCommentAnchorFor(ydoc, { slideId })).toEqual({ slideId });
    expect(deckCommentAnchorFor(ydoc, { slideId, elementId: shapeId })).toEqual({
      slideId,
      elementId: shapeId,
    });
    const onText = deckCommentAnchorFor(ydoc, { slideId, elementId: textId, from: 8, to: 12 });
    expect(onText).toEqual({
      slideId,
      elementId: textId,
      range: deckCommentTextRange(paragraphsOf(ydoc), 8, 12),
    });
    // Reading never writes the deck.
    expect(Y.encodeStateAsUpdate(ydoc)).toEqual(before);

    expect(applyDeckCommentAnchorToYDoc(ydoc, onText!, commentC)).not.toBeNull();
    expect(textOf(ydoc, readDeckCommentAnchors(ydoc).get(commentC)?.range ?? null)).toBe("grew");
  });

  it("is null for a target not in the deck or a range that is not one of a text box's text", () => {
    const ydoc = docOf();
    const length = paragraphsOf(ydoc).length;
    const refused = [
      { slideId: "slide-missing" },
      { slideId, elementId: "el-missing" },
      { slideId, elementId: "el-section-title" },
      { slideId: "slide/../1" },
      { slideId, elementId: "x".repeat(10_000) },
      // A range needs an object, both ends, and a text box.
      { slideId, from: 0, to: 4 },
      { slideId, elementId: textId, from: 8 },
      { slideId, elementId: textId, to: 12 },
      { slideId, elementId: shapeId, from: 0, to: 1 },
      // Empty, reversed, outside the text, not whole offsets.
      { slideId, elementId: textId, from: 8, to: 8 },
      { slideId, elementId: textId, from: 12, to: 8 },
      { slideId, elementId: textId, from: -1, to: 4 },
      { slideId, elementId: textId, from: 0, to: length + 1 },
      { slideId, elementId: textId, from: 0.5, to: 4 },
    ];
    for (const target of refused) expect(deckCommentAnchorFor(ydoc, target)).toBeNull();
    expect(
      deckCommentAnchorFor(ydoc, { slideId, elementId: textId, from: 0, to: length }),
    ).not.toBeNull();
  });
});

describe("a text anchor while people type", () => {
  it("follows text typed before, inside and after it, alone or at once with another", () => {
    const ydoc = anchoredDoc();
    const anchorOf = () => readDeckCommentAnchors(ydoc).get(commentC)?.range ?? null;
    const write = (text: string) => {
      const deck = readDeckFromYDoc(ydoc);
      writeDeckToYDoc(ydoc, retyped(deck, text), deck);
    };
    write("Our revenue grew 24% 🚀 fast");
    expect(textOf(ydoc, anchorOf())).toBe("grew");
    write("Our revenue grew 24% 🚀 fast, again");
    expect(textOf(ydoc, anchorOf())).toBe("grew");
    // Typed just before and just after it: outside.
    write("Our revenue really grew 24% 🚀 fast, again");
    expect(textOf(ydoc, anchorOf())).toBe("grew");
    write("Our revenue really grew! 24% 🚀 fast, again");
    expect(textOf(ydoc, anchorOf())).toBe("grew");
    write("Our revenue really gr-e-w! 24% 🚀 fast, again");
    expect(textOf(ydoc, anchorOf())).toBe("gr-e-w");

    // Another copy types in the same box while this one is offline.
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc));
    const otherDeck = readDeckFromYDoc(other);
    writeDeckToYDoc(
      other,
      retyped(otherDeck, "So: Our revenue really gr-e-w! 24% 🚀 fast, again"),
      otherDeck,
    );
    write("Our revenue really gr-e-e-w! 24% 🚀 fast, again");
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(other, Y.encodeStateVector(ydoc)));
    Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc, Y.encodeStateVector(other)));
    expect(paragraphsOf(ydoc).toJSON()).toBe(paragraphsOf(other).toJSON());
    expect(textOf(ydoc, anchorOf())).toBe("gr-e-e-w");
    expect(readDeckCommentAnchors(other)).toEqual(readDeckCommentAnchors(ydoc));
  });

  it("is left out once its text is deleted whole, or its box stops being one", () => {
    const ydoc = anchoredDoc();
    const deck = readDeckFromYDoc(ydoc);
    writeDeckToYDoc(ydoc, retyped(deck, "Revenue 24% 🚀 fast"), deck);
    expect(readDeckCommentAnchors(ydoc).has(commentC)).toBe(false);
    // The object anchor on the same box's slide stays.
    expect(readDeckCommentAnchors(ydoc).has(commentA)).toBe(true);
  });
});

describe("deleting what a comment stands on", () => {
  it("leaves out the anchors of a deleted object, then of a deleted slide", () => {
    const ydoc = anchoredDoc();
    let deck = readDeckFromYDoc(ydoc);
    writeDeckToYDoc(ydoc, withoutElement(deck, shapeId), deck);
    expect([...readDeckCommentAnchors(ydoc).keys()].toSorted()).toEqual([commentA, commentC]);
    deck = readDeckFromYDoc(ydoc);
    writeDeckToYDoc(ydoc, withoutElement(deck, textId), deck);
    expect([...readDeckCommentAnchors(ydoc).keys()]).toEqual([commentA]);
    deck = readDeckFromYDoc(ydoc);
    writeDeckToYDoc(
      ydoc,
      { ...deck, slides: deck.slides.filter((slide) => slide.id !== slideId) },
      deck,
    );
    expect(readDeckCommentAnchors(ydoc).size).toBe(0);
    // The entries stay in the map: only reading leaves them out.
    expect(ydoc.getMap(deckRootNames.commentAnchors).size).toBe(3);
  });
});

describe("undo in a deck with anchors", () => {
  it("never takes an anchor away: it is outside what undo tracks", () => {
    const ydoc = docOf();
    const origin = Symbol("edit");
    const undo = new Y.UndoManager(
      [
        ydoc.getMap(deckRootNames.meta),
        ydoc.getArray(deckRootNames.slideOrder),
        ydoc.getMap(deckRootNames.slides),
      ],
      { trackedOrigins: new Set([origin]) },
    );
    const deck = readDeckFromYDoc(ydoc);
    ydoc.transact(() => writeDeckToYDoc(ydoc, retyped(deck, "Revenue grew a lot"), deck), origin);
    // The room's anchor arrives as a remote update.
    const room = new Y.Doc();
    Y.applyUpdate(room, Y.encodeStateAsUpdate(ydoc));
    const delta = applyDeckCommentAnchorToYDoc(
      room,
      { slideId, elementId: textId, range: deckCommentTextRange(paragraphsOf(room), 8, 12) },
      commentC,
    );
    Y.applyUpdate(ydoc, delta!, "remote");
    expect(undo.undo()).not.toBeNull();
    expect(readDeckFromYDoc(ydoc)).toEqual(deck);
    expect(ydoc.getMap(deckRootNames.commentAnchors).has(commentC)).toBe(true);
    expect(textOf(ydoc, readDeckCommentAnchors(ydoc).get(commentC)?.range ?? null)).toBe("grew");
    undo.destroy();
  });
});

describe("a deck's converters with anchors", () => {
  it("read the same deck and keep the anchors through writes and picture rewrites", () => {
    const ydoc = anchoredDoc();
    const update = Y.encodeStateAsUpdate(ydoc);
    expect(deckFromYjsUpdate(update)).toEqual(everyObjectDeck);
    expect(extractDeckBlocks(deckFromYjsUpdate(update))).toEqual(
      extractDeckBlocks(everyObjectDeck),
    );
    expect(inspectDeckUpdateFormat(update)).toEqual({ empty: false, requiredFormatVersion: 1 });
    const imageIds = collectDeckImageIdsFromYjsUpdate(update);
    expect(imageIds).toEqual(collectDeckImageIdsFromYjsUpdate(deckToYjsUpdate(everyObjectDeck)));

    const rewritten = new Y.Doc();
    Y.applyUpdate(
      rewritten,
      rewriteDeckImageIdsInYjsUpdate(update, new Map(imageIds.map((id) => [id, `${id}-new`]))),
    );
    expect(readDeckCommentAnchors(rewritten)).toEqual(readDeckCommentAnchors(ydoc));

    const deck = readDeckFromYDoc(ydoc);
    writeDeckToYDoc(ydoc, { ...deck, slides: deck.slides.toReversed() }, deck);
    expect(readDeckCommentAnchors(ydoc).size).toBe(3);
  });

  it("leave a Studio deck's round trip as it was: it has no anchors", () => {
    const update = deckToYjsUpdate(everyObjectDeck);
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, update);
    expect(ydoc.share.has(deckRootNames.commentAnchors)).toBe(false);
    expect(readDeckCommentAnchors(ydoc).size).toBe(0);
    expect(deckFromYjsUpdate(update)).toEqual(everyObjectDeck);
    expect(stripDeckCommentAnchorsFromYjsUpdate(update)).toBe(update);
  });

  it("are the same from the main process's entry", () => {
    expect(editing.applyDeckCommentAnchorToYDoc).toBe(applyDeckCommentAnchorToYDoc);
    expect(editing.readDeckCommentAnchors).toBe(readDeckCommentAnchors);
    expect(editing.stripDeckCommentAnchorsFromYjsUpdate).toBe(stripDeckCommentAnchorsFromYjsUpdate);
    expect(editing.deckCommentTextRange).toBe(deckCommentTextRange);
    expect(editing.deckCommentAnchorFor).toBe(deckCommentAnchorFor);
  });
});

describe("a deck's copy without anchors", () => {
  it("keeps every slide, object, picture, note, format marker and skipped entry, and no comment id", () => {
    const ydoc = anchoredDoc();
    // A format marker, and an entry no reader knows.
    ydoc.getMap(deckRootNames.meta).set(deckFormatVersionKey(1), true);
    yMapAt(ydoc.getMap(deckRootNames.slides), slideId)?.set("futureEntry", { keep: "me" });
    const update = Y.encodeStateAsUpdate(ydoc);
    for (const commentId of [commentA, commentB, commentC]) {
      expect(containsText(update, commentId)).toBe(true);
    }

    const stripped = stripDeckCommentAnchorsFromYjsUpdate(update);
    const copy = new Y.Doc();
    Y.applyUpdate(copy, stripped);
    expect(copy.share.has(deckRootNames.commentAnchors)).toBe(false);
    expect(readDeckCommentAnchors(copy).size).toBe(0);
    for (const commentId of [commentA, commentB, commentC]) {
      expect(containsText(stripped, commentId)).toBe(false);
    }
    expect(containsText(stripped, deckRootNames.commentAnchors)).toBe(false);
    expect(readDeckFromYDoc(copy)).toEqual(readDeckFromYDoc(ydoc));
    expect(copy.getMap(deckRootNames.meta).toJSON()).toEqual(
      ydoc.getMap(deckRootNames.meta).toJSON(),
    );
    expect(copy.getMap(deckRootNames.slides).toJSON()).toEqual(
      ydoc.getMap(deckRootNames.slides).toJSON(),
    );
    expect(copy.getArray(deckRootNames.slideOrder).toJSON()).toEqual(
      ydoc.getArray(deckRootNames.slideOrder).toJSON(),
    );
    expect(paragraphsOf(copy).toDelta()).toEqual(paragraphsOf(ydoc).toDelta());
    expect(collectDeckImageIdsFromYjsUpdate(stripped)).toEqual(
      collectDeckImageIdsFromYjsUpdate(update),
    );
    expect(inspectDeckUpdateFormat(stripped)).toEqual(inspectDeckUpdateFormat(update));
  });

  it("keeps no comment id even once the anchors map was emptied", () => {
    const ydoc = anchoredDoc();
    const anchors = ydoc.getMap(deckRootNames.commentAnchors);
    anchors.clear();
    const emptied = Y.encodeStateAsUpdate(ydoc);
    // Yjs keeps a deleted entry's key: the reason the copy is rebuilt.
    expect(containsText(emptied, commentA)).toBe(true);
    const stripped = stripDeckCommentAnchorsFromYjsUpdate(emptied);
    expect(containsText(stripped, commentA)).toBe(false);
    expect(deckFromYjsUpdate(stripped)).toEqual(everyObjectDeck);
  });

  it("throws on a root the deck layout does not write, rather than guess its type", () => {
    const withMap = anchoredDoc();
    withMap.getMap("futureRoot").set("note", "kept");
    expect(() => stripDeckCommentAnchorsFromYjsUpdate(Y.encodeStateAsUpdate(withMap))).toThrow(
      /Not a deck state/,
    );
    const withText = anchoredDoc();
    withText.getText("futureText").insert(0, "bold", { bold: true });
    expect(() => stripDeckCommentAnchorsFromYjsUpdate(Y.encodeStateAsUpdate(withText))).toThrow(
      /Not a deck state/,
    );
  });

  it("throws on bytes Yjs cannot apply, and on a state without what it builds on", () => {
    expect(() => stripDeckCommentAnchorsFromYjsUpdate(Uint8Array.from([255, 1, 2, 3]))).toThrow(
      /Unexpected end/,
    );
    const ydoc = docOf();
    const before = Y.encodeStateVector(ydoc);
    const deck = readDeckFromYDoc(ydoc);
    writeDeckToYDoc(ydoc, retyped(deck, "Revenue grew a lot"), deck);
    ydoc.getMap(deckRootNames.commentAnchors).set(commentA, { slideId });
    // Only the latest changes: the typing builds on text this update lacks.
    expect(() => stripDeckCommentAnchorsFromYjsUpdate(Y.encodeStateAsUpdate(ydoc, before))).toThrow(
      /Not a whole deck state/,
    );
    // An anchor alone, after another of the same writer: it waits on that one,
    // so a copy would never see its root, and still holds its comment id.
    const anchored = docOf();
    applyDeckCommentAnchorToYDoc(anchored, { slideId }, commentA);
    const afterFirst = Y.encodeStateVector(anchored);
    applyDeckCommentAnchorToYDoc(anchored, { slideId }, commentB);
    const second = Y.encodeStateAsUpdate(anchored, afterFirst);
    expect(containsText(second, commentB)).toBe(true);
    expect(() => stripDeckCommentAnchorsFromYjsUpdate(second)).toThrow(/Not a whole deck state/);
  });
});
