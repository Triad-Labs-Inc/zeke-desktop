import type { WhiteboardColor } from "@zeke/shared/whiteboard";

/**
 * Every colour the canvas draws with, by theme. Items store a colour's
 * name (`whiteboardColors`), so one board reads well in both.
 *
 * Light values are the design file's. Two kinds of clay are deeper than
 * its `#C2603F`, which gives text only 4.1:1 on the board and 4.2:1 under
 * white: `fills.clay` and `texts.clay`. `looks.test.ts` holds every
 * text colour to 4.5:1.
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
  /** An item too small to draw in full. */
  readonly tinyShape: string;
  /** The person's own selection. */
  readonly selection: string;
  readonly selectionFill: string;
  readonly handleFill: string;
  readonly shadow: string;
  readonly liftedShadow: string;
  /** Around a pointer, so it shows on any colour. */
  readonly pointerOutline: string;
}

const lightInk = "#37352F";
const darkInk = "#F2F1EF";
const darkBoard = "#191816";

export const boardThemes: Readonly<Record<BoardThemeName, BoardTheme>> = {
  light: {
    board: "#FDFDFC",
    dot: "#DEDDD9",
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
    cardFill: "#FFFFFF",
    cardOutline: "#DEDDD9",
    lockedFill: "#F7F6F3",
    newText: "#2F7D4F",
    placeholder: "#E9E9E7",
    frameFill: "#FFFFFF99",
    frameOutline: "#C4C3BF",
    mutedText: "#72716E",
    tinyShape: "#DEDDD9",
    selection: "#C2603F",
    selectionFill: "#C2603F14",
    handleFill: "#FFFFFF",
    shadow: "#37352F33",
    liftedShadow: "#37352F40",
    pointerOutline: "#FFFFFF",
  },
  dark: {
    board: darkBoard,
    dot: "#34312F",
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
      clay: darkBoard,
      ink: darkBoard,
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
    cardFill: "#22211F",
    cardOutline: "#34312F",
    lockedFill: "#1D1C1A",
    newText: "#4CC38A",
    placeholder: "#34312F",
    frameFill: "#22211F80",
    frameOutline: "#4A4744",
    mutedText: "#A39F9A",
    tinyShape: "#4A4744",
    selection: "#E08B6B",
    selectionFill: "#E08B6B1F",
    handleFill: darkBoard,
    shadow: "#00000066",
    liftedShadow: "#00000099",
    pointerOutline: darkBoard,
  },
};
