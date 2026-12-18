import { describe, expect, it } from "vitest";
import {
  defaultStudioSlideTheme,
  type StudioSlide,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
  validateStudioSlidesDeck,
} from "../src/studioSlides.ts";
import {
  applyStudioSlidesCommand,
  type StudioSlidesCommandResult,
  studioSlidesDeckOnly,
} from "../src/studioSlidesCommands.ts";
import { builtInStudioSlideTheme, studioSlideBuiltInThemes } from "../src/studioSlidesThemes.ts";

const theme = defaultStudioSlideTheme;
const night = studioSlideBuiltInThemes.find((t) => t.id === "night")!.theme;
const custom = "#ab1234";

const applied = (result: StudioSlidesCommandResult): StudioSlidesDeck => {
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.deck;
};

const themedSlide: StudioSlide = {
  id: "s1",
  background: { color: theme.background },
  elements: [
    {
      id: "bound",
      kind: "text",
      x: 0,
      y: 0,
      width: 400,
      height: 100,
      color: theme.foreground.toUpperCase(),
      paragraphs: [
        {
          runs: [
            { text: "a", color: theme.accent },
            { text: "b", color: custom },
          ],
        },
      ],
    },
    { id: "unset", kind: "text", x: 0, y: 100, width: 400, height: 100, paragraphs: [] },
    {
      id: "own",
      kind: "shape",
      shape: "rect",
      x: 0,
      y: 200,
      width: 100,
      height: 100,
      fill: custom,
      stroke: theme.border,
    },
    {
      id: "table",
      kind: "table",
      x: 0,
      y: 300,
      width: 400,
      height: 100,
      rows: [["a", "b"]],
      headerFill: theme.surface,
      cellFills: [[theme.accent, custom]],
    },
  ],
};

const plainSlide: StudioSlide = {
  id: "s2",
  background: { color: custom },
  elements: [
    { id: "p", kind: "shape", shape: "ellipse", x: 0, y: 0, width: 10, height: 10, fill: custom },
  ],
};

const deck: StudioSlidesDeck = {
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme,
  slides: [themedSlide, plainSlide],
};

describe("themes", () => {
  it("offers four valid built-in themes", () => {
    expect(studioSlideBuiltInThemes.map((t) => t.name)).toEqual([
      "Paper",
      "Plain",
      "Night",
      "Harbour",
    ]);
    for (const builtIn of studioSlideBuiltInThemes) {
      expect(validateStudioSlidesDeck({ ...deck, theme: builtIn.theme }).ok).toBe(true);
      expect(builtInStudioSlideTheme(builtIn.theme)?.id).toBe(builtIn.id);
    }
    expect(builtInStudioSlideTheme(theme)).toBeNull();
  });

  it("recolours what follows the theme on every slide and keeps an object's own colours", () => {
    const next = applied(
      applyStudioSlidesCommand(deck, { type: "set_theme", theme: night }, studioSlidesDeckOnly),
    );
    expect(next.theme).toEqual(night);
    const [slide, untouched] = next.slides;
    expect(slide!.background).toEqual({ color: night.background });
    expect(slide!.elements[0]).toMatchObject({
      color: night.foreground,
      paragraphs: [
        {
          runs: [
            { text: "a", color: night.accent },
            { text: "b", color: custom },
          ],
        },
      ],
    });
    // Unset colours are drawn in the theme's, so they need no change.
    expect(slide!.elements[1]).toBe(themedSlide.elements[1]);
    expect(slide!.elements[2]).toMatchObject({ fill: custom, stroke: night.border });
    expect(slide!.elements[3]).toMatchObject({
      headerFill: night.surface,
      cellFills: [[night.accent, custom]],
    });
    expect(untouched).toBe(plainSlide);
    expect(validateStudioSlidesDeck(next).ok).toBe(true);
  });

  it("goes back exactly when the old theme is applied again", () => {
    const there = applied(
      applyStudioSlidesCommand(deck, { type: "set_theme", theme: night }, studioSlidesDeckOnly),
    );
    const back = applied(
      applyStudioSlidesCommand(there, { type: "set_theme", theme }, studioSlidesDeckOnly),
    );
    expect(back.slides[1]).toBe(there.slides[1]);
    expect(back.slides[0]!.elements[2]).toMatchObject({ fill: custom, stroke: theme.border });
  });

  it("is no change when the theme is the same", () => {
    const result = applyStudioSlidesCommand(
      deck,
      { type: "set_theme", theme },
      studioSlidesDeckOnly,
    );
    expect(applied(result)).toBe(deck);
  });

  it("refuses a theme that is not valid", () => {
    const result = applyStudioSlidesCommand(
      deck,
      { type: "set_theme", theme: { ...night, accent: "blue" } },
      studioSlidesDeckOnly,
    );
    expect(result.ok).toBe(false);
  });
});
