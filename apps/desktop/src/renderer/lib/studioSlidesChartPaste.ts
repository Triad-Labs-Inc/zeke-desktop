import { parseTsvClipboardDetailed } from "./studioSheetsGridModel.ts";

/**
 * Cells copied from a Zeke sheet or any spreadsheet, for a chart's data grid.
 * Spreadsheets put tab-separated text on the clipboard, and most also an
 * HTML table; the text is read first, the table when there is no text.
 */

export interface ChartClipboard {
  readonly text: string;
  readonly html: string;
}

const tableCells = (html: string): ReadonlyArray<ReadonlyArray<string>> | null => {
  if (!/<table/i.test(html)) {
    return null;
  }
  const table = new DOMParser().parseFromString(html, "text/html").querySelector("table");
  if (table === null) {
    return null;
  }
  const rows = [...table.rows].map((row) =>
    [...row.cells].map((cell) => (cell.textContent ?? "").replaceAll(/\s+/g, " ").trim()),
  );
  return rows.some((row) => row.length > 0) ? rows : null;
};

/** A block of copied cells, and whether reading it left some out for being too long. */
export interface ChartClipboardCells {
  readonly rows: ReadonlyArray<ReadonlyArray<string>>;
  readonly truncated: boolean;
}

/** The block of cells on the clipboard, or null when it holds none. */
export const chartCellsFromClipboard = (clipboard: ChartClipboard): ChartClipboardCells | null => {
  if (clipboard.text.trim().length > 0) {
    return parseTsvClipboardDetailed(clipboard.text);
  }
  const rows = tableCells(clipboard.html);
  return rows === null ? null : { rows, truncated: false };
};

/** Reads the clipboard for "Replace from clipboard"; null when the window may not read it. */
export const readChartClipboard = async (): Promise<ChartClipboard | null> => {
  try {
    const items = await navigator.clipboard.read();
    const read = async (type: string) => {
      const item = items.find((candidate) => candidate.types.includes(type));
      return item === undefined ? "" : (await item.getType(type)).text();
    };
    return { text: await read("text/plain"), html: await read("text/html") };
  } catch {
    return null;
  }
};
