import { parseTsvClipboardDetailed } from "../../lib/studioSheetsGridModel.ts";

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

/** The block of cells on the clipboard, or null when it holds none. */
export const chartCellsFromClipboard = (
  clipboard: ChartClipboard,
): ReadonlyArray<ReadonlyArray<string>> | null => {
  if (clipboard.text.trim().length > 0) {
    return parseTsvClipboardDetailed(clipboard.text).rows;
  }
  return tableCells(clipboard.html);
};

/** Reads the clipboard for "Paste from a sheet"; null when the window may not read it. */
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
