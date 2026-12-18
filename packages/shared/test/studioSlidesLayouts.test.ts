import { describe, expect, it } from "vitest";
import { studioMaxDocumentCharts } from "../src/studioDocumentContracts.ts";
import {
  checkStudioSlideOverflow,
  defaultStudioSlideTheme,
  type StudioSlide,
  type StudioSlideElement,
  studioMaxElementsPerSlide,
  studioMaxSlides,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
  validateStudioSlidesDeck,
} from "../src/studioSlides.ts";
import { newStudioSlideChart } from "../src/studioSlidesCharts.ts";
import {
  applyStudioSlidesCommand,
  type StudioSlidesCommandResult,
  studioSlidesDeckOnly,
} from "../src/studioSlidesCommands.ts";
import { missingStudioSlideLayoutRoles } from "../src/studioSlidesLayouts.ts";
import { studioSlideBuiltInThemes } from "../src/studioSlidesThemes.ts";
import { type StudioSlideLayoutId, studioSlideLayoutIds } from "../src/studioSlidesTypes.ts";

/** "Change layout" as the editor sends it: the parts the slide lacks now. */
const changeLayout = (
  deck: StudioSlidesDeck,
  slideId: string,
  layout: StudioSlideLayoutId,
): StudioSlidesCommandResult => {
  const slide = deck.slides.find((candidate) => candidate.id === slideId)!;
  const roles = missingStudioSlideLayoutRoles(slide, layout, deck.theme);
  return applyStudioSlidesCommand(
    deck,
    { type: "apply_layout", slideId, layout, roles, idPrefix: "p" },
    studioSlidesDeckOnly,
  );
};

const deckOf = (slides: ReadonlyArray<StudioSlide>): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides,
});

const applied = (result: StudioSlidesCommandResult): StudioSlidesDeck => {
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.deck;
};

const text = (
  id: string,
  x: number,
  y: number,
  width: number,
  height: number,
): StudioSlideElement => ({
  id,
  kind: "text",
  x,
  y,
  width,
  height,
  paragraphs: [{ runs: [{ text: id }] }],
});

const square = (id: string, x: number): StudioSlideElement => ({
  id,
  kind: "shape",
  shape: "rect",
  x,
  y: 0,
  width: 10,
  height: 10,
});

const kinds = (layout: StudioSlideLayoutId) =>
  applied(
    applyStudioSlidesCommand(
      deckOf([{ id: "s1", elements: [] }]),
      { type: "add_layout_slide", index: 1, slideId: "n", layout },
      studioSlidesDeckOnly,
    ),
  ).slides[1]!.elements.map((el) => el.kind);

describe("layouts", () => {
  it("each layout makes a valid slide whose boxes sit on the slide", () => {
    for (const layout of studioSlideLayoutIds) {
      const deck = applied(
        applyStudioSlidesCommand(
          deckOf([{ id: "s1", elements: [] }]),
          { type: "add_layout_slide", index: 1, slideId: `new-${layout}`, layout },
          studioSlidesDeckOnly,
        ),
      );
      const made = deck.slides[1]!;
      expect(made.layout).toBe(layout);
      expect(made.elements.length).toBeLessThanOrEqual(studioMaxElementsPerSlide);
      expect(validateStudioSlidesDeck(deck).ok).toBe(true);
      expect(checkStudioSlideOverflow(made).filter((i) => i.kind === "bounds_overflow")).toEqual(
        [],
      );
    }
  });

  it("places the boxes each layout names", () => {
    expect(kinds("title")).toEqual(["text", "text"]);
    expect(kinds("twoColumns")).toEqual(["text", "text", "text"]);
    expect(kinds("titleAndChart")).toEqual(["text", "chart"]);
    expect(kinds("imageAndText")).toEqual(["text", "text", "shape"]);
    expect(kinds("blank")).toEqual([]);
  });

  it("gives a Section slide the theme's dark background and readable text", () => {
    const deck = applied(
      applyStudioSlidesCommand(
        deckOf([{ id: "s1", elements: [] }]),
        { type: "add_layout_slide", index: 1, slideId: "n", layout: "section" },
        studioSlidesDeckOnly,
      ),
    );
    const section = deck.slides[1]!;
    expect(section.background?.color).toBe(defaultStudioSlideTheme.foreground);
    expect(section.elements[0]).toMatchObject({ color: defaultStudioSlideTheme.background });
  });

  it("refuses a new slide past the slide limit", () => {
    const full = deckOf(
      Array.from({ length: studioMaxSlides }, (_, i) => ({ id: `s${i}`, elements: [] })),
    );
    const result = applyStudioSlidesCommand(
      full,
      { type: "add_layout_slide", index: 0, slideId: "n", layout: "title" },
      studioSlidesDeckOnly,
    );
    expect(result.ok).toBe(false);
  });

  it("refuses a chart layout at the chart limit and still adds one without a chart", () => {
    const slides: Array<StudioSlide> = [];
    for (let s = 0; s < 4; s += 1) {
      slides.push({
        id: `s${s}`,
        elements: Array.from({ length: studioMaxDocumentCharts / 4 }, (_, i) =>
          newStudioSlideChart(`c${s}-${i}`, "column"),
        ),
      });
    }
    const atLimit = deckOf(slides);
    const chart = applyStudioSlidesCommand(
      atLimit,
      { type: "add_layout_slide", index: 4, slideId: "n", layout: "titleAndChart" },
      studioSlidesDeckOnly,
    );
    expect(chart).toMatchObject({ ok: false, chartLimit: true });
    const change = changeLayout(atLimit, "s0", "titleAndChart");
    // The slide's charts already fill the chart box, so only the title is added.
    expect(applied(change).slides[0]!.elements.at(-1)?.kind).toBe("text");
    const picture = applyStudioSlidesCommand(
      atLimit,
      { type: "add_layout_slide", index: 4, slideId: "n", layout: "imageAndText" },
      studioSlidesDeckOnly,
    );
    expect(picture.ok).toBe(true);
  });
});

describe("change layout", () => {
  it("adds only the missing boxes and keeps every object as it was", () => {
    const title = text("title", 80, 48, 1120, 104);
    const note = text("note", 900, 600, 300, 60);
    const deck = deckOf([{ id: "s1", layout: "titleAndBody", elements: [title, note] }]);
    const next = applied(changeLayout(deck, "s1", "twoColumns"));
    const slide = next.slides[0]!;
    expect(slide.layout).toBe("twoColumns");
    expect(slide.elements[0]).toEqual(title);
    expect(slide.elements[1]).toEqual(note);
    expect(slide.elements.slice(2).map((el) => el.id)).toEqual(["p-body", "p-body2"]);
  });

  it("adds nothing where an object of the box's kind already is", () => {
    const deck = deckOf([
      {
        id: "s1",
        elements: [
          text("t", 80, 48, 1120, 104),
          { ...newStudioSlideChart("c", "line"), x: 100, y: 200, width: 1000, height: 440 },
        ],
      },
    ]);
    const next = applied(changeLayout(deck, "s1", "titleAndChart"));
    expect(next.slides[0]!.elements).toEqual(deck.slides[0]!.elements);
    expect(next.slides[0]!.layout).toBe("titleAndChart");
  });

  it("measures a turned object by the area it really covers", () => {
    // Turned a quarter, this box covers about 36% of Two columns' left body box.
    const turned: StudioSlideElement = { ...text("turned", 80, 176, 536, 240), rotation: 90 };
    const deck = deckOf([{ id: "s1", elements: [turned] }]);
    const roles = missingStudioSlideLayoutRoles(deck.slides[0]!, "twoColumns", deck.theme);
    expect(roles).toContain("body");
    // Upright, the same box covers half of it, so the body box is there.
    const upright = deckOf([{ id: "s1", elements: [text("upright", 80, 176, 536, 240)] }]);
    expect(
      missingStudioSlideLayoutRoles(upright.slides[0]!, "twoColumns", upright.theme),
    ).not.toContain("body");
  });

  it("works on a slide an agent made with no layout", () => {
    const agentSlide: StudioSlide = {
      id: "agent-1",
      elements: [text("agent-title", 60, 40, 1100, 110), square("agent-mark", 1200)],
    };
    const deck = deckOf([agentSlide]);
    expect(validateStudioSlidesDeck(deck).ok).toBe(true);
    const next = applied(changeLayout(deck, "agent-1", "titleAndBody"));
    const slide = next.slides[0]!;
    expect(slide.elements.slice(0, 2)).toEqual(agentSlide.elements);
    expect(slide.elements.slice(2).map((el) => el.id)).toEqual(["p-body"]);
    expect(validateStudioSlidesDeck(next).ok).toBe(true);
  });

  it("refuses boxes that would pass the object limit, leaving the slide as it was", () => {
    const crowded: StudioSlide = {
      id: "s1",
      elements: Array.from({ length: studioMaxElementsPerSlide - 1 }, (_, i) => square(`q${i}`, i)),
    };
    const deck = deckOf([crowded]);
    const result = changeLayout(deck, "s1", "twoColumns");
    expect(result.ok).toBe(false);
  });

  it("adds exactly the boxes the command names, even where an object of their kind now sits", () => {
    const deck = deckOf([{ id: "s1", elements: [text("t", 80, 176, 1120, 480)] }]);
    const next = applied(
      applyStudioSlidesCommand(
        deck,
        {
          type: "apply_layout",
          slideId: "s1",
          layout: "titleAndBody",
          roles: ["body"],
          idPrefix: "p",
        },
        studioSlidesDeckOnly,
      ),
    );
    expect(next.slides[0]!.elements.map((el) => el.id)).toEqual(["t", "p-body"]);
  });

  it("refuses box ids already in use", () => {
    const deck = deckOf([{ id: "s1", elements: [square("p-title", 1200)] }]);
    const result = changeLayout(deck, "s1", "title");
    expect(result.ok).toBe(false);
  });

  it("keeps a slide's layout through validation and drops one it does not know", () => {
    const ok = validateStudioSlidesDeck(deckOf([{ id: "s1", layout: "section", elements: [] }]));
    expect(ok.ok && ok.value.slides[0]!.layout).toBe("section");
    const bad = validateStudioSlidesDeck({
      ...deckOf([]),
      slides: [{ id: "s1", layout: "master", elements: [] }],
    });
    // An agent's made-up layout must not stop its deck from saving.
    expect(bad.ok && bad.value.slides[0]).toEqual({ id: "s1", elements: [] });
  });
});

describe("change layout on a Section slide", () => {
  for (const themeName of ["Paper", "Night"]) {
    const theme = studioSlideBuiltInThemes.find((t) => t.name === themeName)!.theme;
    for (const layout of studioSlideLayoutIds.filter((id) => id !== "section")) {
      it(`keeps every box ${layout} adds readable on the dark background, in ${themeName}`, () => {
        const section = applied(
          applyStudioSlidesCommand(
            { ...deckOf([{ id: "s1", elements: [] }]), theme },
            { type: "add_layout_slide", index: 1, slideId: "sec", layout: "section" },
            studioSlidesDeckOnly,
          ),
        );
        const before = section.slides[1]!;
        const next = applied(changeLayout(section, "sec", layout));
        const slide = next.slides[1]!;
        const background = slide.background?.color ?? theme.background;
        expect(background).toBe(theme.foreground);
        const textColours = slide.elements
          .slice(before.elements.length)
          .flatMap((el) =>
            el.kind === "text" ? [(el.color ?? theme.foreground).toLowerCase()] : [],
          );
        expect(textColours).not.toContain(background.toLowerCase());
      });
    }
  }
});

describe("change layout on a background a person chose", () => {
  const cases = [
    { themeName: "Paper", background: "#000000" },
    { themeName: "Night", background: "#ffffff" },
  ];
  for (const { themeName, background } of cases) {
    it(`gives the added text the colour that reads on ${background}, in ${themeName}`, () => {
      const theme = studioSlideBuiltInThemes.find((t) => t.name === themeName)!.theme;
      const deck = {
        ...deckOf([{ id: "s1", background: { color: background }, elements: [] }]),
        theme,
      };
      const slide = applied(changeLayout(deck, "s1", "titleAndBody")).slides[0]!;
      const textColours = slide.elements.flatMap((el) =>
        el.kind === "text" ? [el.color ?? theme.foreground] : [],
      );
      expect(textColours).toEqual([theme.background, theme.background]);
    });
  }

  it("gives a subtitle the title's colour where the muted colour would not read", () => {
    const paper = studioSlideBuiltInThemes.find((t) => t.name === "Paper")!.theme;
    const deck = {
      ...deckOf([{ id: "s1", background: { color: "#3b82f6" }, elements: [] }]),
      theme: paper,
    };
    const slide = applied(changeLayout(deck, "s1", "title")).slides[0]!;
    const subtitle = slide.elements.find((el) => el.id === "p-subtitle");
    expect(subtitle).toMatchObject({ color: paper.foreground });
  });

  for (const themeName of ["Paper", "Night"]) {
    it(`keeps the muted subtitle on ${themeName}'s own background`, () => {
      const theme = studioSlideBuiltInThemes.find((t) => t.name === themeName)!.theme;
      const deck = { ...deckOf([{ id: "s1", elements: [] }]), theme };
      const slide = applied(changeLayout(deck, "s1", "bigNumber")).slides[0]!;
      const subtitle = slide.elements.find((el) => el.id === "p-subtitle");
      expect(subtitle).toMatchObject({ color: theme.mutedForeground });
    });
  }

  it("keeps the theme's text colour on a slide with only a background picture", () => {
    const deck = deckOf([{ id: "s1", background: { assetId: "asset-photo" }, elements: [] }]);
    const slide = applied(changeLayout(deck, "s1", "titleAndBody")).slides[0]!;
    expect(slide.elements.map((el) => (el.kind === "text" ? el.color : "not text"))).toEqual([
      undefined,
      undefined,
    ]);
  });
});

describe("slide background", () => {
  it("sets a background colour and returns it to the theme's", () => {
    const deck = deckOf([{ id: "s1", background: { color: "#ffffff" }, elements: [] }]);
    const set = applied(
      applyStudioSlidesCommand(
        deck,
        { type: "set_background", slideId: "s1", color: "#123456" },
        studioSlidesDeckOnly,
      ),
    );
    expect(set.slides[0]!.background).toEqual({ color: "#123456" });
    const cleared = applied(
      applyStudioSlidesCommand(
        set,
        { type: "set_background", slideId: "s1", color: null },
        studioSlidesDeckOnly,
      ),
    );
    expect(cleared.slides[0]!.background).toBeUndefined();
  });

  it("refuses a colour that is not #RRGGBB", () => {
    const deck = deckOf([{ id: "s1", elements: [] }]);
    const result = applyStudioSlidesCommand(
      deck,
      { type: "set_background", slideId: "s1", color: "red" },
      studioSlidesDeckOnly,
    );
    expect(result.ok).toBe(false);
  });
});
