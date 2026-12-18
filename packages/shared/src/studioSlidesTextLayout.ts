import type {
  StudioSlideFontFamily,
  StudioSlideTextAlign,
  StudioSlideTextElement,
  StudioSlideTextParagraph,
  StudioSlideTextRun,
} from "./studioSlidesTypes.ts";

/**
 * Pure, Effect-free text measurement, line wrapping and text-box layout for
 * Native Slides. The React canvas, the SVG and print renderer, the overflow
 * check and the exporters all use it, so line breaks match everywhere.
 */

const narrowChars = new Set([
  "i",
  "l",
  "t",
  "I",
  "j",
  "f",
  "r",
  ".",
  ",",
  ":",
  ";",
  "!",
  "|",
  "'",
  " ",
]);
const wideChars = new Set(["W", "M", "w", "m", "@", "%", "#"]);

const estimateCharWidthFactor = (ch: string, fontFamily: StudioSlideFontFamily): number => {
  if (fontFamily === "mono") {
    const code = ch.codePointAt(0) ?? 0;
    return code > 0x2e80 ? 1.05 : 0.6;
  }
  const code = ch.codePointAt(0) ?? 0;
  if (code > 0x2e80) {
    return 1.0;
  }
  if (narrowChars.has(ch)) {
    return fontFamily === "serif" ? 0.34 : 0.32;
  }
  if (wideChars.has(ch)) {
    return fontFamily === "serif" ? 0.78 : 0.76;
  }
  if (code >= 65 && code <= 90) {
    return fontFamily === "serif" ? 0.66 : 0.64;
  }
  return fontFamily === "serif" ? 0.54 : 0.53;
};

const charWidth = (ch: string, fontSize: number, fontFamily: StudioSlideFontFamily): number =>
  estimateCharWidthFactor(ch, fontFamily) * fontSize;

export const estimateStudioSlideTextWidth = (
  text: string,
  fontSize: number,
  fontFamily: StudioSlideFontFamily = "sans",
): number => {
  let width = 0;
  for (const ch of text) {
    width += charWidth(ch, fontSize, fontFamily);
  }
  return width;
};

/** One character of a paragraph with the run it is drawn from. */
interface StyledChar {
  readonly ch: string;
  readonly style: StudioSlideTextRun;
}

const whitespacePattern = /\s/;

const widthOf = (
  chars: ReadonlyArray<StyledChar>,
  fontSize: number,
  fontFamily: StudioSlideFontFamily,
): number => {
  let width = 0;
  for (const { ch } of chars) {
    width += charWidth(ch, fontSize, fontFamily);
  }
  return width;
};

const breakLongWord = (
  word: ReadonlyArray<StyledChar>,
  maxWidthPx: number,
  fontSize: number,
  fontFamily: StudioSlideFontFamily,
): ReadonlyArray<ReadonlyArray<StyledChar>> => {
  const parts: Array<Array<StyledChar>> = [];
  let current: Array<StyledChar> = [];
  let currentWidth = 0;
  for (const char of word) {
    const chWidth = charWidth(char.ch, fontSize, fontFamily);
    if (current.length > 0 && currentWidth + chWidth > maxWidthPx) {
      parts.push(current);
      current = [char];
      currentWidth = chWidth;
    } else {
      current.push(char);
      currentWidth += chWidth;
    }
  }
  if (current.length > 0) {
    parts.push(current);
  }
  return parts;
};

/**
 * Greedy word wrap of one paragraph (no line breaks inside). Leading and
 * trailing whitespace is dropped and each run of whitespace between words
 * becomes one space, which keeps the format of the first whitespace it
 * replaced. A word wider than the line is broken between characters. A
 * whitespace-only paragraph is one empty line.
 */
const wrapStyledParagraph = (
  chars: ReadonlyArray<StyledChar>,
  maxWidthPx: number,
  fontSize: number,
  fontFamily: StudioSlideFontFamily,
): ReadonlyArray<ReadonlyArray<StyledChar>> => {
  const safeFontSize = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 16;
  const safeMaxWidth = Math.max(
    safeFontSize,
    Number.isFinite(maxWidthPx) && maxWidthPx > 0 ? maxWidthPx : safeFontSize,
  );
  const spaceWidth = charWidth(" ", safeFontSize, fontFamily);

  const words: Array<{
    readonly chars: Array<StyledChar>;
    readonly spaceStyle: StudioSlideTextRun;
  }> = [];
  let pendingSpace: { readonly style: StudioSlideTextRun } | null = null;
  for (const char of chars) {
    if (whitespacePattern.test(char.ch)) {
      pendingSpace ??= { style: char.style };
      continue;
    }
    const last = words.at(-1);
    if (last !== undefined && pendingSpace === null) {
      last.chars.push(char);
    } else {
      words.push({ chars: [char], spaceStyle: pendingSpace?.style ?? char.style });
    }
    pendingSpace = null;
  }
  if (words.length === 0) {
    return [[]];
  }

  const lines: Array<ReadonlyArray<StyledChar>> = [];
  let currentLine: Array<StyledChar> = [];
  let currentWidth = 0;
  const startLine = (word: ReadonlyArray<StyledChar>, wordWidth: number) => {
    if (wordWidth <= safeMaxWidth) {
      currentLine = [...word];
      currentWidth = wordWidth;
      return;
    }
    const chunks = breakLongWord(word, safeMaxWidth, safeFontSize, fontFamily);
    lines.push(...chunks.slice(0, -1));
    currentLine = [...(chunks.at(-1) ?? [])];
    currentWidth = widthOf(currentLine, safeFontSize, fontFamily);
  };

  for (const word of words) {
    const wordWidth = widthOf(word.chars, safeFontSize, fontFamily);
    if (currentLine.length === 0) {
      startLine(word.chars, wordWidth);
    } else if (currentWidth + spaceWidth + wordWidth <= safeMaxWidth) {
      currentLine.push({ ch: " ", style: word.spaceStyle }, ...word.chars);
      currentWidth += spaceWidth + wordWidth;
    } else {
      lines.push(currentLine);
      startLine(word.chars, wordWidth);
    }
  }
  if (currentLine.length > 0) {
    lines.push(currentLine);
  }
  return lines;
};

/** Wraps plain text, where "\n" starts a new paragraph. Empty text has no lines. */
export const wrapStudioSlideText = (
  text: string,
  maxWidthPx: number,
  fontSize: number,
  fontFamily: StudioSlideFontFamily = "sans",
): ReadonlyArray<string> => {
  const normalized = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  if (normalized.length === 0) {
    return [];
  }
  return normalized
    .split("\n")
    .flatMap((paragraph) =>
      wrapRichParagraph({ runs: [{ text: paragraph }] }, maxWidthPx, fontSize, fontFamily).map(
        (segments) => segments.map((segment) => segment.text).join(""),
      ),
    );
};

/**
 * Plain text as unformatted paragraphs, one per line. Whitespace-only text has
 * no paragraphs, matching how a version 1 text box drew it.
 */
export const studioSlideParagraphsFromPlainText = (
  text: string,
): ReadonlyArray<StudioSlideTextParagraph> => {
  const normalized = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  if (normalized.trim().length === 0) {
    return [];
  }
  return normalized
    .split("\n")
    .map((line) => (line.length > 0 ? { runs: [{ text: line }] } : { runs: [] }));
};

/** Whether two runs are drawn the same, ignoring their text. */
export const sameStudioSlideTextFormat = (a: StudioSlideTextRun, b: StudioSlideTextRun): boolean =>
  a.bold === b.bold && a.italic === b.italic && a.underline === b.underline && a.color === b.color;

export const studioSlideTextAnchor = (
  align: StudioSlideTextAlign | undefined,
): "start" | "middle" | "end" =>
  align === "center" ? "middle" : align === "right" ? "end" : "start";

/** One piece of a laid-out line drawn with a single format. */
export interface StudioSlideTextSegment {
  readonly text: string;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly underline: boolean;
  /** `undefined` draws in the text box's own colour. */
  readonly color: string | undefined;
}

export interface StudioSlideTextLayoutLine {
  /** Baseline position in slide units. */
  readonly x: number;
  readonly y: number;
  readonly anchor: "start" | "middle" | "end";
  readonly segments: ReadonlyArray<StudioSlideTextSegment>;
  /** Where to draw the bullet glyph, on the first line of a bullet paragraph. */
  readonly bulletAt: { readonly x: number; readonly y: number } | null;
  /** True for every line of a bullet paragraph. Renderers group these with their glyph. */
  readonly inBullet: boolean;
}

export interface StudioSlideTextLayout {
  readonly fontSize: number;
  readonly bulletSize: number;
  readonly lines: ReadonlyArray<StudioSlideTextLayoutLine>;
  /** Height of all lines and paragraph gaps, before vertical alignment. */
  readonly contentHeight: number;
  /** Height inside the box's padding. */
  readonly availableHeight: number;
}

const segmentOf = (text: string, run: StudioSlideTextRun): StudioSlideTextSegment => ({
  text,
  bold: run.bold === true,
  italic: run.italic === true,
  underline: run.underline === true,
  color: run.color,
});

const segmentsOf = (line: ReadonlyArray<StyledChar>): ReadonlyArray<StudioSlideTextSegment> => {
  const segments: Array<StudioSlideTextSegment> = [];
  let text = "";
  let run: StudioSlideTextRun | undefined;
  for (const char of line) {
    if (run !== undefined && !sameStudioSlideTextFormat(run, char.style)) {
      segments.push(segmentOf(text, run));
      text = "";
    }
    text += char.ch;
    run = char.style;
  }
  if (run !== undefined) {
    segments.push(segmentOf(text, run));
  }
  return segments.length > 0
    ? segments
    : [{ text: "", bold: false, italic: false, underline: false, color: undefined }];
};

const wrapRichParagraph = (
  paragraph: StudioSlideTextParagraph,
  maxWidthPx: number,
  fontSize: number,
  fontFamily: StudioSlideFontFamily,
): ReadonlyArray<ReadonlyArray<StudioSlideTextSegment>> =>
  wrapStyledParagraph(
    paragraph.runs.flatMap((run) => Array.from(run.text, (ch) => ({ ch, style: run }))),
    maxWidthPx,
    fontSize,
    fontFamily,
  ).map(segmentsOf);

/** Lays out a text box's paragraphs into positioned lines. */
export const layoutStudioSlideText = (el: StudioSlideTextElement): StudioSlideTextLayout => {
  const padding = el.padding ?? 8;
  const fontSize = el.fontSize ?? 20;
  const lineStep = fontSize * (el.lineHeight ?? 1.35);
  const fontFamily = el.fontFamily ?? "sans";
  const align = el.align ?? "left";
  const innerWidth = Math.max(fontSize, el.width - padding * 2);
  const bulletIndent = Math.round(fontSize * 1.15);
  const bulletWidth = Math.max(fontSize, innerWidth - bulletIndent);
  const gapPx = Math.round(fontSize * 0.3);

  const placed: Array<{
    readonly segments: ReadonlyArray<StudioSlideTextSegment>;
    readonly yOffset: number;
    readonly bullet: "start" | "continuation" | null;
  }> = [];
  let cursorY = 0;
  for (let p = 0; p < el.paragraphs.length; p += 1) {
    const paragraph = el.paragraphs[p]!;
    const isBullet = paragraph.bullet === true;
    // A bullet keeps a small gap from whatever paragraph sits next to it.
    if (p > 0 && (isBullet || el.paragraphs[p - 1]!.bullet === true)) {
      cursorY += gapPx;
    }
    const lines = wrapRichParagraph(
      paragraph,
      isBullet ? bulletWidth : innerWidth,
      fontSize,
      fontFamily,
    );
    for (let i = 0; i < lines.length; i += 1) {
      placed.push({
        segments: lines[i]!,
        yOffset: cursorY,
        bullet: isBullet ? (i === 0 ? "start" : "continuation") : null,
      });
      cursorY += lineStep;
    }
  }

  const contentHeight = cursorY;
  const availableHeight = Math.max(0, el.height - padding * 2);
  let startY = el.y + padding + fontSize * 0.85;
  if (el.verticalAlign === "middle") {
    startY = el.y + padding + Math.max(0, (availableHeight - contentHeight) / 2) + fontSize * 0.85;
  } else if (el.verticalAlign === "bottom") {
    startY = el.y + padding + Math.max(0, availableHeight - contentHeight) + fontSize * 0.85;
  }
  const baseTextX =
    align === "center"
      ? el.x + el.width / 2
      : align === "right"
        ? el.x + el.width - padding
        : el.x + padding;
  const bulletX = el.x + padding;

  return {
    fontSize,
    bulletSize: Math.max(8, Math.round(fontSize * 0.55)),
    contentHeight,
    availableHeight,
    lines: placed.map((item) => {
      const y = startY + item.yOffset;
      if (item.bullet === null) {
        return {
          x: baseTextX,
          y,
          anchor: studioSlideTextAnchor(align),
          segments: item.segments,
          bulletAt: null,
          inBullet: false,
        };
      }
      return {
        x: bulletX + bulletIndent,
        y,
        anchor: "start",
        segments: item.segments,
        bulletAt:
          item.bullet === "start" ? { x: bulletX + fontSize * 0.25, y: y - fontSize * 0.08 } : null,
        inBullet: true,
      };
    }),
  };
};
