import {
  type DeckCommentAnchorPlace,
  readDeckCommentAnchors,
  writeDeckToYDoc,
  applyDeckCommentAnchorToYDoc,
} from "@zeke/doc-format/deckEditing";
import {
  defaultStudioSlideTheme,
  type StudioSlideElement,
  type StudioSlidesDeck,
  studioSlideHeight,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { newStudioSlideChart } from "@zeke/shared/studioSlidesCharts";
import {
  newStudioSlideImage,
  newStudioSlideLine,
  newStudioSlideShape,
  newStudioSlideTextBox,
} from "@zeke/shared/studioSlidesObjects";
import { newStudioSlideTable } from "@zeke/shared/studioSlidesTables";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { DocCommentEncoded } from "../src/docsIpc.ts";
import { anchoredCommentsView } from "../src/renderer/lib/anchoredComments.ts";
import {
  buildSlideCommentAnchor,
  bytesToBase64,
  deckCommentRules,
  deckCommentsView,
  removedAnchorLabel,
  slideCommentAnchorLabel,
  slideCommentPinOf,
  slideCommentPinPoint,
  slideCommentUnderlineOf,
  slideObjectLabel,
  slideTextPinOffsetPx,
} from "../src/renderer/lib/deckComments.ts";
import { slideTextCaretOf } from "../src/renderer/lib/deckPresence.ts";

/**
 * A deck's comments as the panel and canvas list them
 * (`anchoredComments.ts`, `deckComments.ts`): numbered per slide in
 * reading order, never dropped once their anchor is gone, pinned where
 * the slide draws their object or text, and labelled by what they are on.
 */

const commentOf = (id: string, resolved = false, quote = ""): DocCommentEncoded => ({
  _tag: "DocComment",
  id,
  docId: "doc-1",
  authorId: "u-ada",
  authorName: "Ada Lovelace",
  authorImage: null,
  quote,
  body: `About ${id}`,
  mentionedUserIds: [],
  targetBlockId: null,
  resolvedAt: resolved ? "2026-12-01T10:00:00.000Z" : null,
  resolvedByUserId: resolved ? "u-ada" : null,
  resolvedByName: resolved ? "Ada Lovelace" : null,
  createdAt: "2026-12-01T09:00:00.000Z",
  replies: [],
});

const textBox = {
  ...newStudioSlideTextBox("el-text"),
  x: 100,
  y: 300,
  width: 480,
  height: 80,
  paragraphs: [{ runs: [{ text: "Hello world" }] }],
} satisfies StudioSlideElement;
const topShape = {
  ...newStudioSlideShape("el-top", "rect", defaultStudioSlideTheme),
  x: 600,
  y: 40,
  width: 200,
  height: 100,
} satisfies StudioSlideElement;
const leftShape = {
  ...newStudioSlideShape("el-left", "rect", defaultStudioSlideTheme),
  x: 20,
  y: 40,
  width: 200,
  height: 100,
} satisfies StudioSlideElement;

const deck: StudioSlidesDeck = {
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    { id: "slide-a", elements: [textBox, topShape, leftShape] },
    { id: "slide-b", elements: [] },
  ],
};

const place = (
  slideId: string,
  elementId: string | null = null,
  range: DeckCommentAnchorPlace["range"] = null,
): DeckCommentAnchorPlace => ({ slideId, elementId, range });

const ydocOf = () => {
  const ydoc = new Y.Doc();
  writeDeckToYDoc(ydoc, deck);
  return ydoc;
};

/** Bytes from base64, as the server reads an anchor. */
const decoded = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

const label = (input: Partial<Parameters<typeof slideCommentAnchorLabel>[0]>) =>
  slideCommentAnchorLabel({
    place: place("slide-a"),
    quote: "",
    element: undefined,
    slideNumber: null,
    ...input,
  });

describe("a deck's comments by slide", () => {
  const comments = [
    commentOf("c-text"),
    commentOf("c-top"),
    commentOf("c-gone"),
    commentOf("c-slide"),
    commentOf("c-left"),
    commentOf("c-b"),
    commentOf("c-resolved", true),
    commentOf("c-resolved-gone", true),
  ];
  const anchors = new Map([
    ["c-text", place("slide-a", "el-text", { from: 6, to: 11 })],
    ["c-top", place("slide-a", "el-top")],
    ["c-slide", place("slide-a")],
    ["c-left", place("slide-a", "el-left")],
    ["c-b", place("slide-b")],
    ["c-resolved", place("slide-a", "el-top")],
  ]);

  it("numbers a slide's open pins in reading order: top to bottom, then left to right", () => {
    const view = deckCommentsView(comments, anchors, deck, "slide-a");
    expect(view.currentOpen.map((thread) => [thread.comment.id, thread.pinNumber])).toEqual([
      // The slide as a whole first, with no pin.
      ["c-slide", null],
      // Both shapes' tops are at 40: left before right.
      ["c-left", 1],
      ["c-top", 2],
      ["c-text", 3],
    ]);
    expect(view.currentResolved.map((thread) => thread.comment.id)).toEqual(["c-resolved"]);
    expect(view.currentResolved[0]?.pinNumber).toBeNull();
  });

  it("lists every slide in the deck's order, then the comments whose anchor is gone", () => {
    const view = deckCommentsView(comments, anchors, deck, "slide-b");
    expect(
      view.allOpen.map((group) => [group.scopeId, group.threads.map((t) => t.comment.id)]),
    ).toEqual([
      ["slide-a", ["c-slide", "c-left", "c-top", "c-text"]],
      ["slide-b", ["c-b"]],
      [null, ["c-gone"]],
    ]);
    expect(view.allOpen.at(-1)?.threads[0]).toMatchObject({ anchor: null, pinNumber: null });
    expect(
      view.allResolved.map((group) => [group.scopeId, group.threads.map((t) => t.comment.id)]),
    ).toEqual([
      ["slide-a", ["c-resolved"]],
      [null, ["c-resolved-gone"]],
    ]);
    expect(view.currentOpen.map((thread) => thread.comment.id)).toEqual(["c-b"]);
  });

  it("counts the whole deck's open comments, those without an anchor included", () => {
    expect(deckCommentsView(comments, anchors, deck, "slide-a").counts).toEqual({
      open: 6,
      openInScope: 4,
      resolved: 2,
      resolvedInScope: 1,
    });
    expect(deckCommentsView(comments, anchors, deck, null).counts).toEqual({
      open: 6,
      openInScope: 0,
      resolved: 2,
      resolvedInScope: 0,
    });
    expect(deckCommentsView([], new Map(), deck, "slide-a").allOpen).toEqual([]);
  });

  it("numbers each part on its own, whatever kind of document places it", () => {
    // A workbook's cells, say: by sheet, then row, then column.
    const cells = new Map([
      ["c-1", { sheet: "s2", row: 1, col: 0 }],
      ["c-2", { sheet: "s1", row: 4, col: 2 }],
      ["c-3", { sheet: "s1", row: 4, col: 1 }],
      ["c-4", { sheet: "s2", row: 0, col: 3 }],
    ]);
    const view = anchoredCommentsView(
      ["c-1", "c-2", "c-3", "c-4"].map((id) => commentOf(id)),
      cells,
      {
        scopeOf: (cell) => cell.sheet,
        scopeOrder: ["s1", "s2"],
        compareAnchors: (a, b) => a.row - b.row || a.col - b.col,
      },
      "s2",
    );
    expect(view.currentOpen.map((t) => [t.comment.id, t.pinNumber])).toEqual([
      ["c-4", 1],
      ["c-1", 2],
    ]);
    expect(view.allOpen.flatMap((group) => group.threads.map((t) => t.pinNumber))).toEqual([
      1, 2, 1, 2,
    ]);
  });

  it("puts an object this copy of the deck lacks yet after the pinned ones", () => {
    const rules = deckCommentRules(deck);
    expect(rules.compareAnchors(place("slide-a", "el-new"), place("slide-a", "el-top"))).toBe(1);
    expect(rules.compareAnchors(place("slide-a"), place("slide-a", "el-new"))).toBeLessThan(0);
  });
});

describe("a new comment's anchor", () => {
  it("names a slide, an object, or a text range in base64 the room accepts", () => {
    const ydoc = ydocOf();
    expect(
      buildSlideCommentAnchor(ydoc, { slideId: "slide-a", elementId: null, text: null }),
    ).toEqual({ kind: "slide", slideId: "slide-a" });
    expect(
      buildSlideCommentAnchor(ydoc, { slideId: "slide-a", elementId: "el-top", text: null }),
    ).toEqual({ kind: "slide", slideId: "slide-a", elementId: "el-top" });
    const onText = buildSlideCommentAnchor(ydoc, {
      slideId: "slide-a",
      elementId: "el-text",
      text: { from: 6, to: 11 },
    });
    expect(onText).toMatchObject({ kind: "slide", slideId: "slide-a", elementId: "el-text" });
    const range = onText?.range;
    if (range === undefined) throw new Error("No range.");
    expect(range.start).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);

    // What the room does with it: decode the base64 and anchor the comment.
    expect(
      applyDeckCommentAnchorToYDoc(
        ydoc,
        {
          slideId: "slide-a",
          elementId: "el-text",
          range: { start: decoded(range.start), end: decoded(range.end) },
        },
        "c-text",
      ),
    ).not.toBeNull();
    expect(readDeckCommentAnchors(ydoc).get("c-text")).toEqual(
      place("slide-a", "el-text", { from: 6, to: 11 }),
    );
  });

  it("is null for a slide, object or text that is not in the deck", () => {
    const ydoc = ydocOf();
    for (const selection of [
      { slideId: "slide-gone", elementId: null, text: null },
      { slideId: "slide-a", elementId: "el-gone", text: null },
      { slideId: "slide-a", elementId: "el-top", text: { from: 0, to: 2 } },
      { slideId: "slide-a", elementId: "el-text", text: { from: 4, to: 4 } },
    ]) {
      expect(buildSlideCommentAnchor(ydoc, selection)).toBeNull();
    }
  });

  it("encodes bytes as base64 with no Buffer", () => {
    const bytes = Uint8Array.from([0, 1, 2, 250, 255, 128]);
    expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
    expect(bytesToBase64(new Uint8Array())).toBe("");
  });
});

describe("where a comment's pin is drawn", () => {
  it("is an object's top right corner, turned with it", () => {
    expect(slideCommentPinPoint(topShape, place("slide-a", "el-top"))).toEqual({ x: 800, y: 40 });
    const turned = { ...topShape, rotation: 90 };
    // A box 200 by 100 centred on (700, 90), a quarter turn clockwise: its top right is at the bottom right.
    const pin = slideCommentPinPoint(turned, place("slide-a", "el-top"));
    expect(pin?.x).toBeCloseTo(750);
    expect(pin?.y).toBeCloseTo(190);
    expect(slideCommentPinOf(turned, place("slide-a", "el-top"), 0.5)).toEqual(pin);
  });

  it("is the end of a text comment's last line, offset on screen and turned with the box", () => {
    const range = { from: 6, to: 11 };
    const rects = slideTextCaretOf(textBox, { anchor: 6, head: 11 }).range;
    const last = rects.at(-1)!;
    expect(slideCommentUnderlineOf(textBox, range)).toEqual({
      frame: { x: 100, y: 300, width: 480, height: 80, rotation: 0 },
      rects,
    });
    const at = place("slide-a", "el-text", range);
    expect(slideCommentPinPoint(textBox, at)).toEqual({ x: last.x + last.width, y: last.y });
    const scale = 0.5;
    const pin = slideCommentPinOf(textBox, at, scale);
    expect(pin?.x).toBeCloseTo(last.x + last.width + slideTextPinOffsetPx.x / scale);
    expect(pin?.y).toBeCloseTo(last.y + slideTextPinOffsetPx.y / scale);

    const turned = { ...textBox, rotation: 180 };
    const turnedPin = slideCommentPinPoint(turned, at);
    // Half a turn about the box's centre (340, 340).
    expect(turnedPin?.x).toBeCloseTo(680 - (last.x + last.width));
    expect(turnedPin?.y).toBeCloseTo(680 - last.y);
  });

  it("has no pin on the slide as a whole, and no underline on an object that is not text", () => {
    expect(slideCommentPinPoint(textBox, place("slide-a"))).toBeNull();
    expect(slideCommentUnderlineOf(topShape, { from: 0, to: 1 })).toBeNull();
  });
});

describe("what a comment's card says it is on", () => {
  it("quotes text, names an object's kind, and the slide by where it is read", () => {
    expect(label({ place: place("slide-a", "el-text", { from: 0, to: 5 }), quote: "Hello" })).toBe(
      "On “Hello”",
    );
    expect(
      label({
        place: place("slide-a", "el-text", { from: 0, to: 5 }),
        quote: "  A  very long\nquote that goes on and on past what a label shows ",
      }),
    ).toBe("On “A very long quote that goes on and on…”");
    expect(label({ place: place("slide-a", "el-top"), element: topShape })).toBe("On the shape");
    expect(label({ place: place("slide-a") })).toBe("On this slide");
    expect(label({ place: place("slide-a"), slideNumber: 3 })).toBe("On Slide 3");
    expect(label({ place: null })).toBe(removedAnchorLabel);
  });

  it("names each kind of object", () => {
    expect(slideObjectLabel(textBox)).toBe("On the text box");
    expect(slideObjectLabel(newStudioSlideImage("i", "asset-1", { width: 10, height: 10 }))).toBe(
      "On the image",
    );
    expect(slideObjectLabel(newStudioSlideTable("t", 2, 2))).toBe("On the table");
    expect(slideObjectLabel(newStudioSlideChart("c", "column"))).toBe("On the chart");
    expect(slideObjectLabel(newStudioSlideLine("l", defaultStudioSlideTheme))).toBe("On the line");
    expect(slideObjectLabel(undefined)).toBe("On the object");
  });
});
