import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import {
  type ParsedA1Range,
  formatA1Ref,
  parseA1Range,
  parseA1Ref,
  resolveStudioSheetChartSpec,
  type StudioSheetCell,
  type StudioSheetCellAlign,
  type StudioSheetDefinition,
  type StudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";
import type { StudioSlide, StudioSlidesDeck, StudioSlideTheme } from "@zeke/shared/studioSlides";
import { keepWholeCharacters } from "@zeke/shared/studioSlidesPlainText";
import type { WhiteboardCardTarget } from "@zeke/shared/whiteboard";
import * as Y from "yjs";
import { readDeckFromYDoc } from "./deckEditing.ts";
import { readWorkbookFromYDoc } from "./workbookEditing.ts";

/**
 * What a whiteboard's card draws of a deck or a workbook, taken out of its
 * whole state (`WhiteboardCardState`): a few cells, a chart or one slide.
 * What draws the card gets nothing else of the document, and a slide never
 * with its speaker notes.
 */

export type BoardSheetPart = Pick<
  Extract<WhiteboardCardTarget, { kind: "sheets" }>,
  "sheetId" | "range" | "chartId"
>;
export type BoardSlidePart = Pick<Extract<WhiteboardCardTarget, { kind: "slides" }>, "slideId">;

export interface BoardCardCell {
  readonly text: string;
  readonly align: StudioSheetCellAlign;
  readonly bold: boolean;
  readonly isNumber: boolean;
}

/** One part of a deck or workbook, with only what drawing it takes. */
export type BoardCardPart =
  | { readonly kind: "chart"; readonly chart: StudioChartSpec }
  | {
      readonly kind: "cells";
      readonly sheetName: string;
      readonly rows: ReadonlyArray<ReadonlyArray<BoardCardCell>>;
    }
  | {
      readonly kind: "slide";
      /** Never with its speaker notes. */
      readonly slide: Omit<StudioSlide, "notes">;
      readonly theme: StudioSlideTheme;
      /** Its place in the deck, from 1. */
      readonly number: number;
    }
  | { readonly kind: "empty" }
  /** More than the device can draw, or work out as other devices would. */
  | { readonly kind: "unshown" };

/** What a card of the document can show, to choose from. */
export type BoardCardContents =
  | {
      readonly kind: "slides";
      readonly slides: ReadonlyArray<{ readonly id: string; readonly title: string }>;
    }
  | {
      readonly kind: "sheets";
      readonly sheets: ReadonlyArray<{ readonly id: string; readonly name: string }>;
      readonly charts: ReadonlyArray<{ readonly id: string; readonly title: string }>;
    };

/** The most cells a card draws; one large enough to read them holds no more. */
const maxRows = 14;
const maxColumns = 8;
const longestCell = 120;
const longestName = 120;

const readingDoc = <A>(snapshot: Uint8Array | null, read: (ydoc: Y.Doc) => A): A => {
  const ydoc = new Y.Doc();
  try {
    if (snapshot !== null) Y.applyUpdate(ydoc, snapshot);
    return read(ydoc);
  } finally {
    ydoc.destroy();
  }
};

export const workbookOfState = (snapshot: Uint8Array | null): StudioSheetsWorkbook =>
  readingDoc(snapshot, readWorkbookFromYDoc);

export const deckOfState = (snapshot: Uint8Array | null): StudioSlidesDeck =>
  readingDoc(snapshot, readDeckFromYDoc);

const cut = (text: string, length: number) => {
  const line = text.replaceAll(/\s+/g, " ").trim();
  return line.length > length ? `${keepWholeCharacters(line, length - 1).trimEnd()}…` : line;
};

const shownCell = (cell: StudioSheetCell | undefined): BoardCardCell => {
  if (cell === undefined) return { text: "", align: "left", bold: false, isNumber: false };
  const error = cell.error ?? "";
  const isNumber = error === "" && typeof cell.value === "number";
  const text =
    error !== ""
      ? error
      : cell.formatted !== undefined && cell.formatted !== ""
        ? cell.formatted
        : cell.value !== undefined && cell.value !== null
          ? String(cell.value)
          : cell.input.startsWith("=")
            ? ""
            : cell.input;
  return {
    text: cut(text, longestCell),
    align: cell.style?.align ?? (isNumber ? "right" : "left"),
    bold: cell.style?.bold === true,
    isNumber,
  };
};

const cellsIn = (sheet: StudioSheetDefinition, range: ParsedA1Range): BoardCardPart => {
  const endRow = Math.min(range.endRow, range.startRow + maxRows - 1);
  const endCol = Math.min(range.endCol, range.startCol + maxColumns - 1);
  const rows: Array<ReadonlyArray<BoardCardCell>> = [];
  for (let row = range.startRow; row <= endRow; row += 1) {
    const cells: Array<BoardCardCell> = [];
    for (let col = range.startCol; col <= endCol; col += 1) {
      cells.push(shownCell(sheet.cells[formatA1Ref(row, col)]));
    }
    rows.push(cells);
  }
  return { kind: "cells", sheetName: sheet.name, rows };
};

/** From the sheet's first cell with something in it; `null` for an empty sheet. */
const usedRange = (sheet: StudioSheetDefinition): ParsedA1Range | null => {
  let [startRow, startCol, endRow, endCol] = [Infinity, Infinity, 0, 0];
  for (const [address, cell] of Object.entries(sheet.cells)) {
    const at = cell.input === "" ? null : parseA1Ref(address);
    if (at === null) continue;
    startRow = Math.min(startRow, at.row);
    startCol = Math.min(startCol, at.col);
    endRow = Math.max(endRow, at.row);
    endCol = Math.max(endCol, at.col);
  }
  return endRow === 0 ? null : { startRow, startCol, endRow, endCol, canonical: "" };
};

/**
 * The part of a calculated `workbook` a card shows. A chart or sheet that
 * was deleted since leaves the first sheet's top cells.
 */
export const sheetPartOf = (
  workbook: StudioSheetsWorkbook,
  part: BoardSheetPart,
): BoardCardPart => {
  const binding = workbook.charts.find(({ id }) => id === part.chartId);
  const chart = binding === undefined ? null : resolveStudioSheetChartSpec(workbook, binding);
  if (chart !== null) return { kind: "chart", chart };
  const chosen = workbook.sheets.find(({ sheetId }) => sheetId === part.sheetId);
  const sheet = chosen ?? workbook.sheets[0];
  if (sheet === undefined) return { kind: "empty" };
  const range =
    (chosen === undefined || part.range === undefined ? null : parseA1Range(part.range)) ??
    usedRange(sheet);
  return range === null ? { kind: "empty" } : cellsIn(sheet, range);
};

export const workbookContents = (workbook: StudioSheetsWorkbook): BoardCardContents => ({
  kind: "sheets",
  sheets: workbook.sheets.map(({ sheetId, name }) => ({ id: sheetId, name })),
  charts: workbook.charts.map(({ id, title }, index) => ({
    id,
    title:
      title === undefined || title.trim() === "" ? `Chart ${index + 1}` : cut(title, longestName),
  })),
});

/** The slide a card shows: the one it names, or the first once that is gone. */
export const slidePartOf = (deck: StudioSlidesDeck, { slideId }: BoardSlidePart): BoardCardPart => {
  const found = deck.slides.findIndex(({ id }) => id === slideId);
  const index = Math.max(0, found);
  const slide = deck.slides[index];
  if (slide === undefined) return { kind: "empty" };
  const { notes: _speakerNotes, ...drawn } = slide;
  return { kind: "slide", slide: drawn, theme: deck.theme, number: index + 1 };
};

const slideTitle = (slide: StudioSlide, number: number): string => {
  const texts = [
    slide.title ?? "",
    ...slide.elements.flatMap((element) =>
      element.kind === "text"
        ? element.paragraphs.map(({ runs }) => runs.map(({ text }) => text).join(""))
        : [],
    ),
  ];
  const first = texts.find((text) => text.trim() !== "");
  return first === undefined ? `Slide ${number}` : cut(first, longestName);
};

export const deckContents = (deck: StudioSlidesDeck): BoardCardContents => ({
  kind: "slides",
  slides: deck.slides.map((slide, index) => ({
    id: slide.id,
    title: slideTitle(slide, index + 1),
  })),
});
