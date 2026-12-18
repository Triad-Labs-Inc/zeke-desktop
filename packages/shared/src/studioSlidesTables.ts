import { isValidStudioChartHexColor } from "./studioChartSpec.ts";
import { elementBox, pointInUnturnedBox, type SlidePoint } from "./studioSlidesGeometry.ts";
import {
  computeStudioTableRowHeights,
  resolveStudioTableColumnWidths,
  studioMaxSlideCellLength,
  studioMaxTableCols,
  studioMaxTableRows,
  studioSlideHeight,
  type StudioSlideTableElement,
  type StudioSlideTextAlign,
  studioSlideWidth,
} from "./studioSlidesTypes.ts";

/**
 * Pure rules for slide tables: where each cell is, how a table is drawn, and
 * the edits that change its cells, rows and columns. The editor, the SVG and
 * PDF export and the PowerPoint export all draw a table from these.
 */

export interface StudioSlideTableCell {
  readonly row: number;
  readonly column: number;
}

export interface StudioSlideTableLayout {
  /** Each column's left edge and width, in slide units. */
  readonly columns: ReadonlyArray<{ readonly x: number; readonly width: number }>;
  /** Each row's top edge and height, in slide units. */
  readonly rows: ReadonlyArray<{ readonly y: number; readonly height: number }>;
  /** The rows' total height, which may be more or less than the table's box. */
  readonly contentHeight: number;
}

export const studioSlideTableLayout = (table: StudioSlideTableElement): StudioSlideTableLayout => {
  let x = table.x;
  const columns = resolveStudioTableColumnWidths(table).map((width) => {
    const column = { x, width };
    x += width;
    return column;
  });
  let y = table.y;
  const rows = computeStudioTableRowHeights(table).map((height) => {
    const row = { y, height };
    y += height;
    return row;
  });
  return { columns, rows, contentHeight: y - table.y };
};

/**
 * Whether a shortened table's box shows a row: the slide clips rows to the
 * box, so a row partly inside counts, and one starting at or below its bottom
 * edge does not.
 */
export const studioSlideTableRowShown = (
  table: StudioSlideTableElement,
  row: { readonly y: number },
): boolean => row.y < table.y + table.height;

/** The cell under a slide point, or null when the point misses every cell. */
export const studioSlideTableCellAt = (
  table: StudioSlideTableElement,
  point: SlidePoint,
): StudioSlideTableCell | null => {
  const local = pointInUnturnedBox(elementBox(table), point);
  if (local.y > table.y + table.height) {
    return null;
  }
  const layout = studioSlideTableLayout(table);
  const row = layout.rows.findIndex((r) => local.y >= r.y && local.y < r.y + r.height);
  const column = layout.columns.findIndex((c) => local.x >= c.x && local.x < c.x + c.width);
  return row < 0 || column < 0 || !studioSlideTableRowShown(table, layout.rows[row]!)
    ? null
    : { row, column };
};

/** What a row is drawn as: the header, a striped row, or a plain one. */
export const studioSlideTableRowKind = (
  table: StudioSlideTableElement,
  row: number,
): "header" | "stripe" | "plain" => {
  const hasHeader = table.headerRow !== false;
  if (hasHeader && row === 0) {
    return "header";
  }
  const striped = hasHeader ? row % 2 === 0 : row % 2 === 1;
  return striped ? "stripe" : "plain";
};

/** A cell's own fill, drawn over its row's, or null. */
export const studioSlideTableCellFill = (
  table: StudioSlideTableElement,
  cell: StudioSlideTableCell,
): string | null => table.cellFills?.[cell.row]?.[cell.column] ?? null;

/** How a column's text lines up; left when the table says nothing. */
export const studioSlideTableColumnAlign = (
  table: StudioSlideTableElement,
  column: number,
): StudioSlideTextAlign => table.columnAligns?.[column] ?? "left";

/**
 * Where a cell's text lines start and which end of each line sits there, as
 * SVG's `text-anchor` names it.
 */
export const studioSlideTableTextAnchor = (
  align: StudioSlideTextAlign,
  column: { readonly x: number; readonly width: number },
  padding: number,
): { readonly x: number; readonly anchor: "start" | "middle" | "end" } => {
  switch (align) {
    case "left":
      return { x: column.x + padding, anchor: "start" };
    case "center":
      return { x: column.x + column.width / 2, anchor: "middle" };
    case "right":
      return { x: column.x + column.width - padding, anchor: "end" };
    default: {
      const exhaustive: never = align;
      return exhaustive;
    }
  }
};

/** Which lines a table draws: between rows, between columns, and around it. */
export const studioSlideTableLines = (
  table: StudioSlideTableElement,
): { readonly rows: boolean; readonly columns: boolean; readonly frame: boolean } => {
  const borders = table.borders ?? "all";
  switch (borders) {
    case "all":
      return { rows: true, columns: true, frame: true };
    case "rows":
      return { rows: true, columns: false, frame: false };
    case "none":
      return { rows: false, columns: false, frame: false };
    default: {
      const exhaustive: never = borders;
      return exhaustive;
    }
  }
};

/** A new table of empty cells with a header row, in the middle of the slide. */
export const newStudioSlideTable = (
  id: string,
  rowCount: number,
  columnCount: number,
): StudioSlideTableElement => {
  const rows = Math.min(studioMaxTableRows, Math.max(1, Math.trunc(rowCount)));
  const columns = Math.min(studioMaxTableCols, Math.max(1, Math.trunc(columnCount)));
  const width = Math.min(1120, Math.max(240, columns * 140));
  const table: StudioSlideTableElement = {
    id,
    kind: "table",
    x: (studioSlideWidth - width) / 2,
    y: 0,
    width,
    height: 1,
    rows: Array.from({ length: rows }, () => Array.from({ length: columns }, () => "")),
    headerRow: true,
  };
  const height = studioSlideTableLayout(table).contentHeight;
  return { ...table, y: Math.max(0, (studioSlideHeight - height) / 2), height };
};

// ---- Edits -------------------------------------------------------------------

/** The table as tall as its rows, so a new row or a longer cell never hides. */
const fitted = (table: StudioSlideTableElement): StudioSlideTableElement => {
  const height = Math.round(studioSlideTableLayout(table).contentHeight * 100) / 100;
  return height === table.height ? table : { ...table, height };
};

/** How many columns a table has: its first row's cells, as every row has as many. */
export const studioSlideTableColumnCount = (table: StudioSlideTableElement): number =>
  table.rows[0]?.length ?? 0;

/** Whether the table still has this cell; an undo or another writer may have removed it. */
export const studioSlideTableHasCell = (
  table: StudioSlideTableElement,
  cell: StudioSlideTableCell,
): boolean =>
  Number.isInteger(cell.row) &&
  Number.isInteger(cell.column) &&
  cell.row >= 0 &&
  cell.row < table.rows.length &&
  cell.column >= 0 &&
  cell.column < studioSlideTableColumnCount(table);

/** Cell fills with every null dropped when no cell has one, as a table without fills has none. */
const withCellFills = (
  table: StudioSlideTableElement,
  fills: ReadonlyArray<ReadonlyArray<string | null>> | undefined,
): StudioSlideTableElement => {
  const { cellFills: _old, ...rest } = table;
  return fills !== undefined && fills.some((row) => row.some((fill) => fill !== null))
    ? { ...rest, cellFills: fills }
    : rest;
};

/** Column alignments with every entry dropped when all are left, as the default needs none. */
const withColumnAligns = (
  table: StudioSlideTableElement,
  aligns: ReadonlyArray<StudioSlideTextAlign> | undefined,
): StudioSlideTableElement => {
  const { columnAligns: _old, ...rest } = table;
  return aligns !== undefined && aligns.some((align) => align !== "left")
    ? { ...rest, columnAligns: aligns }
    : rest;
};

const insertAt = <T>(items: ReadonlyArray<T>, at: number, item: T): ReadonlyArray<T> => [
  ...items.slice(0, at),
  item,
  ...items.slice(at),
];

const removeAt = <T>(items: ReadonlyArray<T>, at: number): ReadonlyArray<T> =>
  items.filter((_, i) => i !== at);

const clampInsert = (at: number, length: number): number =>
  Number.isFinite(at) ? Math.min(length, Math.max(0, Math.trunc(at))) : length;

/**
 * At most `length` UTF-16 units of `text`, never ending halfway through a
 * character such as an emoji, whose lone half a deck refuses.
 */
export const keepWholeCharacters = (text: string, length: number): string => {
  if (text.length <= length) {
    return text;
  }
  const last = text.charCodeAt(length - 1);
  const endsOnHighSurrogate = last >= 0xd800 && last <= 0xdbff;
  return text.slice(0, endsOnHighSurrogate ? length - 1 : length);
};

/** `text` is already free of characters a deck cannot hold. */
const setStudioSlideTableCell = (
  table: StudioSlideTableElement,
  cell: StudioSlideTableCell,
  text: string,
): StudioSlideTableElement | string => {
  if (!studioSlideTableHasCell(table, cell)) {
    return "That cell no longer exists.";
  }
  const kept = keepWholeCharacters(text, studioMaxSlideCellLength);
  if (table.rows[cell.row]![cell.column] === kept) {
    return table;
  }
  const rows = table.rows.map((row, r) =>
    r === cell.row ? row.map((value, c) => (c === cell.column ? kept : value)) : row,
  );
  return fitted({ ...table, rows });
};

/** `at` moved back off the second half of a two-unit character, so a cut never splits one. */
const atCharacterStart = (text: string, at: number): number => {
  const unit = text.charCodeAt(at);
  return at > 0 && at < text.length && unit >= 0xdc00 && unit <= 0xdfff ? at - 1 : at;
};

/**
 * Replaces UTF-16 units `from` to `to` of a cell's text with `text`, as a
 * person's typing does, keeping the rest of the cell's text. A range past the
 * cell's end is held to it. `text` is already free of characters a deck
 * cannot hold.
 */
export const editStudioSlideTableCell = (
  table: StudioSlideTableElement,
  cell: StudioSlideTableCell,
  range: { readonly from: number; readonly to: number },
  text: string,
): StudioSlideTableElement | string => {
  if (!studioSlideTableHasCell(table, cell)) {
    return "That cell no longer exists.";
  }
  const current = table.rows[cell.row]![cell.column]!;
  const held = (at: number) =>
    atCharacterStart(
      current,
      Number.isFinite(at) ? Math.min(current.length, Math.max(0, Math.trunc(at))) : 0,
    );
  const from = held(range.from);
  const to = Math.max(from, held(range.to));
  return setStudioSlideTableCell(table, cell, current.slice(0, from) + text + current.slice(to));
};

/**
 * The one range typing changed, turning `before` into `after`: what the
 * two share at the start and the end is left out.
 */
export const studioSlideTableCellChange = (
  before: string,
  after: string,
): { readonly from: number; readonly to: number; readonly text: string } => {
  let start = 0;
  const shortest = Math.min(before.length, after.length);
  while (start < shortest && before[start] === after[start]) {
    start += 1;
  }
  start = atCharacterStart(before, start);
  let end = 0;
  while (
    end < shortest - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  ) {
    end += 1;
  }
  // The shared end starts on a whole character in both, as they agree there.
  while (end > 0 && atCharacterStart(before, before.length - end) !== before.length - end) {
    end -= 1;
  }
  return { from: start, to: before.length - end, text: after.slice(start, after.length - end) };
};

/** A row of empty cells that becomes row `at`. */
export const insertStudioSlideTableRow = (
  table: StudioSlideTableElement,
  at: number,
): StudioSlideTableElement | string => {
  if (table.rows.length >= studioMaxTableRows) {
    return `A table holds at most ${studioMaxTableRows} rows.`;
  }
  const index = clampInsert(at, table.rows.length);
  const width = studioSlideTableColumnCount(table);
  const rows = insertAt(
    table.rows,
    index,
    Array.from({ length: width }, () => ""),
  );
  const fills =
    table.cellFills === undefined
      ? undefined
      : insertAt(
          table.cellFills,
          index,
          Array.from({ length: width }, () => null),
        );
  return fitted(withCellFills({ ...table, rows }, fills));
};

export const removeStudioSlideTableRow = (
  table: StudioSlideTableElement,
  row: number,
): StudioSlideTableElement | string => {
  if (!studioSlideTableHasCell(table, { row, column: 0 })) {
    return "That row no longer exists.";
  }
  if (table.rows.length <= 1) {
    return "A table keeps at least one row.";
  }
  const fills = table.cellFills === undefined ? undefined : removeAt(table.cellFills, row);
  return fitted(withCellFills({ ...table, rows: removeAt(table.rows, row) }, fills));
};

/** A column of empty cells that becomes column `at`, as wide as the one beside it. */
export const insertStudioSlideTableColumn = (
  table: StudioSlideTableElement,
  at: number,
): StudioSlideTableElement | string => {
  const width = studioSlideTableColumnCount(table);
  if (width >= studioMaxTableCols) {
    return `A table holds at most ${studioMaxTableCols} columns.`;
  }
  const index = clampInsert(at, width);
  const rows = table.rows.map((row) => insertAt(row, index, ""));
  const fills = table.cellFills?.map((row) => insertAt(row, index, null));
  const aligns =
    table.columnAligns === undefined
      ? undefined
      : insertAt<StudioSlideTextAlign>(table.columnAligns, index, "left");
  const { columnWidths, ...rest } = table;
  const neighbour = columnWidths?.[Math.min(index, width - 1)];
  const widths =
    columnWidths !== undefined && neighbour !== undefined
      ? { columnWidths: insertAt(columnWidths, index, neighbour) }
      : {};
  return fitted(withColumnAligns(withCellFills({ ...rest, ...widths, rows }, fills), aligns));
};

export const removeStudioSlideTableColumn = (
  table: StudioSlideTableElement,
  column: number,
): StudioSlideTableElement | string => {
  if (!studioSlideTableHasCell(table, { row: 0, column })) {
    return "That column no longer exists.";
  }
  if (studioSlideTableColumnCount(table) <= 1) {
    return "A table keeps at least one column.";
  }
  const rows = table.rows.map((row) => removeAt(row, column));
  const fills = table.cellFills?.map((row) => removeAt(row, column));
  const aligns =
    table.columnAligns === undefined ? undefined : removeAt(table.columnAligns, column);
  const { columnWidths, ...rest } = table;
  const widths = columnWidths !== undefined ? { columnWidths: removeAt(columnWidths, column) } : {};
  return fitted(withColumnAligns(withCellFills({ ...rest, ...widths, rows }, fills), aligns));
};

/** Gives `cells` the fill `fill`, or none for null. */
export const fillStudioSlideTableCells = (
  table: StudioSlideTableElement,
  cells: ReadonlyArray<StudioSlideTableCell>,
  fill: string | null,
): StudioSlideTableElement | string => {
  if (fill !== null && !isValidStudioChartHexColor(fill)) {
    return "A cell fill must be a colour such as #F6E6DF.";
  }
  if (cells.length === 0 || !cells.every((cell) => studioSlideTableHasCell(table, cell))) {
    return "That cell no longer exists.";
  }
  const filling = new Set(cells.map((cell) => `${cell.row}:${cell.column}`));
  const fills = table.rows.map((row, r) =>
    row.map((_, c) =>
      filling.has(`${r}:${c}`) ? fill : studioSlideTableCellFill(table, { row: r, column: c }),
    ),
  );
  return withCellFills(table, fills);
};

/** Lines up column `column`'s text on the left, centre or right. */
export const alignStudioSlideTableColumn = (
  table: StudioSlideTableElement,
  column: number,
  align: StudioSlideTextAlign,
): StudioSlideTableElement | string => {
  if (!studioSlideTableHasCell(table, { row: 0, column })) {
    return "That column no longer exists.";
  }
  if (studioSlideTableColumnAlign(table, column) === align) {
    return table;
  }
  const aligns = Array.from({ length: studioSlideTableColumnCount(table) }, (_, c) =>
    c === column ? align : studioSlideTableColumnAlign(table, c),
  );
  return withColumnAligns(table, aligns);
};

/**
 * The cell Tab moves to, or Shift-Tab back to: along the row, then to the
 * next row's first cell. Null past the last cell, where Tab adds a row, and
 * before the first, where Shift-Tab stays.
 */
export const nextSlideTableCell = (
  table: StudioSlideTableElement,
  cell: StudioSlideTableCell,
  back: boolean,
): StudioSlideTableCell | null => {
  const columns = studioSlideTableColumnCount(table);
  const index = cell.row * columns + cell.column + (back ? -1 : 1);
  if (index < 0 || index >= table.rows.length * columns) {
    return null;
  }
  return { row: Math.floor(index / columns), column: index % columns };
};

/** Every cell of a table, row by row. */
export const allStudioSlideTableCells = (
  table: StudioSlideTableElement,
): ReadonlyArray<StudioSlideTableCell> =>
  table.rows.flatMap((row, r) => row.map((_, column) => ({ row: r, column })));
