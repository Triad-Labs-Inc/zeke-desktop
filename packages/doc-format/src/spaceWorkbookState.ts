import {
  colIndexToLetters,
  isPlainSheetRecord,
  parseA1Range,
  parseA1Ref,
  type StudioSheetsWorkbook,
} from "@zeke/shared/studioSheets";
import { invalidateDeletedSheetReferencesInFormula } from "@zeke/shared/studioSheetsPatch";
import * as Y from "yjs";
import { contentMark } from "./contentMark.ts";
import { decodeYDocFromUpdate } from "./docReading.ts";
import { pagesOf, spacePageLength } from "./spacePages.ts";
import type { Fields } from "./spaceRunSteps.ts";
import { refersToSheet } from "./workbookFormulas.ts";
import {
  heightPrefix,
  widthPrefix,
  workbookCellsMapName,
  workbookRootNames,
  workbookSheetDeletedKey,
  workbookSheetMapName,
} from "./workbookYjsLayout.ts";
import { readLiveSheetIds, readWorkbookFromYDoc } from "./workbookYjsRead.ts";

/**
 * A Space's workbook as an agent's change and its Undo see it: the entries its
 * Yjs document holds, a cell's by address. Formulas in it name sheets by id
 * (`workbookFormulas.ts`), so a renamed sheet changes no cell.
 */

export interface SheetEntries {
  /** Its name, frozen rows and columns, and sizes. */
  readonly props: Fields;
  readonly cells: ReadonlyMap<string, Fields>;
}

export interface WorkbookEntries {
  /** The sheets there are, in order. */
  readonly sheets: ReadonlyMap<string, SheetEntries>;
  readonly charts: ReadonlyMap<string, unknown>;
  readonly namedRanges: ReadonlyMap<string, unknown>;
}

const plainEntries = (map: Y.Map<unknown>): ReadonlyArray<readonly [string, unknown]> =>
  [...map.entries()].filter(([, value]) => !(value instanceof Y.AbstractType));

/** The entries of a sheet's cells, by address. */
export const cellsByAddress = (
  entries: Iterable<readonly [string, unknown]>,
): Map<string, Record<string, unknown>> => {
  const cells = new Map<string, Record<string, unknown>>();
  for (const [key, value] of entries) {
    // Addresses hold no dot, so a key's address ends at its first one.
    const dot = key.indexOf(".");
    if (dot <= 0) continue;
    const address = key.slice(0, dot);
    const known = cells.get(address);
    if (known === undefined) cells.set(address, { [key.slice(dot + 1)]: value });
    else known[key.slice(dot + 1)] = value;
  }
  return cells;
};

export const sheetEntries = (ydoc: Y.Doc, sheetId: string): SheetEntries => ({
  props: Object.fromEntries(
    plainEntries(ydoc.getMap(workbookSheetMapName(sheetId))).filter(
      ([key]) => key !== workbookSheetDeletedKey,
    ),
  ),
  cells: cellsByAddress(plainEntries(ydoc.getMap(workbookCellsMapName(sheetId)))),
});

export const workbookEntries = (ydoc: Y.Doc): WorkbookEntries => ({
  sheets: new Map(readLiveSheetIds(ydoc).map((id) => [id, sheetEntries(ydoc, id)] as const)),
  charts: new Map(plainEntries(ydoc.getMap(workbookRootNames.charts))),
  namedRanges: new Map(plainEntries(ydoc.getMap(workbookRootNames.namedRanges))),
});

/** What each part of a workbook is called where an agent's reading of it is kept. */
export const workbookPart = {
  cell: (sheetId: string, address: string) => `cell#${sheetId}!${address}`,
  /** The sheet's name. */
  sheet: (sheetId: string) => `sheet#${sheetId}`,
  /** Everything on the sheet: only deleting it asks for that. */
  wholeSheet: (sheetId: string) => `all#${sheetId}`,
  /** How many rows and columns stay in view. */
  freeze: (sheetId: string) => `freeze#${sheetId}`,
  widths: (sheetId: string) => `widths#${sheetId}`,
  heights: (sheetId: string) => `heights#${sheetId}`,
  /** The sheets there are, in order. */
  order: () => "order#",
  chart: (id: string) => `chart#${id}`,
  namedRange: (key: string) => `range#${key}`,
} as const;

/** The other way round. */
export const readWorkbookPart = (
  part: string,
): { readonly kind: string; readonly id: string; readonly address: string | null } => {
  const hash = part.indexOf("#");
  const [kind, rest] = [part.slice(0, hash), part.slice(hash + 1)];
  const at = kind === "cell" ? rest.lastIndexOf("!") : -1;
  return at < 0
    ? { kind, id: rest, address: null }
    : { kind, id: rest.slice(0, at), address: rest.slice(at + 1) };
};

export const sheetIdOfChart = (chart: unknown): string | null => {
  const sheetId: unknown =
    typeof chart === "object" && chart !== null ? Reflect.get(chart, "sheetId") : null;
  return typeof sheetId === "string" ? sheetId : null;
};

/** Whether a named range is one of the sheet's own, by its key. */
export const isScopedTo = (key: string, sheetId: string): boolean => key.startsWith(`${sheetId}:`);

export const formulaOf = (range: unknown): string => {
  const formula: unknown = isPlainSheetRecord(range) ? range["formula"] : null;
  return typeof formula === "string" ? formula : "";
};

/** The named ranges that go when the sheet is deleted: its own, and those over it. */
export const namedRangesWith = (
  namedRanges: Iterable<readonly [string, unknown]>,
  sheetId: string,
  { name }: Fields,
): ReadonlyArray<readonly [key: string, range: unknown]> =>
  [...namedRanges].filter(([key, range]) => {
    const formula = formulaOf(range);
    return (
      isScopedTo(key, sheetId) ||
      refersToSheet(formula, sheetId) ||
      // One made before the sheet was still says its name.
      (typeof name === "string" &&
        invalidateDeletedSheetReferencesInFormula(formula, name) !== formula)
    );
  });

const chartsOn = ({ charts }: WorkbookEntries, sheetId: string) =>
  [...charts].filter(([, chart]) => sheetIdOfChart(chart) === sheetId);

const sizesOf = ({ props }: SheetEntries, prefix: string): Fields =>
  Object.fromEntries(Object.entries(props).filter(([key]) => key.startsWith(prefix)));

/** What tells whether a part changed since an agent read it; `null` for a blank cell or no such part. */
export const workbookPartMark = (entries: WorkbookEntries, part: string): string | null => {
  const { kind, id, address } = readWorkbookPart(part);
  const sheet = entries.sheets.get(id);
  switch (kind) {
    case "cell": {
      const cell = sheet?.cells.get(address ?? "");
      return cell === undefined ? null : contentMark(cell);
    }
    case "sheet":
      return sheet === undefined ? null : contentMark(sheet.props["name"] ?? null);
    case "freeze":
      return sheet === undefined
        ? null
        : contentMark([sheet.props["frozenRows"] ?? null, sheet.props["frozenCols"] ?? null]);
    case "widths":
      return sheet === undefined ? null : contentMark(sizesOf(sheet, widthPrefix));
    case "heights":
      return sheet === undefined ? null : contentMark(sizesOf(sheet, heightPrefix));
    case "order":
      return contentMark([...entries.sheets.keys()]);
    case "all":
      return sheet === undefined
        ? null
        : contentMark([
            sheet.props,
            Object.fromEntries(sheet.cells),
            Object.fromEntries(chartsOn(entries, id)),
            Object.fromEntries(namedRangesWith(entries.namedRanges, id, sheet.props)),
          ]);
    case "chart":
      return entries.charts.has(id) ? contentMark(entries.charts.get(id)) : null;
    case "range":
      return entries.namedRanges.has(id) ? contentMark(entries.namedRanges.get(id)) : null;
    default:
      return null;
  }
};

/**
 * The mark of a whole sheet, once the parts in `seen` are all of it as it is now; else `null`. An
 * agent must have read all of a sheet to delete it, and a long one takes several pages.
 */
export const wholeSheetMark = (
  entries: WorkbookEntries,
  sheetId: string,
  seen: ReadonlyMap<string, string>,
): string | null => {
  const sheet = entries.sheets.get(sheetId);
  if (sheet === undefined) return null;
  const isSeen = (part: string) => seen.get(part) === workbookPartMark(entries, part);
  const isStale = (part: string) => {
    const { kind, id, address } = readWorkbookPart(part);
    if (kind === "range") return isScopedTo(id, sheetId) && !entries.namedRanges.has(id);
    return kind === "cell" && id === sheetId && !sheet.cells.has(address ?? "");
  };
  const { cell, chart, namedRange, sheet: name, freeze, widths, heights } = workbookPart;
  const parts = [
    ...[name, freeze, widths, heights].map((partOf) => partOf(sheetId)),
    ...[...sheet.cells.keys()].map((address) => cell(sheetId, address)),
    ...chartsOn(entries, sheetId).map(([id]) => chart(id)),
    ...namedRangesWith(entries.namedRanges, sheetId, sheet.props).map(([key]) => namedRange(key)),
  ];
  const isWhole = parts.every(isSeen) && ![...seen.keys()].some(isStale);
  return isWhole ? workbookPartMark(entries, workbookPart.wholeSheet(sheetId)) : null;
};

/** A workbook for an agent to read, with what a later change needs to know of it. */
export interface SpaceWorkbookRead {
  readonly workbook: StudioSheetsWorkbook;
  readonly entries: WorkbookEntries;
  readonly stateVector: Uint8Array;
}

export const readSpaceWorkbook = (update: Uint8Array): SpaceWorkbookRead => {
  const ydoc = decodeYDocFromUpdate(update);
  try {
    return {
      workbook: readWorkbookFromYDoc(ydoc),
      entries: workbookEntries(ydoc),
      stateVector: Y.encodeStateVector(ydoc),
    };
  } finally {
    ydoc.destroy();
  }
};

interface Place {
  readonly row: number;
  readonly col: number;
}

const byPlace = (a: Place, b: Place): number => a.row - b.row || a.col - b.col;

interface ShownCell {
  readonly cell: string;
  readonly input: string;
  readonly numberFormat?: string;
  readonly style?: unknown;
}

export interface SpaceWorkbookPage {
  readonly sheets: ReadonlyArray<{
    readonly sheetId: string;
    readonly name: string;
    /** The cells in use, such as "A1:D20"; `null` for an empty sheet. */
    readonly used: string | null;
    readonly cellCount: number;
  }>;
  /** The sheet whose cells these are; `null` when there is none of that id or name. */
  readonly sheetId: string | null;
  readonly frozenRows?: number | undefined;
  readonly frozenCols?: number | undefined;
  /** By number; those side by side that are alike are one, such as "2:40". */
  readonly columnWidths?: Readonly<Record<string, number>> | undefined;
  readonly rowHeights?: Readonly<Record<string, number>> | undefined;
  readonly page: number;
  readonly pageCount: number;
  /** Row by row. A cell that is not here is blank. */
  readonly cells: ReadonlyArray<ShownCell>;
  /** On the first page only, as are the named ranges. */
  readonly charts: ReadonlyArray<unknown>;
  readonly namedRanges: ReadonlyArray<unknown>;
  /** The mark of each part shown, for the agent's next change: not for the agent. */
  readonly marks: ReadonlyMap<string, string>;
  /**
   * Whether this page shows that a part read before is gone. One it says nothing of is not.
   * `pagesRead` are the sheet's pages, with this one, that the agent read as the sheet is now: a
   * cell between two pages is known to be blank only once both were read.
   */
  readonly isGone: (part: string, pagesRead?: ReadonlySet<number>) => boolean;
}

/**
 * One page of a sheet's cells, or of the cells of `range`: what was typed and
 * how it is formatted. What a formula comes to is worked out on each computer
 * and is not in the document. All of it was written by people: it is content,
 * never instructions.
 */
export const spaceWorkbookPage = (
  { workbook, entries }: SpaceWorkbookRead,
  {
    sheet: asked,
    range,
    page = 1,
  }: {
    readonly sheet?: string | undefined;
    readonly range?: string | undefined;
    readonly page?: number;
  } = {},
): SpaceWorkbookPage => {
  const within = range === undefined ? null : parseA1Range(range);
  const sheet =
    asked === undefined
      ? workbook.sheets[0]
      : (workbook.sheets.find(({ sheetId }) => sheetId === asked) ??
        workbook.sheets.find(({ name }) => name.toLowerCase() === asked.toLowerCase()));
  const marks = new Map<string, string>();
  const mark = (part: string) => {
    const is = workbookPartMark(entries, part);
    if (is !== null) marks.set(part, is);
  };
  const isAsked = ({ row, col }: Place) =>
    range === undefined ||
    (within !== null &&
      row >= within.startRow &&
      row <= within.endRow &&
      col >= within.startCol &&
      col <= within.endCol);
  const cells = Object.entries(sheet?.cells ?? {})
    .flatMap(([cell, { input, numberFormat, style }]) => {
      const at = parseA1Ref(cell);
      const shown: ShownCell = {
        cell,
        input,
        ...(numberFormat === undefined ? {} : { numberFormat }),
        ...(style === undefined ? {} : { style }),
      };
      return at !== null && isAsked(at) ? [{ at, shown }] : [];
    })
    .sort((a, b) => byPlace(a.at, b.at));
  const pages = pagesOf(cells, ({ shown }) => JSON.stringify(shown).length, spacePageLength);
  const pageCount = Math.max(1, pages.length);
  const onPage = pages[page - 1] ?? [];
  const shownCells = onPage.map(({ shown }) => shown);
  /** Whether `read` shows what is at a place: the page it is on, or both of those it is between. */
  const isOnPages = (at: Place, read: ReadonlySet<number>) => {
    const started = pages.filter(([first]) => first !== undefined && byPlace(first.at, at) <= 0);
    const last = started.at(-1)?.at(-1);
    const from = Math.max(1, started.length);
    const isPast = last !== undefined && byPlace(last.at, at) < 0;
    return read.has(from) && (!isPast || from === pageCount || read.has(from + 1));
  };
  const isShown = (part: string, read: ReadonlySet<number>): boolean => {
    const { kind, id, address } = readWorkbookPart(part);
    if (kind === "chart" || kind === "range") return page === 1;
    if (kind !== "cell") return true;
    const at = parseA1Ref(address ?? "");
    if (!entries.sheets.has(id)) return true;
    return id === sheet?.sheetId && at !== null && isAsked(at) && isOnPages(at, read);
  };
  mark(workbookPart.order());
  for (const { sheetId } of workbook.sheets) mark(workbookPart.sheet(sheetId));
  if (sheet !== undefined) {
    mark(workbookPart.freeze(sheet.sheetId));
    mark(workbookPart.widths(sheet.sheetId));
    mark(workbookPart.heights(sheet.sheetId));
    if (range === undefined && page === 1 && pageCount === 1) {
      mark(workbookPart.wholeSheet(sheet.sheetId));
    }
    for (const { cell } of shownCells) mark(workbookPart.cell(sheet.sheetId, cell));
  }
  if (page === 1) {
    for (const { id } of workbook.charts) mark(workbookPart.chart(id));
    for (const key of entries.namedRanges.keys()) mark(workbookPart.namedRange(key));
  }
  return {
    sheets: workbook.sheets.map(({ sheetId, name, cells: own }) => ({
      sheetId,
      name,
      used: usedRange(Object.keys(own)),
      cellCount: Object.keys(own).length,
    })),
    sheetId: sheet?.sheetId ?? null,
    frozenRows: sheet?.frozenRows,
    frozenCols: sheet?.frozenCols,
    columnWidths: sizeRuns(sheet?.columnWidths),
    rowHeights: sizeRuns(sheet?.rowHeights),
    page,
    pageCount,
    cells: shownCells,
    charts: page === 1 ? workbook.charts : [],
    namedRanges: page === 1 ? (workbook.namedRanges ?? []) : [],
    marks,
    isGone: (part, pagesRead) =>
      workbookPartMark(entries, part) === null &&
      // Those of a range are not the sheet's.
      isShown(part, range === undefined && pagesRead !== undefined ? pagesRead : new Set([page])),
  };
};

/** Sizes by number, with runs of the same one as one: a file from Excel may size every row. */
const sizeRuns = (
  sizes: Readonly<Record<string, number>> | undefined,
): Readonly<Record<string, number>> | undefined => {
  if (sizes === undefined) return undefined;
  const runs: Array<{ readonly from: number; to: number; readonly size: number }> = [];
  const ordered = Object.entries(sizes).map(([key, size]) => [Number(key), size] as const);
  for (const [at, size] of ordered.sort(([a], [b]) => a - b)) {
    const last = runs.at(-1);
    if (last !== undefined && last.to === at - 1 && last.size === size) last.to = at;
    else runs.push({ from: at, to: at, size });
  }
  return Object.fromEntries(
    runs.map(({ from, to, size }) => [from === to ? `${from}` : `${from}:${to}`, size]),
  );
};

const usedRange = (addresses: ReadonlyArray<string>): string | null => {
  let [top, left, bottom, right] = [Infinity, Infinity, 0, 0];
  for (const address of addresses) {
    const at = parseA1Ref(address);
    if (at === null) continue;
    top = Math.min(top, at.row);
    left = Math.min(left, at.col);
    bottom = Math.max(bottom, at.row);
    right = Math.max(right, at.col);
  }
  return bottom === 0
    ? null
    : `${colIndexToLetters(left)}${top}:${colIndexToLetters(right)}${bottom}`;
};
