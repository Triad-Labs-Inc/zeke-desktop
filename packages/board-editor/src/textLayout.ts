import {
  type WhiteboardBox,
  type WhiteboardItem,
  type WhiteboardLook,
  whiteboardLooks,
  whiteboardMaxFontSize,
  whiteboardMaxSize,
  whiteboardMinFontSize,
  type WhiteboardShape,
} from "@zeke/shared/whiteboard";
import { clamp } from "./geometry.ts";
import { charactersOf, unbrokenParts, wrapText } from "./textWrap.ts";

/** A font the canvas draws with. Sizes are board units. */
export interface BoardFont {
  readonly family: string;
  readonly weight: number;
  /** Space added after each letter, as a share of the size. */
  readonly spacing: number;
}

/** How wide `text` is at `size`, as a share of that size. */
export type MeasureText = (text: string, font: BoardFont, size: number) => number;

const handwriting = '"Shantell Sans Variable", "Shantell Sans", system-ui, sans-serif';
const sans = '"Geist Variable", "Geist", system-ui, sans-serif';
const display = '"Manrope Variable", "Manrope", system-ui, sans-serif';

/** Text in a sticky or a shape. */
export const bodyFonts: Readonly<Record<WhiteboardLook, BoardFont>> = {
  clean: { family: sans, weight: 500, spacing: 0 },
  sketchy: { family: handwriting, weight: 500, spacing: 0 },
};

/** Text standing on the board. */
export const headingFonts: Readonly<Record<WhiteboardLook, BoardFont>> = {
  clean: { family: display, weight: 700, spacing: -0.02 },
  sketchy: { family: handwriting, weight: 700, spacing: -0.02 },
};

export const frameTitleFonts: Readonly<Record<WhiteboardLook, BoardFont>> = {
  clean: { family: sans, weight: 600, spacing: 0 },
  sketchy: { family: handwriting, weight: 600, spacing: 0 },
};

/** The fonts a board needs before its text can be measured. */
export const boardFonts: ReadonlyArray<BoardFont> = whiteboardLooks.flatMap((look) => [
  bodyFonts[look],
  headingFonts[look],
  frameTitleFonts[look],
]);

export const cssFont = (font: BoardFont, size: number): string =>
  `${font.weight} ${size}px ${font.family}`;

export const boxTextPadding = 14;
const boxLineHeight = 21 / 16;
const headingLineHeight = 40 / 32;
/** Text in a box is as large as fits, and at least the smallest size. */
const boxTextSizes: ReadonlyArray<number> = [20, 18, 16, 14, 12, 10];
const smallestBoxTextSize = 8;
/** Text shrinks no further than this to keep a word whole; a longer word breaks. */
const smallestForWholeWords = 10;
/** A line of standing text is at most this many times its size wide. */
const headingLineWidth = 30;

export interface TextLayout {
  readonly lines: ReadonlyArray<string>;
  readonly size: number;
  /** From one line to the next, in board units. */
  readonly lineHeight: number;
  readonly font: BoardFont;
}

/** The share of a shape's box its text may fill: what fits inside its outline. */
const textShare = (shape: WhiteboardShape) =>
  shape === "ellipse" ? 0.75 : shape === "diamond" ? 0.6 : 1;

type TextBox = Extract<WhiteboardItem, { type: "sticky" | "shape" }>;

const outlineOf = (item: TextBox): WhiteboardShape => (item.type === "shape" ? item.shape : "rect");

/** The area of a sticky or a shape its text is laid out in. */
export const textAreaOf = (
  item: TextBox,
  [, , width, height]: WhiteboardBox,
): { readonly width: number; readonly height: number } => {
  const shape = outlineOf(item);
  const padding = 2 * (shape === "rect" ? boxTextPadding : 4);
  return {
    width: Math.max(8, width * textShare(shape) - padding),
    height: Math.max(8, height * textShare(shape) - padding),
  };
};

const linesIn = (
  text: string,
  width: number,
  size: number,
  font: BoardFont,
  measure: MeasureText,
) => wrapText(text, width / size, (part) => measure(part, font, size));

/**
 * The text of a sticky or a shape with the box `box`: the largest size at
 * which it fits in both looks with no word broken, so switching the look
 * never changes it.
 */
export const boxTextLayout = (
  item: TextBox,
  box: WhiteboardBox,
  look: WhiteboardLook,
  measure: MeasureText,
): TextLayout => {
  const area = textAreaOf(item, box);
  const linesAt = (size: number, font: BoardFont) =>
    linesIn(item.text, area.width, size, font, measure);
  const fits = (lines: ReadonlyArray<string>, size: number) =>
    lines.length * size * boxLineHeight <= area.height + 0.5;
  const font = bodyFonts[look];
  const otherFont = bodyFonts[look === "clean" ? "sketchy" : "clean"];
  const layout = (size: number, lines: ReadonlyArray<string>): TextLayout => ({
    lines,
    size,
    lineHeight: size * boxLineHeight,
    font,
  });
  const words = [...new Set(unbrokenParts(item.text))];
  const holdsWords = (size: number) =>
    [font, otherFont].every((each) =>
      words.every((word) => measure(word, each, size) <= area.width / size),
    );
  for (const size of boxTextSizes) {
    if (size > smallestForWholeWords && !holdsWords(size)) continue;
    const lines = linesAt(size, font);
    if (fits(lines, size) && fits(linesAt(size, otherFont), size)) return layout(size, lines);
  }
  return layout(smallestBoxTextSize, linesAt(smallestBoxTextSize, font));
};

/** `box`, taller when the item's text needs it at the smallest size, in either look. */
export const boxHoldingText = (
  item: TextBox,
  box: WhiteboardBox,
  measure: MeasureText,
): WhiteboardBox => {
  const area = textAreaOf(item, box);
  const size = smallestBoxTextSize;
  const lines = Math.max(
    ...whiteboardLooks.map(
      (look) => linesIn(item.text, area.width, size, bodyFonts[look], measure).length,
    ),
  );
  const missing = lines * size * boxLineHeight - area.height;
  if (missing <= 0) return box;
  const height = Math.min(whiteboardMaxSize, box[3] + missing / textShare(outlineOf(item)));
  return [box[0], box[1], box[2], Math.ceil(height)];
};

export const headingLayout = (
  text: string,
  size: number,
  look: WhiteboardLook,
  measure: MeasureText,
): TextLayout => {
  const font = headingFonts[look];
  return {
    lines: linesIn(text, headingLineWidth * size, size, font, measure),
    size,
    lineHeight: size * headingLineHeight,
    font,
  };
};

/** How wide standing text may get before it wraps. */
export const headingMaxWidth = (size: number): number => headingLineWidth * size;

/** How large a box standing text takes: wide and tall enough in either look. */
export const headingSize = (
  text: string,
  fontSize: number,
  measure: MeasureText,
): { readonly width: number; readonly height: number } => {
  let width = fontSize;
  let height = 0;
  for (const look of whiteboardLooks) {
    const { lines, lineHeight, font } = headingLayout(text, fontSize, look, measure);
    for (const line of lines) width = Math.max(width, measure(line, font, fontSize) * fontSize);
    height = Math.max(height, lines.length * lineHeight);
  }
  return {
    width: Math.min(whiteboardMaxSize, Math.ceil(width) + 2),
    height: Math.min(whiteboardMaxSize, Math.ceil(height)),
  };
};

export const clampFontSize = (size: number): number =>
  clamp(Math.round(size), whiteboardMinFontSize, whiteboardMaxFontSize);

const frameTitleSize = 14;
export const frameTitleGap = 6;

/**
 * A frame's title stands above its box. Zoomed out it keeps its size on
 * the screen, because it is what tells one part of a large board from
 * another.
 */
export const frameTitleHeight = (zoom: number): number =>
  (frameTitleSize * boxLineHeight) / Math.min(1, zoom);

export const frameTitleFontSize = (zoom: number): number => frameTitleSize / Math.min(1, zoom);

/** What a frame without a title shows. */
export const untitledFrame = "Frame";

/** `text` on one line, cut with an ellipsis to fit `width`. */
export const oneLine = (
  text: string,
  width: number,
  size: number,
  font: BoardFont,
  measure: MeasureText,
): string => {
  const line = text.replaceAll(/\s+/g, " ").trim();
  if (measure(line, font, size) * size <= width) return line;
  let low = 0;
  let high = line.length;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (measure(`${line.slice(0, middle).trimEnd()}…`, font, size) * size <= width) low = middle;
    else high = middle - 1;
  }
  return low === 0 ? "" : `${line.slice(0, low).trimEnd()}…`;
};

const measuredSize = 100;
/** Emoji are pictures made for certain sizes: their width does not grow in proportion. */
const hasEmoji = /\p{Extended_Pictographic}/u;
const maxMeasuredWords = 20_000;

/**
 * Measures with `context`, each piece of text once: the width of letters
 * grows in proportion to the size, so one measure serves them all.
 */
export const makeTextMeasurer = (
  context: CanvasRenderingContext2D,
): { readonly measure: MeasureText; readonly forget: () => void } => {
  const widths = new Map<string, number>();
  let current = "";
  return {
    measure: (text, font, size) => {
      const at = hasEmoji.test(text) ? size : measuredSize;
      const key = `${at} ${font.weight} ${font.spacing} ${font.family}\n${text}`;
      const known = widths.get(key);
      if (known !== undefined) return known;
      const wanted = cssFont(font, at);
      if (current !== wanted) {
        context.font = wanted;
        context.textRendering = "geometricPrecision";
        current = wanted;
      }
      const width =
        context.measureText(text).width / at +
        (font.spacing === 0 ? 0 : charactersOf(text).length * font.spacing);
      if (widths.size >= maxMeasuredWords) widths.clear();
      widths.set(key, width);
      return width;
    },
    forget: () => {
      widths.clear();
      current = "";
    },
  };
};
