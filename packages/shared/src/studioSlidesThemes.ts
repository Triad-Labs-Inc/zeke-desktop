import { isValidStudioChartHexColor, type StudioChartSpec } from "./studioChartSpec.ts";
import { isPlainObject, isXmlSafeString } from "./studioSlidesElementValidation.ts";
import {
  defaultStudioSlideTheme,
  studioMaxSlideFontFamilyLength,
  type StudioSlide,
  type StudioSlideElement,
  type StudioSlidesDeck,
  type StudioSlidesValidationIssueCode,
  type StudioSlideTextParagraph,
  type StudioSlideTheme,
} from "./studioSlidesTypes.ts";

/**
 * The built-in deck themes and how a deck takes one. A theme is the deck's six
 * colours and three fonts.
 *
 * What follows the theme: a colour left unset, which every renderer draws in
 * the theme's colour, and a colour equal to one of the deck's theme colours,
 * as the colour menus' theme swatches set. Changing theme sets each of those
 * to the new theme's colour in the same place; any other colour is the
 * object's own and stays. Fonts follow the theme by name (sans, serif, mono).
 */

export interface StudioSlideBuiltInTheme {
  readonly id: "paper" | "plain" | "night" | "harbour";
  readonly name: string;
  readonly theme: StudioSlideTheme;
}

const serifFont = "Georgia, ui-serif, serif";
const monoFont = "Geist Mono, ui-monospace, monospace";

export const studioSlideBuiltInThemes: ReadonlyArray<StudioSlideBuiltInTheme> = [
  {
    id: "paper",
    name: "Paper",
    theme: {
      background: "#fbfaf7",
      surface: "#f1eee7",
      foreground: "#1f2a37",
      mutedForeground: "#6b6a66",
      accent: "#c2603f",
      border: "#c9c7c1",
      sansFont: "Manrope Variable, Manrope, system-ui, sans-serif",
      serifFont,
      monoFont,
    },
  },
  {
    id: "plain",
    name: "Plain",
    theme: {
      background: "#ffffff",
      surface: "#f5f5f5",
      foreground: "#111111",
      mutedForeground: "#6b6b6b",
      accent: "#2f6feb",
      border: "#e5e5e5",
      sansFont: "Inter, system-ui, sans-serif",
      serifFont,
      monoFont,
    },
  },
  {
    id: "night",
    name: "Night",
    theme: {
      background: "#191816",
      surface: "#2a2927",
      foreground: "#f2f1ef",
      mutedForeground: "#a39f9a",
      accent: "#e08b6b",
      border: "#3d3a37",
      sansFont: "Manrope Variable, Manrope, system-ui, sans-serif",
      serifFont,
      monoFont,
    },
  },
  {
    id: "harbour",
    name: "Harbour",
    theme: {
      background: "#f3f5f8",
      surface: "#e4e9f0",
      foreground: "#1d2b44",
      mutedForeground: "#5b6b8c",
      accent: "#c9a227",
      border: "#a8b3c4",
      sansFont: "Geist, system-ui, sans-serif",
      serifFont,
      monoFont,
    },
  },
];

/** The theme's colour names, in the order a colour equal to two of them is matched. */
export const studioSlideThemeColourKeys = [
  "foreground",
  "background",
  "accent",
  "mutedForeground",
  "surface",
  "border",
] as const;

const themeFontKeys = ["sansFont", "serifFont", "monoFont"] as const;
const themeKeys = [...studioSlideThemeColourKeys, ...themeFontKeys] as const;

/**
 * Checks a deck's theme, which may come from outside: each colour a #RRGGBB
 * hex and each font a short XML-safe name. A part left out takes the default
 * theme's; a part that is not valid is pushed as an issue and takes it too.
 */
export const validateStudioSlideTheme = (
  input: unknown,
  push: (path: string, code: StudioSlidesValidationIssueCode, message: string) => void,
): StudioSlideTheme => {
  const theme: Record<keyof StudioSlideTheme, string> = { ...defaultStudioSlideTheme };
  if (input === undefined) {
    return theme;
  }
  if (!isPlainObject(input)) {
    push("theme", "invalid_payload", "Slides deck theme must be an object.");
    return theme;
  }
  for (const key of studioSlideThemeColourKeys) {
    const val = input[key];
    if (val === undefined) {
      continue;
    }
    if (isValidStudioChartHexColor(val)) {
      theme[key] = val;
    } else {
      push(`theme.${key}`, "invalid_payload", `theme.${key} must be a #RRGGBB hex color.`);
    }
  }
  for (const key of themeFontKeys) {
    const val = input[key];
    if (val === undefined) {
      continue;
    }
    if (
      isXmlSafeString(val) &&
      val.trim().length > 0 &&
      val.length <= studioMaxSlideFontFamilyLength
    ) {
      theme[key] = val;
    } else {
      push(
        `theme.${key}`,
        "invalid_payload",
        `theme.${key} must be a non-empty XML-safe string (max ${studioMaxSlideFontFamilyLength} chars).`,
      );
    }
  }
  return theme;
};

export const sameStudioSlideTheme = (a: StudioSlideTheme, b: StudioSlideTheme): boolean =>
  themeKeys.every((key) => a[key].toLowerCase() === b[key].toLowerCase());

/** The built-in theme the deck uses, or null for any other, such as one an agent chose. */
export const builtInStudioSlideTheme = (theme: StudioSlideTheme): StudioSlideBuiltInTheme | null =>
  studioSlideBuiltInThemes.find((builtIn) => sameStudioSlideTheme(builtIn.theme, theme)) ?? null;

/** Maps each colour that follows the `from` theme to the same place in `to`. */
type Recolour = (color: string) => string;

const colourMap = (from: StudioSlideTheme, to: StudioSlideTheme): Recolour => {
  const map = new Map<string, string>();
  for (const key of studioSlideThemeColourKeys) {
    const old = from[key].toLowerCase();
    if (!map.has(old)) {
      map.set(old, to[key]);
    }
  }
  return (color) => map.get(color.toLowerCase()) ?? color;
};

/** `object` with each named colour that is set recoloured, or `object` itself when none changes. */
const withColours = <T extends object>(
  object: T,
  keys: ReadonlyArray<keyof T & string>,
  recolour: Recolour,
): T => {
  let changed: T | null = null;
  for (const key of keys) {
    const value = object[key];
    if (typeof value !== "string") {
      continue;
    }
    const next = recolour(value);
    if (next !== value) {
      changed ??= { ...object };
      Reflect.set(changed, key, next);
    }
  }
  return changed ?? object;
};

const recolourParagraphs = (
  paragraphs: ReadonlyArray<StudioSlideTextParagraph>,
  recolour: Recolour,
): ReadonlyArray<StudioSlideTextParagraph> => {
  let changed = false;
  const next = paragraphs.map((paragraph) => {
    const runs = paragraph.runs.map((run) => withColours(run, ["color"], recolour));
    if (runs.every((run, i) => run === paragraph.runs[i])) {
      return paragraph;
    }
    changed = true;
    return { ...paragraph, runs };
  });
  return changed ? next : paragraphs;
};

const recolourChart = (chart: StudioChartSpec, recolour: Recolour): StudioChartSpec => {
  const series = chart.series.map((s) => withColours(s, ["color"], recolour));
  const palette = chart.palette?.map((color) => recolour(color));
  const seriesChanged = series.some((s, i) => s !== chart.series[i]);
  const paletteChanged = palette?.some((color, i) => color !== chart.palette?.[i]) === true;
  if (!seriesChanged && !paletteChanged) {
    return chart;
  }
  return { ...chart, series, ...(palette !== undefined ? { palette } : {}) };
};

const recolourElement = (el: StudioSlideElement, recolour: Recolour): StudioSlideElement => {
  switch (el.kind) {
    case "text": {
      const boxed = withColours(el, ["color", "backgroundColor", "borderColor"], recolour);
      const paragraphs = recolourParagraphs(el.paragraphs, recolour);
      return paragraphs === el.paragraphs ? boxed : { ...boxed, paragraphs };
    }
    case "shape": {
      const shape = withColours(el, ["fill", "stroke"], recolour);
      if (shape.label === undefined) {
        return shape;
      }
      const label = withColours(shape.label, ["color"], recolour);
      return label === shape.label ? shape : { ...shape, label };
    }
    case "image":
      return withColours(el, ["stroke"], recolour);
    case "table": {
      const table = withColours(
        el,
        ["headerFill", "headerColor", "stripeFill", "borderColor", "cellColor"],
        recolour,
      );
      if (table.cellFills === undefined) {
        return table;
      }
      const cellFills = table.cellFills.map((row) =>
        row.map((fill) => (fill === null ? null : recolour(fill))),
      );
      const fillsChanged = cellFills.some((row, r) =>
        row.some((fill, c) => fill !== table.cellFills?.[r]?.[c]),
      );
      return fillsChanged ? { ...table, cellFills } : table;
    }
    case "chart": {
      if (el.chart === undefined) {
        return el;
      }
      const chart = recolourChart(el.chart, recolour);
      return chart === el.chart ? el : { ...el, chart };
    }
    default: {
      const exhaustive: never = el;
      return exhaustive;
    }
  }
};

const recolourSlide = (slide: StudioSlide, recolour: Recolour): StudioSlide => {
  const background =
    slide.background === undefined ? undefined : withColours(slide.background, ["color"], recolour);
  const elements = slide.elements.map((el) => recolourElement(el, recolour));
  const elementsChanged = elements.some((el, i) => el !== slide.elements[i]);
  if (background === slide.background && !elementsChanged) {
    return slide;
  }
  return {
    ...slide,
    ...(background !== undefined ? { background } : {}),
    ...(elementsChanged ? { elements } : {}),
  };
};

/** A colour as a change from theme `from` to theme `to` leaves it. */
export const rethemeStudioSlideColour = (
  color: string,
  from: StudioSlideTheme,
  to: StudioSlideTheme,
): string => colourMap(from, to)(color);

/**
 * The deck in `theme`: every colour that follows the deck's theme takes the
 * new theme's colour in the same place, on every slide; every other colour
 * stays. Slides it does not change are kept by reference.
 */
export const rethemeStudioSlidesDeck = (
  deck: StudioSlidesDeck,
  theme: StudioSlideTheme,
): StudioSlidesDeck => {
  if (sameStudioSlideTheme(deck.theme, theme)) {
    return deck;
  }
  const recolour = colourMap(deck.theme, theme);
  return { ...deck, theme, slides: deck.slides.map((slide) => recolourSlide(slide, recolour)) };
};

/** The deck command that gives it a theme. */
export interface StudioSlidesThemeCommand {
  /** Gives the deck a theme, recolouring what follows the theme on every slide. */
  readonly type: "set_theme";
  readonly theme: StudioSlideTheme;
}

/** The deck in the command's theme, or why it cannot take it. */
export const applyStudioSlidesThemeCommand = (
  deck: StudioSlidesDeck,
  command: StudioSlidesThemeCommand,
): StudioSlidesDeck | string => {
  const issues: Array<string> = [];
  const theme = validateStudioSlideTheme(command.theme, (_path, _code, message) => {
    issues.push(message);
  });
  return issues.length === 0 ? rethemeStudioSlidesDeck(deck, theme) : "That theme is not valid.";
};
