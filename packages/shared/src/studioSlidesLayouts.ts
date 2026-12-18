import { newStudioSlideChart } from "./studioSlidesCharts.ts";
import { elementBox, rectOverlapWithBox } from "./studioSlidesGeometry.ts";
import {
  type StudioSlide,
  type StudioSlideElement,
  type StudioSlideLayoutId,
  studioMaxElementsPerSlide,
  type StudioSlideTextElement,
  type StudioSlideTheme,
} from "./studioSlidesTypes.ts";

/**
 * Layouts: presets that place starter boxes on a slide. There are no master
 * slides. A slide keeps only which layout it last took; "Change layout" adds
 * the boxes of a layout that are missing and never moves or removes content.
 */

/** Each layout's name, as the pickers show it; they list layouts in `studioSlideLayoutIds` order. */
export const studioSlideLayoutNames: Readonly<Record<StudioSlideLayoutId, string>> = {
  title: "Title",
  titleAndBody: "Title and body",
  twoColumns: "Two columns",
  section: "Section",
  titleAndChart: "Title and chart",
  bigNumber: "Big number",
  imageAndText: "Image and text",
  blank: "Blank",
};

/** The layout a new slide takes after one with none, as an agent's slides have none. */
export const fallbackStudioSlideLayout: StudioSlideLayoutId = "titleAndBody";

/** The part a starter box plays; it names the box's id, so two layouts' titles are the same box. */
export type StudioSlideLayoutRole =
  "title" | "subtitle" | "body" | "body2" | "chart" | "number" | "image";

interface StarterRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface StarterBox {
  readonly role: StudioSlideLayoutRole;
  /** Where the box sits. */
  readonly rect: StarterRect;
  /** The box itself, given its id. */
  readonly make: (id: string) => StudioSlideElement;
}

/** A starter text box's place and how it is made, for a `StarterBox`. */
const textBox = (
  rect: StarterRect,
  style: Omit<
    StudioSlideTextElement,
    "id" | "kind" | "paragraphs" | "x" | "y" | "width" | "height"
  >,
  bullets = false,
): Omit<StarterBox, "role"> => ({
  rect,
  make: (id) => ({
    id,
    kind: "text",
    ...rect,
    paragraphs: bullets ? [{ runs: [], bullet: true }] : [],
    ...style,
  }),
});

/** The title across the top that several layouts share, in `textColour` when it has one. */
const topTitle = (textColour: { readonly color?: string }) =>
  textBox(
    { x: 80, y: 48, width: 1120, height: 104 },
    { fontSize: 40, fontWeight: "bold", verticalAlign: "bottom", ...textColour },
  );

const chartRect: StarterRect = { x: 80, y: 176, width: 1120, height: 480 };
const imageRect: StarterRect = { x: 704, y: 80, width: 496, height: 560 };

/** A #RRGGBB colour's relative luminance, as WCAG defines it. */
const luminance = (hex: string): number => {
  const channel = (at: number) => {
    const value = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return value <= 0.039_28 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
};

/** The WCAG contrast ratio between two #RRGGBB colours. */
const contrast = (a: string, b: string): number => {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
};

/** The colour a slide shows behind its objects: its own, else the theme's background. */
const slideBackground = (slide: StudioSlide, theme: StudioSlideTheme): string =>
  slide.background?.color ?? theme.background;

/**
 * The colours of starter text on `background`: text in the theme's text
 * colour, or in its background colour where that reads better, as on a
 * Section slide; a subtitle in the muted colour only where it keeps 3:1.
 */
const starterTextColours = (background: string, theme: StudioSlideTheme) => {
  const textTakesThemeBackground =
    contrast(background, theme.background) > contrast(background, theme.foreground);
  const text = textTakesThemeBackground ? theme.background : theme.foreground;
  const muted =
    !textTakesThemeBackground && contrast(background, theme.mutedForeground) >= 3
      ? theme.mutedForeground
      : text;
  return {
    /** Spread into a text box: no colour of its own where the theme's text colour reads. */
    textColour: textTakesThemeBackground ? { color: theme.background } : {},
    mutedColour: muted,
  };
};

/** The starter boxes of a layout in a theme, coloured to read on the slide's `background`. */
const starterBoxes = (
  layout: StudioSlideLayoutId,
  theme: StudioSlideTheme,
  background: string,
): ReadonlyArray<StarterBox> => {
  const { textColour, mutedColour } = starterTextColours(background, theme);
  switch (layout) {
    case "title":
      return [
        {
          role: "title",
          ...textBox(
            { x: 96, y: 220, width: 1088, height: 150 },
            {
              fontSize: 56,
              fontWeight: "bold",
              align: "center",
              verticalAlign: "bottom",
              ...textColour,
            },
          ),
        },
        {
          role: "subtitle",
          ...textBox(
            { x: 96, y: 390, width: 1088, height: 80 },
            {
              fontSize: 24,
              align: "center",
              color: mutedColour,
            },
          ),
        },
      ];
    case "titleAndBody":
      return [
        { role: "title", ...topTitle(textColour) },
        {
          role: "body",
          ...textBox(
            { x: 80, y: 176, width: 1120, height: 480 },
            { fontSize: 24, ...textColour },
            true,
          ),
        },
      ];
    case "twoColumns":
      return [
        { role: "title", ...topTitle(textColour) },
        {
          role: "body",
          ...textBox(
            { x: 80, y: 176, width: 536, height: 480 },
            { fontSize: 24, ...textColour },
            true,
          ),
        },
        {
          role: "body2",
          ...textBox(
            { x: 664, y: 176, width: 536, height: 480 },
            { fontSize: 24, ...textColour },
            true,
          ),
        },
      ];
    case "section":
      return [
        {
          role: "title",
          ...textBox(
            { x: 96, y: 400, width: 1088, height: 200 },
            { fontSize: 56, fontWeight: "bold", verticalAlign: "bottom", ...textColour },
          ),
        },
      ];
    case "titleAndChart":
      return [
        { role: "title", ...topTitle(textColour) },
        {
          role: "chart",
          rect: chartRect,
          make: (id) => ({ ...newStudioSlideChart(id, "column"), ...chartRect }),
        },
      ];
    case "bigNumber":
      return [
        {
          role: "number",
          ...textBox(
            { x: 96, y: 150, width: 1088, height: 260 },
            {
              fontSize: 160,
              fontWeight: "bold",
              align: "center",
              verticalAlign: "bottom",
              ...textColour,
            },
          ),
        },
        {
          role: "subtitle",
          ...textBox(
            { x: 96, y: 430, width: 1088, height: 100 },
            {
              fontSize: 28,
              align: "center",
              color: mutedColour,
            },
          ),
        },
      ];
    case "imageAndText":
      return [
        {
          role: "title",
          ...textBox(
            { x: 80, y: 80, width: 560, height: 120 },
            { fontSize: 40, fontWeight: "bold", verticalAlign: "bottom", ...textColour },
          ),
        },
        {
          role: "body",
          ...textBox(
            { x: 80, y: 224, width: 560, height: 416 },
            { fontSize: 24, ...textColour },
            true,
          ),
        },
        {
          // A plain box where the picture goes: a slide shows a picture only
          // once one is chosen, so the starter box holds none.
          role: "image",
          rect: imageRect,
          make: (id) => ({ id, kind: "shape", shape: "rect", ...imageRect, fill: theme.surface }),
        },
      ];
    case "blank":
      return [];
    default: {
      const exhaustive: never = layout;
      return exhaustive;
    }
  }
};

/** The kinds of object that already fill a starter box's place. */
const fillsRole = (role: StudioSlideLayoutRole, el: StudioSlideElement): boolean => {
  switch (role) {
    case "chart":
      return el.kind === "chart";
    case "image":
      return el.kind === "image" || el.kind === "shape";
    default:
      return el.kind === "text";
  }
};

/** How much of `box` the element covers, turned as it is, as a share of the box's area. */
const coveredShare = (box: StarterRect, el: StudioSlideElement): number =>
  rectOverlapWithBox(box, elementBox(el)) / (box.width * box.height);

/** A starter box is there when an object of its kind covers at least half of it. */
const isPlaced = (box: StarterBox, slide: StudioSlide): boolean =>
  slide.elements.some((el) => fillsRole(box.role, el) && coveredShare(box.rect, el) >= 0.5);

/** A new slide from `layout`; its objects' ids are made from `slideId`. */
export const newStudioSlideFromLayout = (
  layout: StudioSlideLayoutId,
  slideId: string,
  theme: StudioSlideTheme,
): StudioSlide => {
  // A Section slide's background is the theme's text colour.
  const background = layout === "section" ? theme.foreground : undefined;
  return {
    id: slideId,
    layout,
    ...(background !== undefined ? { background: { color: background } } : {}),
    elements: starterBoxes(layout, theme, background ?? theme.background).map((box) =>
      box.make(`${slideId}-${box.role}`),
    ),
  };
};

/**
 * The parts of `layout` the slide lacks. A part is missing unless an object
 * of its kind covers at least half of its place, so a slide made without a
 * layout, as an agent makes one, gains boxes only where nothing of their kind is.
 */
export const missingStudioSlideLayoutRoles = (
  slide: StudioSlide,
  layout: StudioSlideLayoutId,
  theme: StudioSlideTheme,
): ReadonlyArray<StudioSlideLayoutRole> =>
  starterBoxes(layout, theme, slideBackground(slide, theme))
    .filter((box) => !isPlaced(box, slide))
    .map((box) => box.role);

/** The slide command that gives a slide a layout. */
export type StudioSlidesLayoutCommand = {
  /**
   * Gives a slide a layout and adds the starter boxes for `roles`, the
   * parts the person saw missing, never moving or removing what is on
   * it. The roles travel with the command, so replaying it onto another
   * writer's newer deck adds the same boxes, with the same ids, or none.
   */
  readonly type: "apply_layout";
  readonly slideId: string;
  readonly layout: StudioSlideLayoutId;
  readonly roles: ReadonlyArray<StudioSlideLayoutRole>;
  /** Added boxes get ids made from it. */
  readonly idPrefix: string;
};

/** The ids `apply_layout` gives the boxes it adds. */
export const studioSlideLayoutBoxIds = (
  command: StudioSlidesLayoutCommand,
): ReadonlyArray<string> => command.roles.map((role) => `${command.idPrefix}-${role}`);

/**
 * The slide after a layout command, or why it cannot change.
 * `idInUse` says whether an id is taken anywhere in the deck.
 */
export const applyStudioSlidesLayoutCommand = (
  slide: StudioSlide,
  command: StudioSlidesLayoutCommand,
  theme: StudioSlideTheme,
  idInUse: (id: string) => boolean,
): StudioSlide | string => {
  const wanted = new Set(command.roles);
  const added = starterBoxes(command.layout, theme, slideBackground(slide, theme))
    .filter((box) => wanted.has(box.role))
    .map((box) => box.make(`${command.idPrefix}-${box.role}`));
  if (added.length !== wanted.size) {
    return "That layout has no such box.";
  }
  if (slide.elements.length + added.length > studioMaxElementsPerSlide) {
    return `This slide has no room for that layout's boxes. A slide holds at most ${studioMaxElementsPerSlide} objects.`;
  }
  if (added.some((el) => idInUse(el.id))) {
    return "That object id is already in use.";
  }
  if (added.length === 0 && slide.layout === command.layout) {
    return slide;
  }
  return { ...slide, layout: command.layout, elements: [...slide.elements, ...added] };
};
