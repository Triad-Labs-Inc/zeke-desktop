import { describe, expect, it } from "vitest";
import {
  defaultStudioSlideTheme,
  type StudioSlide,
  studioMaxElementsPerSlide,
  studioMaxSlideNotesLength,
  studioMaxSlides,
  studioMaxSlideTextLength,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  type StudioSlideTextElement,
  type StudioSlideTextParagraph,
  studioSlideWidth,
  validateStudioSlidesDeck,
} from "../src/studioSlides.ts";
import {
  applyStudioSlidesCommand,
  applyStudioSlidesCommands,
  type StudioSlidesCommand,
  type StudioSlidesCommandResult,
  studioSlidesDeckOnly,
} from "../src/studioSlidesCommands.ts";

const textBox = (
  id: string,
  paragraphs: ReadonlyArray<StudioSlideTextParagraph>,
): StudioSlideTextElement => ({
  id,
  kind: "text",
  x: 100,
  y: 100,
  width: 600,
  height: 200,
  paragraphs,
});

const slide = (id: string, elements: StudioSlide["elements"] = []): StudioSlide => ({
  id,
  elements,
});

const deckOf = (slides: ReadonlyArray<StudioSlide>): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides,
});

const baseDeck = deckOf([
  slide("s1", [textBox("t1", [{ runs: [{ text: "Hello world" }] }])]),
  slide("s2"),
  slide("s3"),
]);

const applied = (result: StudioSlidesCommandResult): StudioSlidesDeck => {
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.deck;
};

const refusal = (result: StudioSlidesCommandResult): string => {
  if (result.ok) {
    throw new Error("Expected the command to be refused.");
  }
  return result.message;
};

const paragraphsOf = (deck: StudioSlidesDeck, slideId = "s1", elementId = "t1") => {
  const el = deck.slides.find((s) => s.id === slideId)?.elements.find((e) => e.id === elementId);
  if (el?.kind !== "text") {
    throw new Error("Expected a text box.");
  }
  return el.paragraphs;
};

const run = (command: StudioSlidesCommand, deck = baseDeck) =>
  applyStudioSlidesCommand(deck, command, studioSlidesDeckOnly);

describe("slide commands", () => {
  it("adds a slide at a clamped index and refuses duplicate ids and the slide limit", () => {
    const deck = applied(run({ type: "add_slide", index: 99, slide: slide("s4") }));
    expect(deck.slides.map((s) => s.id)).toEqual(["s1", "s2", "s3", "s4"]);
    expect(applied(run({ type: "add_slide", index: -5, slide: slide("s0") })).slides[0]!.id).toBe(
      "s0",
    );
    expect(refusal(run({ type: "add_slide", index: 0, slide: slide("s2") }))).toBe(
      "That slide reuses an id already in the deck.",
    );
    const full = deckOf(Array.from({ length: studioMaxSlides }, (_slide, i) => slide(`f${i}`)));
    expect(refusal(run({ type: "add_slide", index: 0, slide: slide("x") }, full))).toBe(
      `A deck holds at most ${studioMaxSlides} slides.`,
    );
    expect(
      refusal(run({ type: "add_slide", index: 0, slide: { id: "bad id/", elements: [] } })),
    ).toBe("Slide id must be a valid safe identifier.");
  });

  it("duplicates a slide after itself with new element ids", () => {
    const deck = applied(run({ type: "duplicate_slide", slideId: "s1", newSlideId: "s1-copy" }));
    expect(deck.slides.map((s) => s.id)).toEqual(["s1", "s1-copy", "s2", "s3"]);
    const copy = deck.slides[1]!;
    expect(copy.elements.map((e) => e.id)).toEqual(["s1-copy-1"]);
    expect(paragraphsOf(deck, "s1-copy", "s1-copy-1")).toEqual(paragraphsOf(baseDeck));
    expect(refusal(run({ type: "duplicate_slide", slideId: "s1", newSlideId: "s2" }))).toBe(
      "That slide reuses an id already in the deck.",
    );
    expect(refusal(run({ type: "duplicate_slide", slideId: "gone", newSlideId: "n" }))).toBe(
      "That slide no longer exists.",
    );
  });

  it("removes a slide but never the last one", () => {
    expect(applied(run({ type: "remove_slide", slideId: "s2" })).slides.map((s) => s.id)).toEqual([
      "s1",
      "s3",
    ]);
    expect(refusal(run({ type: "remove_slide", slideId: "s1" }, deckOf([slide("s1")])))).toBe(
      "A deck keeps at least one slide.",
    );
  });

  it("moves a slide to a clamped index and keeps untouched slides by reference", () => {
    const deck = applied(run({ type: "move_slide", slideId: "s1", toIndex: 50 }));
    expect(deck.slides.map((s) => s.id)).toEqual(["s2", "s3", "s1"]);
    expect(deck.slides[2]).toBe(baseDeck.slides[0]);
    expect(run({ type: "move_slide", slideId: "s1", toIndex: 0 })).toEqual({
      ok: true,
      deck: baseDeck,
    });
  });

  it("sets notes, truncates them to the limit, strips control characters and clears empty notes", () => {
    const deck = applied(run({ type: "set_notes", slideId: "s2", notes: "Say hi\u0007\nthen go" }));
    expect(deck.slides[1]!.notes).toBe("Say hi\nthen go");
    expect(deck.slides[0]).toBe(baseDeck.slides[0]);
    const long = applied(
      run({ type: "set_notes", slideId: "s2", notes: "x".repeat(studioMaxSlideNotesLength + 50) }),
    );
    expect(long.slides[1]!.notes).toHaveLength(studioMaxSlideNotesLength);
    expect(
      applied(run({ type: "set_notes", slideId: "s2", notes: "" }, deck)).slides[1],
    ).not.toHaveProperty("notes");
  });
});

describe("element commands", () => {
  const shape = {
    id: "sh1",
    kind: "shape",
    shape: "rect",
    x: 0,
    y: 0,
    width: 100,
    height: 50,
  } as const;

  it("adds an element on top or at an index, clamping its geometry", () => {
    const deck = applied(
      run({ type: "add_element", slideId: "s1", element: { ...shape, x: 99_999, opacity: 4 } }),
    );
    const added = deck.slides[0]!.elements[1]!;
    expect(added).toMatchObject({ id: "sh1", x: studioSlideWidth * 2, opacity: 1 });
    expect(
      applied(run({ type: "add_element", slideId: "s1", element: shape, index: 0 })).slides[0]!
        .elements[0]!.id,
    ).toBe("sh1");
    expect(
      refusal(run({ type: "add_element", slideId: "s1", element: { ...shape, id: "t1" } })),
    ).toBe("That object id is already in use.");
    const crowded = deckOf([
      slide(
        "s1",
        Array.from({ length: studioMaxElementsPerSlide }, (_el, i) => ({ ...shape, id: `e${i}` })),
      ),
    ]);
    expect(refusal(run({ type: "add_element", slideId: "s1", element: shape }, crowded))).toBe(
      `A slide holds at most ${studioMaxElementsPerSlide} objects.`,
    );
  });

  it("moves, resizes and turns several objects at once, clamped, in one change", () => {
    const two = applied(
      run({
        type: "add_element",
        slideId: "s1",
        element: { ...textBox("t2", []), x: 0, y: 0 },
      }),
    );
    const moved = applied(
      run(
        {
          type: "set_geometry",
          slideId: "s1",
          boxes: [
            { elementId: "t1", x: 120, y: 140, width: 640, height: 210, rotation: 15 },
            { elementId: "t2", x: -99_999, y: 10, width: 0, height: 50, rotation: 0 },
          ],
        },
        two,
      ),
    );
    expect(moved.slides[0]!.elements[0]).toMatchObject({
      x: 120,
      y: 140,
      width: 640,
      height: 210,
      rotation: 15,
    });
    expect(moved.slides[0]!.elements[1]).toMatchObject({ x: -1280, width: 1 });
    expect(moved.slides[1]).toBe(two.slides[1]);
    // Turning back to 0 drops the rotation; an unchanged box changes nothing.
    const straight = applied(
      run(
        {
          type: "set_geometry",
          slideId: "s1",
          boxes: [{ elementId: "t1", x: 120, y: 140, width: 640, height: 210, rotation: 0 }],
        },
        moved,
      ),
    );
    expect(straight.slides[0]!.elements[0]).not.toHaveProperty("rotation");
    expect(
      run(
        {
          type: "set_geometry",
          slideId: "s1",
          boxes: [{ elementId: "t1", x: 120, y: 140, width: 640, height: 210, rotation: 0 }],
        },
        straight,
      ),
    ).toEqual({ ok: true, deck: straight });
    expect(
      refusal(
        run(
          {
            type: "set_geometry",
            slideId: "s1",
            boxes: [{ elementId: "gone", x: 0, y: 0, width: 10, height: 10, rotation: 0 }],
          },
          straight,
        ),
      ),
    ).toBe("That object no longer exists.");
    // An object someone else removed is skipped; the rest still move.
    const partly = applied(
      run(
        {
          type: "set_geometry",
          slideId: "s1",
          boxes: [
            { elementId: "gone", x: 0, y: 0, width: 10, height: 10, rotation: 0 },
            { elementId: "t1", x: 5, y: 6, width: 640, height: 210, rotation: 0 },
          ],
        },
        straight,
      ),
    );
    expect(partly.slides[0]!.elements[0]).toMatchObject({ x: 5, y: 6 });
  });

  it("removes elements", () => {
    const deck = applied(
      run({ type: "remove_elements", slideId: "s1", elementIds: ["t1", "missing"] }),
    );
    expect(deck.slides[0]!.elements).toEqual([]);
    expect(run({ type: "remove_elements", slideId: "s1", elementIds: ["missing"] })).toEqual({
      ok: true,
      deck: baseDeck,
    });
  });

  it("updates element properties with clamping and validation, keeping id and kind", () => {
    const deck = applied(
      run({
        type: "update_element",
        kind: "text",
        slideId: "s1",
        elementId: "t1",
        changes: { x: -99_999, rotation: 900, fontSize: 40 },
      }),
    );
    expect(deck.slides[0]!.elements[0]).toMatchObject({
      id: "t1",
      kind: "text",
      x: -studioSlideWidth,
      rotation: 360,
      fontSize: 40,
    });
    expect(
      refusal(
        run({
          type: "update_element",
          kind: "text",
          slideId: "s1",
          elementId: "t1",
          changes: { fontSize: 2 },
        }),
      ),
    ).toBe("fontSize must be between 8 and 160.");
    expect(
      refusal(
        run({
          type: "update_element",
          kind: "text",
          slideId: "s1",
          elementId: "nope",
          changes: { x: 1 },
        }),
      ),
    ).toBe("That object no longer exists.");
    expect(
      refusal(
        run({
          type: "update_element",
          kind: "shape",
          slideId: "s1",
          elementId: "t1",
          changes: { fill: "#111111" },
        }),
      ),
    ).toBe("That change does not fit this object.");
  });

  it("removes a property set to undefined, as a border or an arrow end turned off", () => {
    const withLine = applied(
      run({
        type: "add_element",
        slideId: "s2",
        element: {
          id: "l1",
          kind: "shape",
          shape: "line",
          x: 10,
          y: 10,
          width: 300,
          height: 0,
          stroke: "#111111",
          arrowEnd: true,
        },
      }),
    );
    const deck = applied(
      applyStudioSlidesCommand(
        withLine,
        {
          type: "update_element",
          kind: "shape",
          slideId: "s2",
          elementId: "l1",
          changes: { arrowEnd: undefined, arrowStart: true, stroke: undefined },
        },
        studioSlidesDeckOnly,
      ),
    );
    expect(deck.slides[1]!.elements[0]).toEqual({
      id: "l1",
      kind: "shape",
      shape: "line",
      x: 10,
      y: 10,
      width: 300,
      height: 0,
      arrowStart: true,
    });
  });

  it("gives a duplicated chart a new id and refuses a chart id already in the deck", () => {
    const chart = {
      id: "c1",
      kind: "column" as const,
      categories: ["Q1"],
      series: [{ id: "s", name: "Revenue", values: [1] }],
    };
    const withChart = deckOf([
      slide("s1", [
        { id: "ch", kind: "chart", x: 0, y: 0, width: 400, height: 300, chart, chartId: "c1" },
      ]),
      slide("s2"),
    ]);
    const deck = applied(
      run({ type: "duplicate_slide", slideId: "s1", newSlideId: "copy" }, withChart),
    );
    expect(deck.slides[1]!.elements[0]).toMatchObject({
      id: "copy-1",
      chartId: "copy-1-chart",
      chart: { id: "copy-1-chart" },
    });
    expect(validateStudioSlidesDeck(deck).ok).toBe(true);
    expect(
      refusal(
        run(
          {
            type: "add_element",
            slideId: "s2",
            element: { id: "ch2", kind: "chart", x: 0, y: 0, width: 400, height: 300, chart },
          },
          withChart,
        ),
      ),
    ).toBe("That chart id is already used in this deck.");
    const twoCharts = applied(
      run(
        {
          type: "add_element",
          slideId: "s2",
          element: {
            id: "ch2",
            kind: "chart",
            x: 0,
            y: 0,
            width: 400,
            height: 300,
            chart: { ...chart, id: "c2" },
          },
        },
        withChart,
      ),
    );
    const renameTo = (id: string) =>
      run(
        {
          type: "update_element",
          slideId: "s2",
          elementId: "ch2",
          kind: "chart",
          changes: { chart: { ...chart, id } },
        },
        twoCharts,
      );
    expect(refusal(renameTo("c1"))).toBe("That chart id is already used in this deck.");
    expect(applied(renameTo("c2")).slides[1]!.elements[0]).toMatchObject({ chart: { id: "c2" } });
  });
});

describe("chart references", () => {
  const chart = {
    id: "c1",
    kind: "column" as const,
    categories: ["Q1"],
    series: [{ id: "s", name: "Revenue", values: [1] }],
  };
  const shared = deckOf([
    slide("s1", [{ id: "owner", kind: "chart", x: 0, y: 0, width: 400, height: 300, chart }]),
    slide("s2", [
      { id: "ref", kind: "chart", x: 0, y: 0, width: 400, height: 300, chartId: "c1" },
      { id: "doc-ref", kind: "chart", x: 0, y: 0, width: 400, height: 300, chartId: "doc-chart" },
    ]),
  ]);
  const message = "Another chart in this deck shows this chart's data. Remove that chart first.";

  it("refuses to remove the inline chart another chart points to", () => {
    expect(refusal(run({ type: "remove_slide", slideId: "s1" }, shared))).toBe(message);
    expect(
      refusal(run({ type: "remove_elements", slideId: "s1", elementIds: ["owner"] }, shared)),
    ).toBe(message);
    expect(
      refusal(
        run(
          {
            type: "update_element",
            slideId: "s1",
            elementId: "owner",
            kind: "chart",
            changes: { chart: { ...chart, id: "c9" } },
          },
          shared,
        ),
      ),
    ).toBe(message);
  });

  it("removes the pointing chart, then the inline one, and leaves document charts alone", () => {
    const withoutRef = applied(
      run({ type: "remove_elements", slideId: "s2", elementIds: ["ref"] }, shared),
    );
    expect(applied(run({ type: "remove_slide", slideId: "s1" }, withoutRef)).slides).toHaveLength(
      1,
    );
  });
});

describe("text commands", () => {
  const twoParagraphs = deckOf([
    slide("s1", [
      textBox("t1", [
        { runs: [{ text: "Bold", bold: true }, { text: " start" }] },
        { bullet: true, runs: [{ text: "second line" }] },
      ]),
    ]),
  ]);

  it("inserts text in the format before the caret, splitting paragraphs on line breaks", () => {
    const deck = applied(
      run(
        {
          type: "insert_text",
          slideId: "s1",
          elementId: "t1",
          at: { paragraph: 0, offset: 4 },
          text: "er\nNew",
        },
        twoParagraphs,
      ),
    );
    expect(paragraphsOf(deck)).toEqual([
      { runs: [{ text: "Bolder", bold: true }] },
      { runs: [{ text: "New", bold: true }, { text: " start" }] },
      { bullet: true, runs: [{ text: "second line" }] },
    ]);
  });

  it("inserts with an explicit format and into an empty box", () => {
    const empty = deckOf([slide("s1", [textBox("t1", [])])]);
    const deck = applied(
      run(
        {
          type: "insert_text",
          slideId: "s1",
          elementId: "t1",
          at: { paragraph: 5, offset: 9 },
          text: "Hi",
          format: { italic: true },
        },
        empty,
      ),
    );
    expect(paragraphsOf(deck)).toEqual([{ runs: [{ text: "Hi", italic: true }] }]);
  });

  it("caps inserted text at the character limit and refuses when the box is full", () => {
    const nearlyFull = deckOf([
      slide("s1", [
        textBox("t1", [{ runs: [{ text: "a".repeat(studioMaxSlideTextLength - 2) }] }]),
      ]),
    ]);
    const deck = applied(
      run(
        {
          type: "insert_text",
          slideId: "s1",
          elementId: "t1",
          at: { paragraph: 0, offset: 0 },
          text: "xyz",
        },
        nearlyFull,
      ),
    );
    expect(paragraphsOf(deck)[0]!.runs[0]!.text.startsWith("xya")).toBe(true);
    expect(
      refusal(
        run(
          {
            type: "insert_text",
            slideId: "s1",
            elementId: "t1",
            at: { paragraph: 0, offset: 0 },
            text: "q",
          },
          deck,
        ),
      ),
    ).toBe("This text box is full.");
  });

  it("deletes a range within and across paragraphs, joining them", () => {
    const within = applied(
      run(
        {
          type: "delete_text",
          slideId: "s1",
          elementId: "t1",
          range: { start: { paragraph: 0, offset: 2 }, end: { paragraph: 0, offset: 6 } },
        },
        twoParagraphs,
      ),
    );
    expect(paragraphsOf(within)[0]).toEqual({
      runs: [{ text: "Bo", bold: true }, { text: "tart" }],
    });
    const across = applied(
      run(
        {
          type: "delete_text",
          slideId: "s1",
          elementId: "t1",
          range: { start: { paragraph: 1, offset: 6 }, end: { paragraph: 0, offset: 4 } },
        },
        twoParagraphs,
      ),
    );
    expect(paragraphsOf(across)).toEqual([
      { runs: [{ text: "Bold", bold: true }, { text: " line" }] },
    ]);
  });

  it("formats a range and clears a colour", () => {
    const coloured = applied(
      run(
        {
          type: "format_text",
          slideId: "s1",
          elementId: "t1",
          range: { start: { paragraph: 0, offset: 2 }, end: { paragraph: 1, offset: 6 } },
          format: { italic: true, color: "#C2603F" },
        },
        twoParagraphs,
      ),
    );
    expect(paragraphsOf(coloured)).toEqual([
      {
        runs: [
          { text: "Bo", bold: true },
          { text: "ld", bold: true, italic: true, color: "#C2603F" },
          { text: " start", italic: true, color: "#C2603F" },
        ],
      },
      {
        bullet: true,
        runs: [{ text: "second", italic: true, color: "#C2603F" }, { text: " line" }],
      },
    ]);
    const cleared = applied(
      run(
        {
          type: "format_text",
          slideId: "s1",
          elementId: "t1",
          range: { start: { paragraph: 0, offset: 0 }, end: { paragraph: 0, offset: 10 } },
          format: { bold: false, italic: false, color: null },
        },
        coloured,
      ),
    );
    expect(paragraphsOf(cleared)[0]).toEqual({ runs: [{ text: "Bold start" }] });
  });

  it("toggles bullets on a span of paragraphs", () => {
    const deck = applied(
      run(
        {
          type: "set_bullets",
          slideId: "s1",
          elementId: "t1",
          fromParagraph: 1,
          toParagraph: 0,
          bullet: true,
        },
        twoParagraphs,
      ),
    );
    expect(paragraphsOf(deck).map((p) => p.bullet === true)).toEqual([true, true]);
    const off = applied(
      run(
        {
          type: "set_bullets",
          slideId: "s1",
          elementId: "t1",
          fromParagraph: 1,
          toParagraph: 1,
          bullet: false,
        },
        deck,
      ),
    );
    expect(paragraphsOf(off).map((p) => p.bullet === true)).toEqual([true, false]);
  });

  it("turns a bullet on in a box with no paragraphs as its one empty paragraph", () => {
    const empty = deckOf([slide("s1", [textBox("t1", [])])]);
    const bullets = (bullet: boolean) =>
      paragraphsOf(
        applied(
          run(
            {
              type: "set_bullets",
              slideId: "s1",
              elementId: "t1",
              fromParagraph: 0,
              toParagraph: 0,
              bullet,
            },
            empty,
          ),
        ),
      );
    expect(bullets(true)).toEqual([{ runs: [], bullet: true }]);
    expect(bullets(false)).toEqual([]);
  });

  it("refuses text commands on objects that are not text boxes", () => {
    const withShape = applied(
      run({
        type: "add_element",
        slideId: "s1",
        element: { id: "sh", kind: "shape", shape: "rect", x: 0, y: 0, width: 10, height: 10 },
      }),
    );
    expect(
      refusal(
        run(
          {
            type: "insert_text",
            slideId: "s1",
            elementId: "sh",
            at: { paragraph: 0, offset: 0 },
            text: "x",
          },
          withShape,
        ),
      ),
    ).toBe("Only a text box holds editable text.");
  });
});

describe("applyStudioSlidesCommands", () => {
  it("applies in order and stops at the first refusal", () => {
    const deck = applied(
      applyStudioSlidesCommands(
        baseDeck,
        [
          { type: "remove_slide", slideId: "s3" },
          { type: "set_notes", slideId: "s2", notes: "n" },
        ],
        studioSlidesDeckOnly,
      ),
    );
    expect(deck.slides.map((s) => s.id)).toEqual(["s1", "s2"]);
    expect(
      refusal(
        applyStudioSlidesCommands(
          baseDeck,
          [
            { type: "remove_slide", slideId: "s3" },
            { type: "remove_slide", slideId: "s3" },
          ],
          studioSlidesDeckOnly,
        ),
      ),
    ).toBe("That slide no longer exists.");
  });
});
