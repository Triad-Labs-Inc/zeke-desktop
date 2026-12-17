import type { StudioChartSpec } from "./studioCharts.ts";
import { canonicalJsonStringify } from "./studioState.ts";

/**
 * Pure, Effect-free Native Slides IR types, constants, deterministic text
 * wrapping, overflow detection, and synchronous canonical slide hashing.
 *
 * Lowercase filename so Electron Main, Renderer, Runner, and PR 15 PDF/PPTX
 * exporters can share exact layout metrics and IR without pulling Effect into
 * the renderer bundle.
 */

/**
 * Version 2 holds rich text: a text box is a list of paragraphs, each a list of
 * formatted runs. Version 1 decks (one string plus a bullet list) are migrated
 * on read by `migrateStudioSlidesDeck`.
 */
export const studioSlidesSchemaVersion = 2 as const;
export const studioSlideWidth = 1280 as const;
export const studioSlideHeight = 720 as const;

export const studioMaxSlides = 100;
export const studioMaxElementsPerSlide = 80;
export const studioMaxTableRows = 40;
export const studioMaxTableCols = 16;
export const studioMaxSlideNotesLength = 10_000;
export const studioMaxSlideTextLength = 20_000;
export const studioMaxSlideTitleLength = 200;
export const studioMaxSlideIdLength = 128;
export const studioMaxSlideTextParagraphs = 1_000;
export const studioMaxSlideCellLength = 2_000;
export const studioMaxSlideAltLength = 500;
export const studioMaxSlideFontFamilyLength = 120;

export const studioSlideFontFamilies = ["sans", "serif", "mono"] as const;
export type StudioSlideFontFamily = (typeof studioSlideFontFamilies)[number];

export const studioSlideTextAligns = ["left", "center", "right"] as const;
export type StudioSlideTextAlign = (typeof studioSlideTextAligns)[number];

export const studioSlideVerticalAligns = ["top", "middle", "bottom"] as const;
export type StudioSlideVerticalAlign = (typeof studioSlideVerticalAligns)[number];

export const studioSlideFontWeights = ["normal", "medium", "semibold", "bold"] as const;
export type StudioSlideFontWeight = (typeof studioSlideFontWeights)[number];

export const studioSlideShapeKinds = ["rect", "roundRect", "ellipse", "line", "pill"] as const;
export type StudioSlideShapeKind = (typeof studioSlideShapeKinds)[number];

export const studioSlideImageFits = ["contain", "cover"] as const;
export type StudioSlideImageFit = (typeof studioSlideImageFits)[number];

export const studioSlideElementKinds = ["text", "shape", "image", "table", "chart"] as const;
export type StudioSlideElementKind = (typeof studioSlideElementKinds)[number];

export interface StudioSlideTheme {
  readonly background: string;
  readonly surface: string;
  readonly foreground: string;
  readonly mutedForeground: string;
  readonly accent: string;
  readonly border: string;
  readonly sansFont: string;
  readonly serifFont: string;
  readonly monoFont: string;
}

/** Default light theme derived from Zeke's `theme.css` design tokens. */
export const defaultStudioSlideTheme: StudioSlideTheme = {
  background: "#ffffff",
  surface: "#f7f6f3",
  foreground: "#37352f",
  mutedForeground: "#72716e",
  accent: "#5b6b8c",
  border: "#e9e9e7",
  sansFont: "Geist, system-ui, sans-serif",
  serifFont: "Georgia, ui-serif, serif",
  monoFont: "Geist Mono, ui-monospace, monospace",
};

export interface StudioSlideBackground {
  readonly color?: string;
  readonly assetId?: string;
}

export interface StudioSlideElementBase {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly rotation?: number;
  readonly opacity?: number;
  readonly zIndex?: number;
}

/** A stretch of text with one format. Text never contains a line break. */
export interface StudioSlideTextRun {
  readonly text: string;
  readonly bold?: true;
  readonly italic?: true;
  readonly underline?: true;
  readonly color?: string;
}

/** One line-broken paragraph. An empty paragraph has no runs. */
export interface StudioSlideTextParagraph {
  readonly runs: ReadonlyArray<StudioSlideTextRun>;
  readonly bullet?: true;
}

export interface StudioSlideTextElement extends StudioSlideElementBase {
  readonly kind: "text";
  readonly paragraphs: ReadonlyArray<StudioSlideTextParagraph>;
  readonly fontSize?: number;
  readonly fontWeight?: StudioSlideFontWeight;
  readonly align?: StudioSlideTextAlign;
  readonly verticalAlign?: StudioSlideVerticalAlign;
  readonly color?: string;
  readonly backgroundColor?: string;
  readonly borderColor?: string;
  readonly borderRadius?: number;
  readonly padding?: number;
  readonly lineHeight?: number;
  readonly fontFamily?: StudioSlideFontFamily;
}

export interface StudioSlideShapeLabel {
  readonly text: string;
  readonly color?: string;
  readonly fontSize?: number;
  readonly fontWeight?: StudioSlideFontWeight;
  readonly align?: StudioSlideTextAlign;
}

export interface StudioSlideShapeElement extends StudioSlideElementBase {
  readonly kind: "shape";
  readonly shape: StudioSlideShapeKind;
  readonly fill?: string;
  readonly stroke?: string;
  readonly strokeWidth?: number;
  readonly borderRadius?: number;
  readonly label?: StudioSlideShapeLabel;
}

export interface StudioSlideImageElement extends StudioSlideElementBase {
  readonly kind: "image";
  readonly assetId: string;
  readonly fit?: StudioSlideImageFit;
  readonly borderRadius?: number;
  readonly alt?: string;
}

export interface StudioSlideTableElement extends StudioSlideElementBase {
  readonly kind: "table";
  readonly rows: ReadonlyArray<ReadonlyArray<string>>;
  readonly headerRow?: boolean;
  readonly columnWidths?: ReadonlyArray<number>;
  readonly fontSize?: number;
  readonly headerFill?: string;
  readonly headerColor?: string;
  readonly stripeFill?: string;
  readonly borderColor?: string;
  readonly cellColor?: string;
}

export interface StudioSlideChartElement extends StudioSlideElementBase {
  readonly kind: "chart";
  readonly chartId?: string;
  readonly chart?: StudioChartSpec;
}

export type StudioSlideElement =
  | StudioSlideTextElement
  | StudioSlideShapeElement
  | StudioSlideImageElement
  | StudioSlideTableElement
  | StudioSlideChartElement;

export interface StudioSlide {
  readonly id: string;
  readonly title?: string;
  readonly background?: StudioSlideBackground;
  readonly notes?: string;
  readonly elements: ReadonlyArray<StudioSlideElement>;
}

export interface StudioSlidesDeck {
  readonly schemaVersion: typeof studioSlidesSchemaVersion;
  readonly width: typeof studioSlideWidth;
  readonly height: typeof studioSlideHeight;
  readonly theme: StudioSlideTheme;
  readonly slides: ReadonlyArray<StudioSlide>;
}

export type StudioSlidesValidationIssueCode =
  "invalid_payload" | "unauthorized_asset" | "limit_exceeded";

export interface StudioSlidesValidationIssue {
  readonly path: string;
  readonly code: StudioSlidesValidationIssueCode;
  readonly message: string;
}

export type StudioSlidesValidationResult =
  | { readonly ok: true; readonly value: StudioSlidesDeck }
  | { readonly ok: false; readonly issues: ReadonlyArray<StudioSlidesValidationIssue> };

export interface ValidateStudioSlidesOptions {
  readonly assetIds?: ReadonlySet<string>;
  readonly chartIds?: ReadonlySet<string>;
}

export type StudioSlideOverflowKind =
  "text_overflow" | "table_overflow" | "shape_label_overflow" | "bounds_overflow";

export type StudioSlideOverflowSeverity = "warning" | "error";

export interface StudioSlideOverflowIssue {
  readonly slideId: string;
  readonly elementId: string;
  readonly kind: StudioSlideOverflowKind;
  readonly severity: StudioSlideOverflowSeverity;
  readonly message: string;
  readonly estimatedHeight: number;
  readonly availableHeight: number;
  readonly overflowPx: number;
}

const round2 = (value: number): number => {
  if (!Number.isFinite(value)) {
    return 0;
  }
  const scaled = Math.round(value * 100) / 100;
  return Object.is(scaled, -0) ? 0 : scaled;
};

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

export const estimateStudioSlideTextWidth = (
  text: string,
  fontSize: number,
  fontFamily: StudioSlideFontFamily = "sans",
): number => {
  let width = 0;
  for (const ch of text) {
    width += estimateCharWidthFactor(ch, fontFamily) * fontSize;
  }
  return width;
};

const breakLongToken = (
  token: string,
  maxWidthPx: number,
  fontSize: number,
  fontFamily: StudioSlideFontFamily,
): ReadonlyArray<string> => {
  const parts: Array<string> = [];
  let current = "";
  let currentWidth = 0;
  for (const ch of token) {
    const chWidth = estimateCharWidthFactor(ch, fontFamily) * fontSize;
    if (current.length > 0 && currentWidth + chWidth > maxWidthPx) {
      parts.push(current);
      current = ch;
      currentWidth = chWidth;
    } else {
      current += ch;
      currentWidth += chWidth;
    }
  }
  if (current.length > 0) {
    parts.push(current);
  }
  return parts;
};

/**
 * Deterministic, DOM-free line wrapper shared by the SVG renderer, overflow
 * checker, and PDF/PPTX exporters so line breaks stay consistent across Node
 * and Chromium.
 */
export const wrapStudioSlideText = (
  text: string,
  maxWidthPx: number,
  fontSize: number,
  fontFamily: StudioSlideFontFamily = "sans",
): ReadonlyArray<string> => {
  const safeFontSize = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 16;
  const safeMaxWidth = Math.max(
    safeFontSize,
    Number.isFinite(maxWidthPx) && maxWidthPx > 0 ? maxWidthPx : safeFontSize,
  );
  const normalized = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  if (normalized.length === 0) {
    return [];
  }

  const spaceWidth = estimateCharWidthFactor(" ", fontFamily) * safeFontSize;
  const paragraphs = normalized.split("\n");
  const lines: Array<string> = [];

  for (const paragraph of paragraphs) {
    const trimmed = paragraph.trim();
    if (trimmed.length === 0) {
      lines.push("");
      continue;
    }
    const words = trimmed.split(/\s+/);
    let currentLine = "";
    let currentWidth = 0;

    for (const word of words) {
      const wordWidth = estimateStudioSlideTextWidth(word, safeFontSize, fontFamily);
      if (currentLine.length === 0) {
        if (wordWidth <= safeMaxWidth) {
          currentLine = word;
          currentWidth = wordWidth;
        } else {
          const chunks = breakLongToken(word, safeMaxWidth, safeFontSize, fontFamily);
          for (let i = 0; i < chunks.length - 1; i += 1) {
            lines.push(chunks[i]!);
          }
          currentLine = chunks[chunks.length - 1] ?? "";
          currentWidth = estimateStudioSlideTextWidth(currentLine, safeFontSize, fontFamily);
        }
        continue;
      }

      if (currentWidth + spaceWidth + wordWidth <= safeMaxWidth) {
        currentLine = `${currentLine} ${word}`;
        currentWidth += spaceWidth + wordWidth;
      } else {
        lines.push(currentLine);
        if (wordWidth <= safeMaxWidth) {
          currentLine = word;
          currentWidth = wordWidth;
        } else {
          const chunks = breakLongToken(word, safeMaxWidth, safeFontSize, fontFamily);
          for (let i = 0; i < chunks.length - 1; i += 1) {
            lines.push(chunks[i]!);
          }
          currentLine = chunks[chunks.length - 1] ?? "";
          currentWidth = estimateStudioSlideTextWidth(currentLine, safeFontSize, fontFamily);
        }
      }
    }

    if (currentLine.length > 0) {
      lines.push(currentLine);
    }
  }

  return lines;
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
  /** True for every line of a bullet paragraph. */
  readonly inBullet: boolean;
}

export interface StudioSlideTextLayout {
  readonly fontSize: number;
  readonly bulletSize: number;
  readonly lines: ReadonlyArray<StudioSlideTextLayoutLine>;
  /** Height of all lines and paragraph gaps, before vertical alignment. */
  readonly contentHeight: number;
}

const whitespacePattern = /\s/;

const segmentStyleKey = (run: StudioSlideTextRun): string =>
  `${run.bold === true ? "b" : ""}${run.italic === true ? "i" : ""}${run.underline === true ? "u" : ""}|${run.color ?? ""}`;

/**
 * Wraps one paragraph exactly as `wrapStudioSlideText` wraps its plain text,
 * then gives each character of each line the format of the run it came from.
 * Wrapping only drops and collapses whitespace, so the characters of the lines
 * appear in the same order as in the runs; a space takes the format of the
 * first whitespace it replaced.
 */
const wrapStudioSlideParagraph = (
  paragraph: StudioSlideTextParagraph,
  maxWidthPx: number,
  fontSize: number,
  fontFamily: StudioSlideFontFamily,
): ReadonlyArray<ReadonlyArray<StudioSlideTextSegment>> => {
  const source: Array<{ readonly isSpace: boolean; readonly run: StudioSlideTextRun }> = [];
  let plain = "";
  for (const run of paragraph.runs) {
    plain += run.text;
    for (const ch of run.text) {
      source.push({ isSpace: whitespacePattern.test(ch), run });
    }
  }
  const wrapped = wrapStudioSlideText(plain, maxWidthPx, fontSize, fontFamily);
  const lines = wrapped.length > 0 ? wrapped : [""];
  let pos = 0;
  let previous: StudioSlideTextRun | undefined;
  return lines.map((line) => {
    const segments: Array<StudioSlideTextSegment> = [];
    let currentKey = "";
    for (const ch of line) {
      let style = previous;
      if (whitespacePattern.test(ch)) {
        if (source[pos]?.isSpace === true) {
          style = source[pos]!.run;
        }
      } else {
        while (source[pos]?.isSpace === true) {
          pos += 1;
        }
        style = source[pos]?.run;
        pos += 1;
      }
      previous = style;
      const key = style === undefined ? "|" : segmentStyleKey(style);
      const last = segments.at(-1);
      if (last !== undefined && key === currentKey) {
        segments[segments.length - 1] = { ...last, text: last.text + ch };
      } else {
        segments.push({
          text: ch,
          bold: style?.bold === true,
          italic: style?.italic === true,
          underline: style?.underline === true,
          color: style?.color,
        });
        currentKey = key;
      }
    }
    return segments.length > 0
      ? segments
      : [{ text: "", bold: false, italic: false, underline: false, color: undefined }];
  });
};

/**
 * Lays out a text box's paragraphs into positioned lines. Shared by the React
 * canvas, the SVG and print renderer, and the overflow check, so all of them
 * break lines and place bullets identically.
 */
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
    const lines = wrapStudioSlideParagraph(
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
  const anchor = align === "center" ? "middle" : align === "right" ? "end" : "start";
  const bulletX = el.x + padding;

  return {
    fontSize,
    bulletSize: Math.max(8, Math.round(fontSize * 0.55)),
    contentHeight,
    lines: placed.map((item) => {
      const y = startY + item.yOffset;
      if (item.bullet === null) {
        return {
          x: baseTextX,
          y,
          anchor,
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

export const resolveStudioTableColumnWidths = (
  table: StudioSlideTableElement,
): ReadonlyArray<number> => {
  const colCount = table.rows[0]?.length ?? 0;
  if (colCount <= 0) {
    return [];
  }
  const tableWidth = Number.isFinite(table.width) && table.width > 0 ? table.width : 0;
  if (table.columnWidths !== undefined && table.columnWidths.length === colCount) {
    const allPositiveFinite = table.columnWidths.every((w) => Number.isFinite(w) && w > 0);
    if (allPositiveFinite) {
      const sum = table.columnWidths.reduce((acc, w) => acc + w, 0);
      if (Number.isFinite(sum) && sum > 0) {
        return table.columnWidths.map((w) => (w / sum) * tableWidth);
      }
    }
  }
  const equal = tableWidth / colCount;
  return Array.from({ length: colCount }, () => equal);
};

export const computeStudioTableRowHeights = (
  table: StudioSlideTableElement,
): ReadonlyArray<number> => {
  const fontSize =
    typeof table.fontSize === "number" && Number.isFinite(table.fontSize)
      ? Math.max(4, table.fontSize)
      : 14;
  const lineHeightPx = fontSize * 1.3;
  const cellPadX = 10;
  const cellPadY = 8;
  const colWidths = resolveStudioTableColumnWidths(table);
  return table.rows.map((row) => {
    let maxLines = 1;
    for (let c = 0; c < row.length; c += 1) {
      const cell = row[c] ?? "";
      const colW = colWidths[c] ?? table.width / Math.max(1, row.length);
      const wrapped = wrapStudioSlideText(
        cell,
        Math.max(fontSize, colW - cellPadX * 2),
        fontSize,
        "sans",
      );
      if (wrapped.length > maxLines) {
        maxLines = wrapped.length;
      }
    }
    return round2(maxLines * lineHeightPx + cellPadY * 2);
  });
};

/** Detects text wrapping overflow, table overflow, shape label overflow, and out-of-canvas bounds. */
export const checkStudioSlideOverflow = (
  slide: StudioSlide,
): ReadonlyArray<StudioSlideOverflowIssue> => {
  const issues: Array<StudioSlideOverflowIssue> = [];

  for (const el of slide.elements) {
    let minX = el.x;
    let maxX = el.x + el.width;
    let minY = el.y;
    let maxY = el.y + el.height;
    if (typeof el.rotation === "number" && Number.isFinite(el.rotation) && el.rotation !== 0) {
      const cx = el.x + el.width / 2;
      const cy = el.y + el.height / 2;
      const hw = el.width / 2;
      const hh = el.height / 2;
      const rad = (el.rotation * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const rotHw =
        el.kind === "shape" && el.shape === "ellipse"
          ? Math.hypot(hw * cos, hh * sin)
          : hw * Math.abs(cos) + hh * Math.abs(sin);
      const rotHh =
        el.kind === "shape" && el.shape === "ellipse"
          ? Math.hypot(hw * sin, hh * cos)
          : hw * Math.abs(sin) + hh * Math.abs(cos);
      minX = cx - rotHw;
      maxX = cx + rotHw;
      minY = cy - rotHh;
      maxY = cy + rotHh;
    }
    const overflowLeft = minX < 0 ? -minX : 0;
    const overflowTop = minY < 0 ? -minY : 0;
    const overflowRight = maxX > studioSlideWidth ? maxX - studioSlideWidth : 0;
    const overflowBottom = maxY > studioSlideHeight ? maxY - studioSlideHeight : 0;
    const maxBoundsOverflow = Math.max(overflowLeft, overflowTop, overflowRight, overflowBottom);
    if (maxBoundsOverflow > 1) {
      const overflowPx = round2(maxBoundsOverflow);
      issues.push({
        slideId: slide.id,
        elementId: el.id,
        kind: "bounds_overflow",
        severity: overflowPx > 24 ? "error" : "warning",
        message: `Element "${el.id}" extends ${overflowPx}px past the 1280x720 slide canvas.`,
        estimatedHeight: round2(maxY),
        availableHeight: studioSlideHeight,
        overflowPx,
      });
    }

    if (el.kind === "text") {
      const padding =
        typeof el.padding === "number" && Number.isFinite(el.padding) ? Math.max(0, el.padding) : 8;
      const fontSize =
        typeof el.fontSize === "number" && Number.isFinite(el.fontSize)
          ? Math.max(4, el.fontSize)
          : 20;
      const availableHeight = round2(Math.max(0, el.height - padding * 2));
      const estimatedHeight = round2(layoutStudioSlideText(el).contentHeight);
      if (estimatedHeight > availableHeight + 2) {
        const overflowPx = round2(estimatedHeight - availableHeight);
        issues.push({
          slideId: slide.id,
          elementId: el.id,
          kind: "text_overflow",
          severity: overflowPx > fontSize ? "error" : "warning",
          message: `Text in "${el.id}" overflows its box by ${overflowPx}px.`,
          estimatedHeight,
          availableHeight,
          overflowPx,
        });
      }
    } else if (el.kind === "table") {
      const rowHeights = computeStudioTableRowHeights(el);
      const estimatedHeight = round2(rowHeights.reduce((acc, h) => acc + h, 0));
      const availableHeight = round2(el.height);
      const fontSize =
        typeof el.fontSize === "number" && Number.isFinite(el.fontSize)
          ? Math.max(4, el.fontSize)
          : 14;
      if (estimatedHeight > availableHeight + 2) {
        const overflowPx = round2(estimatedHeight - availableHeight);
        issues.push({
          slideId: slide.id,
          elementId: el.id,
          kind: "table_overflow",
          severity: overflowPx > fontSize * 1.3 ? "error" : "warning",
          message: `Table "${el.id}" exceeds its height by ${overflowPx}px.`,
          estimatedHeight,
          availableHeight,
          overflowPx,
        });
      }
    } else if (el.kind === "shape" && el.label !== undefined && el.label.text.trim().length > 0) {
      const fontSize =
        typeof el.label.fontSize === "number" && Number.isFinite(el.label.fontSize)
          ? Math.max(4, el.label.fontSize)
          : 16;
      const padX = el.shape === "ellipse" ? el.width * 0.18 : 12;
      const padY = el.shape === "ellipse" ? el.height * 0.18 : 8;
      const innerWidth = Math.max(fontSize, el.width - padX * 2);
      const availableHeight = round2(Math.max(0, el.height - padY * 2));
      const lines = wrapStudioSlideText(el.label.text, innerWidth, fontSize, "sans");
      const estimatedHeight = round2(lines.length * fontSize * 1.3);
      if (estimatedHeight > availableHeight + 2) {
        const overflowPx = round2(estimatedHeight - availableHeight);
        issues.push({
          slideId: slide.id,
          elementId: el.id,
          kind: "shape_label_overflow",
          severity: overflowPx > fontSize ? "error" : "warning",
          message: `Label in shape "${el.id}" overflows its bounds by ${overflowPx}px.`,
          estimatedHeight,
          availableHeight,
          overflowPx,
        });
      }
    }
  }

  return issues;
};

export const checkStudioDeckOverflow = (
  deck: StudioSlidesDeck,
): ReadonlyArray<StudioSlideOverflowIssue> => deck.slides.flatMap(checkStudioSlideOverflow);

/** Canonical JSON representation of a single slide (sorted keys, deterministic). */
export const canonicalSlideJson = (slide: StudioSlide): string => canonicalJsonStringify(slide);

// Pure synchronous SHA-256 (FIPS 180-4) so untouched slides can be compared
// identically in Node, Electron renderer, and tests without async WebCrypto.
const sha256K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const utf8Encoder = new TextEncoder();

const sha256HexSync = (input: string): string => {
  const bytes = utf8Encoder.encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + sha256K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
};

/** Deterministic synchronous SHA-256 hex digest over `canonicalSlideJson(slide)`. */
export const hashStudioSlide = (slide: StudioSlide): string =>
  sha256HexSync(canonicalSlideJson(slide));

/** Synthesizes a clean valid 1-slide title deck when `doc.body?.deck` is omitted on create. */
export const createDefaultStudioSlidesDeck = (title: string): StudioSlidesDeck => {
  const safeTitle =
    title.trim().length > 0
      ? title.trim().slice(0, studioMaxSlideTitleLength)
      : "Untitled Presentation";
  return {
    schemaVersion: studioSlidesSchemaVersion,
    width: studioSlideWidth,
    height: studioSlideHeight,
    theme: { ...defaultStudioSlideTheme },
    slides: [
      {
        id: "slide-1",
        title: safeTitle,
        background: { color: defaultStudioSlideTheme.background },
        elements: [
          {
            id: "slide-1-title",
            kind: "text",
            x: 96,
            y: 260,
            width: 1088,
            height: 160,
            paragraphs: studioSlideParagraphsFromPlainText(safeTitle),
            fontSize: 48,
            fontWeight: "bold",
            align: "center",
            verticalAlign: "middle",
            color: defaultStudioSlideTheme.foreground,
            fontFamily: "sans",
          },
        ],
      },
    ],
  };
};

/**
 * Updates a single slide by stable `slideId` while returning every untouched
 * slide verbatim by reference and preserving stable slide IDs.
 */
export const replaceSlideInDeck = (
  deck: StudioSlidesDeck,
  slideId: string,
  updater: (slide: StudioSlide) => StudioSlide,
): StudioSlidesDeck => {
  let changed = false;
  const nextSlides = deck.slides.map((slide) => {
    if (slide.id !== slideId) {
      return slide;
    }
    const updated = updater(slide);
    changed = true;
    return updated.id === slide.id ? updated : { ...updated, id: slide.id };
  });
  return changed ? { ...deck, slides: nextSlides } : deck;
};
