import { newStudioSlideChart } from "./studioSlidesCharts.ts";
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

interface StarterBox {
  readonly role: StudioSlideLayoutRole;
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
const isPlaced = (
  box: StudioSlideElement,
  role: StudioSlideLayoutRole,
  slide: StudioSlide,
): boolean => slide.elements.some((el) => fillsRole(role, el) && coveredShare(box, el) >= 0.5);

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
 * The parts of `layout` the slide lacks. A part is missing unless an object
 * of its kind covers at least half of its place, so a slide made without a
 * layout, as an agent makes one, gains boxes only where nothing of their kind is.
 */
export const missingStudioSlideLayoutRoles = (
  slide: StudioSlide,
  layout: StudioSlideLayoutId,
  theme: StudioSlideTheme,
): ReadonlyArray<StudioSlideLayoutRole> =>
  starterBoxes(layout, theme, hasDarkBackground(slide, theme))
    .filter((box) => !isPlaced(box.make("probe"), box.role, slide))
    .map((box) => box.role);

/** The slide commands about a slide's layout and background. */
export type StudioSlidesLayoutCommand =
  | {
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
    }
  | {
      /** Sets a slide's background colour; null returns it to the theme's. */
      readonly type: "set_background";
      readonly slideId: string;
      readonly color: string | null;
    };

/** The ids `apply_layout` gives the boxes it adds. */
export const studioSlideLayoutBoxIds = (
  command: Extract<StudioSlidesLayoutCommand, { readonly type: "apply_layout" }>,
): ReadonlyArray<string> => command.roles.map((role) => `${command.idPrefix}-${role}`);

/**
 * The slide after a layout or background command, or why it cannot change.
 * `idInUse` says whether an id is taken anywhere in the deck.
 */
export const applyStudioSlidesLayoutCommand = (
  slide: StudioSlide,
  command: StudioSlidesLayoutCommand,
  theme: StudioSlideTheme,
  idInUse: (id: string) => boolean,
): StudioSlide | string => {
  switch (command.type) {
    case "apply_layout": {
      const wanted = new Set(command.roles);
      const added = starterBoxes(command.layout, theme, hasDarkBackground(slide, theme))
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
    }
    case "set_background": {
      if ((slide.background?.color ?? null) === command.color) {
        return slide;
      }
      const { background: oldBackground, ...rest } = slide;
      const assetId = oldBackground?.assetId;
      const background = {
        ...(assetId !== undefined ? { assetId } : {}),
        ...(command.color !== null ? { color: command.color } : {}),
      };
      return Object.keys(background).length > 0 ? { ...rest, background } : rest;
    }
    default: {
      const exhaustive: never = command;
      return exhaustive;
    }
  }
};
