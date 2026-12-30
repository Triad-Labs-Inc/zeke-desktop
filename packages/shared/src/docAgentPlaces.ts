import type { StudioDocMark } from "./studioDocRuns.ts";

/**
 * Where what an agent changed shows on the slides of a deck and in the cells
 * of a workbook, from a run's marks: the desktop window and the phone's
 * screens draw these. What is gone has no place. Plain ES2022, without
 * Effect, React or the DOM.
 */

type Mark = Pick<StudioDocMark, "kind" | "blockId" | "elementId" | "cell" | "chartId" | "before">;
type StillThere = Exclude<StudioDocMark["kind"], "removed">;

export interface DocAgentChangedObject {
  readonly id: string;
  readonly kind: StillThere;
  /** What it said before; `null` where that did not change, or for one who may not edit the deck. */
  readonly was: string | null;
}

export interface DocAgentChangedSlide {
  readonly kind: StillThere;
  readonly objects: ReadonlyArray<DocAgentChangedObject>;
}

export interface DocAgentChangedSheet {
  /** What became of the sheet itself; `null` when only something on it changed. */
  readonly kind: StillThere | null;
  /** By address, what was typed in each cell before: empty for nothing, `null` as for an object. */
  readonly cells: ReadonlyMap<string, string | null>;
  readonly chartIds: ReadonlySet<string>;
}

/** By slide or sheet, its id. */
export type DocAgentChangedSlides = ReadonlyMap<string, DocAgentChangedSlide>;
export type DocAgentChangedSheets = ReadonlyMap<string, DocAgentChangedSheet>;

const saidBefore = (before: unknown, name: "text" | "input"): string | null => {
  if (typeof before !== "object" || before === null) return null;
  const said: unknown = Object.entries(before).find(([key]) => key === name)?.[1];
  return typeof said === "string" ? said : null;
};

export const docAgentChangedSlides = (marks: ReadonlyArray<Mark>): DocAgentChangedSlides => {
  const slides = new Map<string, DocAgentChangedSlide>();
  for (const { blockId, elementId, kind, before } of marks) {
    if (blockId === null || (elementId === undefined && kind === "removed")) continue;
    const slide = slides.get(blockId) ?? { kind: "changed", objects: [] };
    if (kind === "removed") {
      slides.set(blockId, slide);
    } else if (elementId === undefined) {
      slides.set(blockId, { ...slide, kind });
    } else {
      const object = { id: elementId, kind, was: saidBefore(before, "text") };
      slides.set(blockId, { ...slide, objects: [...slide.objects, object] });
    }
  }
  return slides;
};

export const docAgentChangedSheets = (marks: ReadonlyArray<Mark>): DocAgentChangedSheets => {
  const sheets = new Map<
    string,
    { kind: StillThere | null; cells: Map<string, string | null>; chartIds: Set<string> }
  >();
  for (const { blockId, cell, chartId, kind, before } of marks) {
    if (blockId === null) continue;
    if (kind === "removed" && cell === undefined && chartId === undefined) continue;
    const sheet = sheets.get(blockId) ?? { kind: null, cells: new Map(), chartIds: new Set() };
    sheets.set(blockId, sheet);
    if (cell !== undefined) sheet.cells.set(cell, saidBefore(before, "input"));
    else if (kind === "removed") continue;
    else if (chartId !== undefined) sheet.chartIds.add(chartId);
    else sheet.kind = kind;
  }
  return sheets;
};

/**
 * The slide to go to so that a change shows: `null` when the one shown has
 * one, or none has.
 */
export const docAgentSlideToShow = (
  slides: DocAgentChangedSlides,
  order: ReadonlyArray<string>,
  shown: string | undefined,
): string | null =>
  shown !== undefined && slides.has(shown) ? null : (order.find((id) => slides.has(id)) ?? null);

export interface DocAgentSheetPlace {
  readonly sheetId: string;
  /** The first of its changed cells, or `null` for a change that is in none. */
  readonly cell: string | null;
  readonly isChart: boolean;
}

/** The sheet to go to, and the cell on it: the sheet shown when something of it changed, else the first. */
export const docAgentSheetPlaceToShow = (
  sheets: DocAgentChangedSheets,
  order: ReadonlyArray<string>,
  shown: string | undefined,
): DocAgentSheetPlace | null => {
  const sheetId =
    shown !== undefined && sheets.has(shown) ? shown : order.find((id) => sheets.has(id));
  const sheet = sheetId === undefined ? undefined : sheets.get(sheetId);
  if (sheetId === undefined || sheet === undefined) return null;
  const [cell = null] = sheet.cells.keys();
  return { sheetId, cell, isChart: cell === null && sheet.chartIds.size > 0 };
};
