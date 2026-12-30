import type { WhiteboardColor } from "@zeke/shared/whiteboard";

/**
 * Every colour the canvas draws with, by theme. Items store a colour's
 * name (`whiteboardColors`), so one board reads well in both.
 *
 * The colours people draw with stay as they are when the app's own change, or
 * boards already made would. The rest is Zeke's own, from the app's tokens.
 *
 * `fills.clay` and `texts.clay` are deeper than the pen's clay, which is too
 * light for text. `looks.test.ts` holds every text colour to 4.5:1.
 */

export type BoardThemeName = "light" | "dark";

type Palette = Readonly<Record<WhiteboardColor, string>>;

export interface BoardTheme {
  readonly board: string;
  readonly dot: string;
  /** Stickies and shapes, by the item's colour. */
  readonly fills: Palette;
  /** The text on each of `fills`. */
  readonly textOnFills: Palette;
  /** Pen strokes and arrows. */
  readonly strokes: Palette;
  /** Text standing on the board itself. */
  readonly texts: Palette;
  /** A shape's outline, and every outline of the Sketchy look. */
  readonly outline: string;
  readonly cardFill: string;
  readonly cardOutline: string;
  /** A card the person may not open, and the heading row of a sheet's. */
  readonly lockedFill: string;
  /** What changed a moment ago. */
  readonly newText: string;
  /** What stands in for a card's text or a picture on its way. */
  readonly placeholder: string;
  readonly frameFill: string;
  readonly frameOutline: string;
  readonly mutedText: string;
  /** The one series of a chart card that names no colours; `null` for the chart's own default. */
  readonly soleSeries: string | null;
  /** An item too small to draw in full. */
  readonly tinyShape: string;
  /** The person's own selection. */
  readonly selection: string;
  readonly selectionFill: string;
  readonly handleFill: string;
  /** Around what an agent changed, on request: the app's `--control-border`. */
  readonly changed: string;
  readonly shadow: string;
  readonly liftedShadow: string;
  /** Around a pointer, so it shows on any colour. */
  readonly pointerOutline: string;
}

/** The ink people draw and write with, and the dark one for text on a light fill. */
const lightInk = "#37352F";
const darkInk = "#F2F1EF";
const darkOnFill = "#191816";

export const boardThemes: Readonly<Record<BoardThemeName, BoardTheme>> = {
  light: {
    board: "#FFFFFF",
    dot: "#D8DBE2",
    fills: {
      yellow: "#FBE6A2",
      pink: "#F6CDC2",
      blue: "#CBD8EC",
      green: "#CCE2CF",
      white: "#FFFFFF",
      gray: "#E9E9E7",
      clay: "#B9573A",
      ink: lightInk,
    },
    textOnFills: {
      yellow: lightInk,
      pink: lightInk,
      blue: lightInk,
      green: lightInk,
      white: lightInk,
      gray: lightInk,
      clay: "#FFFFFF",
      ink: "#FFFFFF",
    },
    strokes: {
      yellow: "#8A6A14",
      pink: "#B0486A",
      blue: "#4A6FB5",
      green: "#2F7D4F",
      white: "#FFFFFF",
      gray: "#72716E",
      clay: "#C2603F",
      ink: lightInk,
    },
    texts: {
      yellow: "#8A6A14",
      pink: "#B0486A",
      blue: "#4A6FB5",
      green: "#2F7D4F",
      // White text would vanish on a white board.
      white: "#72716E",
      gray: "#72716E",
      clay: "#B9573A",
      ink: lightInk,
    },
    outline: lightInk,
    cardFill: "#FCFCFD",
    cardOutline: "#E3E5EA",
    lockedFill: "#F6F6F8",
    newText: "#1F6A3F",
    placeholder: "#EDEEF2",
    frameFill: "#FFFFFF99",
    frameOutline: "#C5C8D0",
    mutedText: "#5F636E",
    soleSeries: null,
    tinyShape: "#D8DBE2",
    selection: "#416181",
    selectionFill: "#41618114",
    handleFill: "#FFFFFF",
    changed: "#767A86",
    shadow: "#1F202433",
    liftedShadow: "#1F202440",
    pointerOutline: "#FFFFFF",
  },
  dark: {
    board: "#151619",
    dot: "#2B2D34",
    fills: {
      yellow: "#4A4020",
      pink: "#4D302B",
      blue: "#2C3A52",
      green: "#2B4033",
      white: "#22211F",
      gray: "#34312F",
      clay: "#E08B6B",
      ink: darkInk,
    },
    textOnFills: {
      yellow: darkInk,
      pink: darkInk,
      blue: darkInk,
      green: darkInk,
      white: darkInk,
      gray: darkInk,
      clay: darkOnFill,
      ink: darkOnFill,
    },
    strokes: {
      yellow: "#E0BE62",
      pink: "#E79BB0",
      blue: "#8FACE0",
      green: "#4CC38A",
      white: darkInk,
      gray: "#A39F9A",
      clay: "#E08B6B",
      ink: darkInk,
    },
    texts: {
      yellow: "#E0BE62",
      pink: "#E79BB0",
      blue: "#8FACE0",
      green: "#4CC38A",
      white: darkInk,
      gray: "#A39F9A",
      clay: "#E08B6B",
      ink: darkInk,
    },
    outline: "#A39F9A",
    cardFill: "#1C1D21",
    cardOutline: "#2B2D34",
    lockedFill: "#18191D",
    newText: "#86E0AA",
    placeholder: "#24262C",
    frameFill: "#1C1D2180",
    frameOutline: "#41444E",
    mutedText: "#9699A3",
    soleSeries: null,
    tinyShape: "#41444E",
    selection: "#9DBDDD",
    selectionFill: "#9DBDDD1F",
    handleFill: "#151619",
    changed: "#80848F",
    shadow: "#00000066",
    liftedShadow: "#00000099",
    pointerOutline: "#151619",
  },
};

/**
 * What a board's PNG and PDF are drawn with. A file people already share does
 * not change its look when the app does, so its values are its own.
 */
export const boardExportTheme: BoardTheme = {
  ...boardThemes.light,
  board: "#FDFDFC",
  dot: "#DEDDD9",
  cardFill: "#FFFFFF",
  cardOutline: "#DEDDD9",
  lockedFill: "#F7F6F3",
  newText: "#2F7D4F",
  placeholder: "#E9E9E7",
  frameFill: "#FFFFFF99",
  frameOutline: "#C4C3BF",
  mutedText: "#72716E",
  soleSeries: "#C2603F",
  tinyShape: "#DEDDD9",
  shadow: "#37352F33",
  liftedShadow: "#37352F40",
};
