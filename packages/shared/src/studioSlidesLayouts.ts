import { newStudioSlideChart } from "./studioSlidesCharts.ts";
import {
  type StudioSlide,
  type StudioSlideElement,
  type StudioSlideLayoutId,
  type StudioSlideTextElement,
  type StudioSlideTheme,
} from "./studioSlidesTypes.ts";

/**
 * Layouts: presets that place starter boxes on a slide. There are no master
 * slides. A slide keeps only which layout it last took; "Change layout" adds
 * the boxes of a layout that are missing and never moves or removes content.
 */

export interface StudioSlideLayout {
  readonly id: StudioSlideLayoutId;
  readonly name: string;
}

/** The layouts in the design's order. */
export const studioSlideLayouts: ReadonlyArray<StudioSlideLayout> = [
  { id: "title", name: "Title" },
  { id: "titleAndBody", name: "Title and body" },
  { id: "twoColumns", name: "Two columns" },
  { id: "section", name: "Section" },
  { id: "titleAndChart", name: "Title and chart" },
  { id: "bigNumber", name: "Big number" },
  { id: "imageAndText", name: "Image and text" },
  { id: "blank", name: "Blank" },
];

export const studioSlideLayoutName = (id: StudioSlideLayoutId): string =>
  studioSlideLayouts.find((layout) => layout.id === id)?.name ?? "Blank";

/** One starter box: the part it plays names its id, so two layouts' titles are the same box. */
type StarterRole = "title" | "subtitle" | "body" | "body2" | "chart" | "number" | "image";

interface StarterBox {
  readonly role: StarterRole;
  /** The starter box, with `id` filled in later. */
  readonly make: (id: string) => StudioSlideElement;
}

const textBox = (
  box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  style: Omit<
    StudioSlideTextElement,
    "id" | "kind" | "paragraphs" | "x" | "y" | "width" | "height"
  >,
  bullets = false,
): ((id: string) => StudioSlideTextElement) => {
  return (id) => ({
    id,
    kind: "text",
    ...box,
    paragraphs: bullets ? [{ runs: [], bullet: true }] : [],
    ...style,
  });
};

const topTitle = textBox(
  { x: 80, y: 48, width: 1120, height: 104 },
  { fontSize: 40, fontWeight: "bold", verticalAlign: "bottom" },
);

/**
 * The starter boxes of a layout in a theme. `dark` says the slide's
 * background is the theme's text colour, as a Section slide's is, so its
 * text takes the background colour to stay readable.
 */
const starterBoxes = (
  layout: StudioSlideLayoutId,
  theme: StudioSlideTheme,
  dark: boolean,
): ReadonlyArray<StarterBox> => {
  const onDark = dark ? { color: theme.background } : {};
  switch (layout) {
    case "title":
      return [
        {
          role: "title",
          make: textBox(
            { x: 96, y: 220, width: 1088, height: 150 },
            {
              fontSize: 56,
              fontWeight: "bold",
              align: "center",
              verticalAlign: "bottom",
              ...onDark,
            },
          ),
        },
        {
          role: "subtitle",
          make: textBox(
            { x: 96, y: 390, width: 1088, height: 80 },
            {
              fontSize: 24,
              align: "center",
              color: dark ? theme.background : theme.mutedForeground,
            },
          ),
        },
      ];
    case "titleAndBody":
      return [
        { role: "title", make: topTitle },
        {
          role: "body",
          make: textBox({ x: 80, y: 176, width: 1120, height: 480 }, { fontSize: 24 }, true),
        },
      ];
    case "twoColumns":
      return [
        { role: "title", make: topTitle },
        {
          role: "body",
          make: textBox({ x: 80, y: 176, width: 536, height: 480 }, { fontSize: 24 }, true),
        },
        {
          role: "body2",
          make: textBox({ x: 664, y: 176, width: 536, height: 480 }, { fontSize: 24 }, true),
        },
      ];
    case "section":
      return [
        {
          role: "title",
          make: textBox(
            { x: 96, y: 400, width: 1088, height: 200 },
            { fontSize: 56, fontWeight: "bold", verticalAlign: "bottom", ...onDark },
          ),
        },
      ];
    case "titleAndChart":
      return [
        { role: "title", make: topTitle },
        {
          role: "chart",
          make: (id) => ({
            ...newStudioSlideChart(id, "column"),
            x: 80,
            y: 176,
            width: 1120,
            height: 480,
          }),
        },
      ];
    case "bigNumber":
      return [
        {
          role: "number",
          make: textBox(
            { x: 96, y: 150, width: 1088, height: 260 },
            {
              fontSize: 160,
              fontWeight: "bold",
              align: "center",
              verticalAlign: "bottom",
              ...onDark,
            },
          ),
        },
        {
          role: "subtitle",
          make: textBox(
            { x: 96, y: 430, width: 1088, height: 100 },
            {
              fontSize: 28,
              align: "center",
              color: dark ? theme.background : theme.mutedForeground,
            },
          ),
        },
      ];
    case "imageAndText":
      return [
        {
          role: "title",
          make: textBox(
            { x: 80, y: 80, width: 560, height: 120 },
            { fontSize: 40, fontWeight: "bold", verticalAlign: "bottom", ...onDark },
          ),
        },
        {
          role: "body",
          make: textBox(
            { x: 80, y: 224, width: 560, height: 416 },
            { fontSize: 24, ...onDark },
            true,
          ),
        },
        {
          // A plain box where the picture goes: a slide shows a picture only
          // once one is chosen, so the starter box holds none.
          role: "image",
          make: (id) => ({
            id,
            kind: "shape",
            shape: "rect",
            x: 704,
            y: 80,
            width: 496,
            height: 560,
            fill: theme.surface,
          }),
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
const fillsRole = (role: StarterRole, el: StudioSlideElement): boolean => {
  switch (role) {
    case "chart":
      return el.kind === "chart";
    case "image":
      return el.kind === "image" || el.kind === "shape";
    default:
      return el.kind === "text";
  }
};

/** How much of `box` the element covers, as a share of the box's area. */
const coveredShare = (box: StudioSlideElement, el: StudioSlideElement): number => {
  const across = Math.min(box.x + box.width, el.x + el.width) - Math.max(box.x, el.x);
  const down = Math.min(box.y + box.height, el.y + el.height) - Math.max(box.y, el.y);
  if (across <= 0 || down <= 0) {
    return 0;
  }
  return (across * down) / (box.width * box.height);
};

/** A starter box is there when an object of its kind covers at least half of it. */
const isPlaced = (box: StudioSlideElement, role: StarterRole, slide: StudioSlide): boolean =>
  slide.elements.some((el) => fillsRole(role, el) && coveredShare(box, el) >= 0.5);

/** Whether a slide's background is the theme's text colour, the dark of a Section slide. */
const hasDarkBackground = (slide: StudioSlide, theme: StudioSlideTheme): boolean =>
  slide.background?.color?.toLowerCase() === theme.foreground.toLowerCase();

/** A new slide from `layout`; its objects' ids are made from `slideId`. */
export const newStudioSlideFromLayout = (
  layout: StudioSlideLayoutId,
  slideId: string,
  theme: StudioSlideTheme,
): StudioSlide => {
  const dark = layout === "section";
  return {
    id: slideId,
    layout,
    ...(dark ? { background: { color: theme.foreground } } : {}),
    elements: starterBoxes(layout, theme, dark).map((box) => box.make(`${slideId}-${box.role}`)),
  };
};

/**
 * The starter boxes of `layout` the slide lacks, ids made from `idPrefix`.
 * A box is missing unless an object of its kind covers at least half of its
 * place, so a slide made without a layout, as an agent makes one, gains only
 * boxes where nothing of their kind is.
 */
export const missingStudioSlideLayoutBoxes = (
  slide: StudioSlide,
  layout: StudioSlideLayoutId,
  idPrefix: string,
  theme: StudioSlideTheme,
): ReadonlyArray<StudioSlideElement> =>
  starterBoxes(layout, theme, hasDarkBackground(slide, theme))
    .map((box) => ({ role: box.role, element: box.make(`${idPrefix}-${box.role}`) }))
    .filter(({ role, element }) => !isPlaced(element, role, slide))
    .map(({ element }) => element);
