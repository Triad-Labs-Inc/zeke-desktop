import { readDeckFromYDoc, writeDeckToYDoc } from "@zeke/doc-format/deckEditing";
import {
  createDefaultStudioSlidesDeck,
  renderStudioSlideSvg,
  type StudioSlide,
} from "@zeke/shared/studioSlides";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  addSlideCommand,
  applyDeckCommands,
  clampSlideIndex,
  fitSlide,
  mergeConcurrentText,
  mimeTypeOfDataUrl,
  paragraphsText,
  presentCounter,
  slideCommentPins,
  slideCounter,
  slideIndexAfterChange,
  slideTextBoxes,
  textBoxEditCommands,
} from "../src/lib/mobileSlidesModel.ts";

/** A copy holding a new deck's title slide, as a phone's copy would after a sync. */
const deckCopy = () => {
  const ydoc = new Y.Doc();
  writeDeckToYDoc(ydoc, createDefaultStudioSlidesDeck("Launch plan"));
  return ydoc;
};

const firstText = (slide: StudioSlide) => {
  const element = slide.elements.find((each) => each.kind === "text");
  if (element === undefined || element.kind !== "text") throw new Error("No text box.");
  return element;
};

describe("the phone's deck model", () => {
  it("counts slides and keeps the shown slide in the deck", () => {
    expect(slideCounter(1, 8)).toBe("2 of 8");
    expect(slideCounter(9, 8)).toBe("8 of 8");
    expect(slideCounter(0, 0)).toBe("No slides");
    expect(presentCounter(0, 3)).toBe("1 / 3");
    expect(clampSlideIndex(5, 3)).toBe(2);
    expect(clampSlideIndex(-1, 3)).toBe(0);
    const slides: ReadonlyArray<StudioSlide> = [
      { id: "a", elements: [] },
      { id: "b", elements: [] },
      { id: "c", elements: [] },
    ];
    const deck = { slides };
    expect(slideIndexAfterChange(deck, "c", 0)).toBe(2);
    expect(slideIndexAfterChange(deck, "gone", 7)).toBe(2);
  });

  it("fits a 16:9 slide in any box, portrait or landscape", () => {
    expect(fitSlide(320, 640)).toEqual({ width: 320, height: 180 });
    expect(fitSlide(1600, 450)).toEqual({ width: 800, height: 450 });
    expect(fitSlide(0, 100)).toEqual({ width: 0, height: 0 });
  });

  it("edits only the part of a text box that changed, keeping the rest and syncing as one update", () => {
    const ydoc = deckCopy();
    const slide = readDeckFromYDoc(ydoc).slides[0];
    if (slide === undefined) throw new Error("No slide.");
    const box = firstText(slide);
    expect(paragraphsText(box.paragraphs)).toBe("Launch plan");
    const commands = textBoxEditCommands(slide.id, box, "Launch day plan");
    expect(commands.map(({ type }) => type)).toEqual(["insert_text"]);
    // Another phone with the same copy, which gets only this edit's update.
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc));
    const updates: Array<Uint8Array> = [];
    ydoc.on("update", (update: Uint8Array) => updates.push(update));
    let refused: string | null = "not run";
    ydoc.transact(() => {
      refused = applyDeckCommands(ydoc, commands);
    });
    expect(refused).toBeNull();
    expect(updates).toHaveLength(1);
    const edited = readDeckFromYDoc(ydoc).slides[0];
    expect(edited === undefined ? "" : paragraphsText(firstText(edited).paragraphs)).toBe(
      "Launch day plan",
    );
    for (const update of updates) Y.applyUpdate(other, update);
    expect(readDeckFromYDoc(other).slides[0]?.elements).toEqual(edited?.elements);
  });

  it("deletes and types across paragraphs, and changes nothing for the same text", () => {
    const ydoc = deckCopy();
    const slide = readDeckFromYDoc(ydoc).slides[0];
    if (slide === undefined) throw new Error("No slide.");
    const box = firstText(slide);
    expect(textBoxEditCommands(slide.id, box, "Launch plan")).toEqual([]);
    ydoc.transact(() =>
      applyDeckCommands(ydoc, textBoxEditCommands(slide.id, box, "One\nTwo\nThree")),
    );
    const twoLines = firstText(readDeckFromYDoc(ydoc).slides[0] ?? slide);
    const commands = textBoxEditCommands(slide.id, twoLines, "One\nThree");
    expect(commands.map(({ type }) => type)).toEqual(["delete_text"]);
    ydoc.transact(() => applyDeckCommands(ydoc, commands));
    expect(paragraphsText(firstText(readDeckFromYDoc(ydoc).slides[0] ?? slide).paragraphs)).toBe(
      "One\nThree",
    );
  });

  it("writes speaker notes, adds a slide after the shown one, and lists its text boxes", () => {
    const ydoc = deckCopy();
    const first = readDeckFromYDoc(ydoc).slides[0];
    if (first === undefined) throw new Error("No slide.");
    ydoc.transact(() => {
      expect(
        applyDeckCommands(ydoc, [
          { type: "set_notes", slideId: first.id, notes: "Open with the numbers" },
          addSlideCommand(0, "slide-added"),
        ]),
      ).toBeNull();
    });
    const deck = readDeckFromYDoc(ydoc);
    expect(deck.slides.map(({ id }) => id)).toEqual([first.id, "slide-added"]);
    expect(deck.slides[0]?.notes).toBe("Open with the numbers");
    const added = deck.slides[1];
    expect(added === undefined ? [] : slideTextBoxes(added).length).toBeGreaterThan(0);
  });

  it("says why Studio refuses a command, writing nothing", () => {
    const ydoc = deckCopy();
    const before = Y.encodeStateAsUpdate(ydoc);
    const refused = applyDeckCommands(ydoc, [{ type: "remove_slide", slideId: "missing" }]);
    expect(typeof refused).toBe("string");
    expect(Y.encodeStateAsUpdate(ydoc)).toEqual(before);
  });

  it("pins open comments on their objects, and the slide's own at its corner", () => {
    const slide = readDeckFromYDoc(deckCopy()).slides[0];
    if (slide === undefined) throw new Error("No slide.");
    const box = firstText(slide);
    const pins = slideCommentPins(
      slide,
      new Map([
        ["c1", { slideId: slide.id, elementId: box.id, range: null }],
        ["c2", { slideId: slide.id, elementId: box.id, range: { from: 0, to: 3 } }],
        ["c3", { slideId: slide.id, elementId: null, range: null }],
        ["resolved", { slideId: slide.id, elementId: null, range: null }],
        ["elsewhere", { slideId: "other", elementId: null, range: null }],
      ]),
      new Set(["c1", "c2", "c3", "elsewhere"]),
    );
    expect(pins.map(({ key, commentIds }) => [key, commentIds])).toEqual([
      [box.id, ["c1", "c2"]],
      ["slide", ["c3"]],
    ]);
    for (const pin of pins) {
      expect(pin.x).toBeGreaterThan(0);
      expect(pin.x).toBeLessThan(1);
    }
  });

  it("draws a slide as SVG the phone can show", () => {
    const deck = readDeckFromYDoc(deckCopy());
    const slide = deck.slides[0];
    if (slide === undefined) throw new Error("No slide.");
    const svg = renderStudioSlideSvg({
      slide,
      theme: deck.theme,
      charts: [],
      resolvedAssets: {},
      slideIndex: 0,
    });
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain("Launch plan");
    expect(mimeTypeOfDataUrl("data:image/png;base64,AAAA")).toBe("image/png");
  });

  it("keeps UTF-16 emoji pairs intact when editing text boxes", () => {
    const ydoc = deckCopy();
    const readTitle = () => {
      const slide = readDeckFromYDoc(ydoc).slides[0]!;
      const box = slide.elements.find((each) => each.kind === "text")!;
      return { slide, box };
    };
    const { slide: s1, box: b1 } = readTitle();
    expect(applyDeckCommands(ydoc, textBoxEditCommands(s1.id, b1, "Ship 😀 today"))).toBeNull();
    const { slide: s2, box: b2 } = readTitle();
    expect(paragraphsText(b2.paragraphs)).toBe("Ship 😀 today");
    // Changing 😀 to 😁 shares the high surrogate 0xD83D; must replace the whole pair without \uFFFD.
    expect(applyDeckCommands(ydoc, textBoxEditCommands(s2.id, b2, "Ship 😁 today"))).toBeNull();
    const { box: b3 } = readTitle();
    expect(paragraphsText(b3.paragraphs)).toBe("Ship 😁 today");
    expect(paragraphsText(b3.paragraphs)).not.toContain("\uFFFD");
  });

  it("merges non-overlapping concurrent slide text edits and flags true conflicts", () => {
    expect(mergeConcurrentText("Hello world", "Hello world!", "Hello world")).toEqual({
      kind: "unchanged",
    });
    expect(mergeConcurrentText("Hello world", "Hello world!", "Hi world")).toEqual({
      kind: "merged",
      text: "Hi world!",
    });
    expect(mergeConcurrentText("Hello world", "Hi world", "Hello there")).toEqual({
      kind: "merged",
      text: "Hi there",
    });
    expect(mergeConcurrentText("Hello world", "Hello friend", "Hello team")).toEqual({
      kind: "conflict",
    });
  });
});
