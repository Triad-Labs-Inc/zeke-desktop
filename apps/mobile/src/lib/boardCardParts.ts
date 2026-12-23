import {
  type BoardCardContents,
  type BoardCardPart,
  type BoardSheetPart,
  type BoardSlidePart,
  deckContents,
  deckOfState,
  sheetPartOf,
  slidePartOf,
  workbookContents,
  workbookOfState,
} from "@zeke/doc-format/whiteboardCardParts";
import { newestDocFormatVersionOf } from "@zeke/shared/docRules";
import {
  expandA1Range,
  type StudioSheetCell,
  type StudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";
import type { StudioSlide, StudioSlideTheme } from "@zeke/shared/studioSlides";
import { base64ToBytes } from "./base64.ts";
import type { BoardCardState } from "./boardCardWire.ts";
import { calculateWorkbook, displayValue, type SheetValue } from "./mobileSheetsFormulas.ts";

/**
 * What a whiteboard's card shows of a deck or workbook, taken on the phone
 * out of its whole state: one slide without its speaker notes, or a few
 * cells or a chart, worked out by the phone's own formulas. What the phone
 * cannot read quickly, or would work out otherwise than the desktop, is
 * `unshown`: the card then says to open it.
 */

/** The longest state read, in base64: about 3 MB. A longer one would hold the screen up. */
export const longestCardState = 4_000_000;
/** The most cells worked out for one card. */
const mostCells = 20_000;
const mostChartPoints = 1_000;

export interface BoardCardParts {
  readonly parts: ReadonlyArray<BoardCardPart>;
  readonly contents: BoardCardContents;
}

/** Errors that say the phone's formulas fell short, not that the sheet is wrong. */
const shortOf: ReadonlySet<string> = new Set(["#NAME?", "#ERROR!"]);

const valueFields = (value: SheetValue, numberFormat: string | undefined) => {
  if (value.kind === "empty") return {};
  if (value.kind === "error") return { error: value.value };
  return { value: value.value, formatted: displayValue(value, numberFormat) };
};

const calculated = (workbook: StudioSheetsWorkbook): StudioSheetsWorkbook => {
  const values = calculateWorkbook(workbook);
  return {
    ...workbook,
    sheets: workbook.sheets.map((sheet) => ({
      ...sheet,
      cells: Object.fromEntries(
        Object.entries(sheet.cells).map(([address, cell]): readonly [string, StudioSheetCell] => {
          const { value: _value, formatted: _formatted, error: _error, ...typed } = cell;
          const value = values.get(sheet.sheetId)?.get(address) ?? { kind: "empty" };
          return [address, { ...typed, ...valueFields(value, cell.numberFormat) }];
        }),
      ),
    })),
  };
};

/** Whether the phone could not work out something of `part`, which a chart would show as a gap. */
const fellShort = (workbook: StudioSheetsWorkbook, part: BoardSheetPart, shown: BoardCardPart) => {
  if (shown.kind === "cells") {
    return shown.rows.some((row) => row.some(({ text }) => shortOf.has(text)));
  }
  const binding = workbook.charts.find(({ id }) => id === part.chartId);
  if (shown.kind !== "chart" || binding === undefined) return false;
  const cells = workbook.sheets.find(({ sheetId }) => sheetId === binding.sheetId)?.cells ?? {};
  return [binding.categoriesRange, ...binding.seriesRanges.map(({ range }) => range)].some(
    (range) =>
      (expandA1Range(range, mostChartPoints) ?? []).some((address) =>
        shortOf.has(cells[address]?.error ?? ""),
      ),
  );
};

/** `null` for a state this app does not read. */
export const boardCardPartsOf = (
  state: BoardCardState,
  kind: BoardCardState["kind"],
  docId: string,
  parts: ReadonlyArray<BoardSheetPart & BoardSlidePart>,
): BoardCardParts | null => {
  const { snapshot } = state;
  if (
    state.kind !== kind ||
    state.docId !== docId ||
    state.formatVersion > newestDocFormatVersionOf(kind)
  ) {
    return null;
  }
  const unshown = { kind: "unshown" } as const;
  const empty: BoardCardContents =
    kind === "slides" ? { kind, slides: [] } : { kind, sheets: [], charts: [] };
  if (snapshot !== null && snapshot.length > longestCardState) {
    return { parts: parts.map(() => unshown), contents: empty };
  }
  const bytes = snapshot === null ? null : base64ToBytes(snapshot);
  if (bytes === undefined) return null;
  try {
    if (kind === "slides") {
      const deck = deckOfState(bytes);
      return { parts: parts.map((part) => slidePartOf(deck, part)), contents: deckContents(deck) };
    }
    const typed = workbookOfState(bytes);
    const contents = workbookContents(typed);
    const cells = typed.sheets.reduce((sum, sheet) => sum + Object.keys(sheet.cells).length, 0);
    if (cells > mostCells) return { parts: parts.map(() => unshown), contents };
    const workbook = calculated(typed);
    return {
      parts: parts.map((part) => {
        const shown = sheetPartOf(workbook, part);
        return fellShort(workbook, part, shown) ? unshown : shown;
      }),
      contents,
    };
  } catch {
    // The reader's words may quote what the document says: they go nowhere.
    return null;
  }
};

/** A slide for the board's page to draw, with the pictures it shows. Never with speaker notes. */
export interface BoardCardSlide {
  readonly slide: Omit<StudioSlide, "notes">;
  readonly theme: StudioSlideTheme;
  readonly number: number;
  /** `data:` addresses by picture; one that could not be read is left out. */
  readonly pictures: Readonly<Record<string, string>>;
}
