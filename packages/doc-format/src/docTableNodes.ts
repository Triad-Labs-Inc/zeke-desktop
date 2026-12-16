import { mergeAttributes, Node } from "@tiptap/core";

/**
 * Editable table nodes (format version 3): `table`, `tableRow`, `tableHeader`
 * and `tableCell`, matching `prosemirror-tables`'s `tableRole` contract so
 * cell selection, keyboard navigation, row/column editing and clipboard copy/paste
 * work uniformly on desktop and mobile while keeping the schema DOM-free on the
 * server.
 *
 * Security & bounds:
 * - `colspan` and `rowspan` are strictly clamped and validated to `1..50` so
 *   hostile HTML or crafted Yjs payloads cannot force huge `TableMap` grids.
 * - `align` accepts only `"left" | "center" | "right"` and renders as
 *   `data-align` (never an inline `style` attribute, so public pages keep
 *   `style-src 'self'`).
 * - Cells hold `paragraph+` (no nested tables or media atoms), keeping table
 *   layout predictable on narrow phone screens and block ids one-per-table.
 */

export const docTableNodeNames = ["table", "tableRow", "tableHeader", "tableCell"] as const;

export const docTableMaxSpan = 50;

export const docTableAlignments = ["left", "center", "right"] as const;

export type DocTableAlignment = (typeof docTableAlignments)[number];

/** Normalizes a cell alignment value to `"left" | "center" | "right"`, or `null`. */
export const normalizeDocTableAlignment = (value: unknown): DocTableAlignment | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "left" || trimmed === "center" || trimmed === "right") {
    return trimmed;
  }
  return null;
};

/** Parses and clamps an HTML `colspan`/`rowspan` attribute to `1..docTableMaxSpan`. */
const parseSpanAttr = (raw: string | null): number => {
  if (raw === null) return 1;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return 1;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return 1;
  return Math.min(parsed, docTableMaxSpan);
};

const validateSpan = (value: unknown): void => {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > docTableMaxSpan
  ) {
    throw new TypeError(`Table span must be an integer between 1 and ${docTableMaxSpan}.`);
  }
};

const parseColwidthAttr = (element: HTMLElement): number[] | null => {
  const raw = element.getAttribute("data-colwidth");
  if (raw === null || raw.trim() === "") return null;
  const parts = raw.split(",");
  if (parts.length > docTableMaxSpan) return null;
  const widths: number[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null;
    const width = Number(trimmed);
    if (!Number.isFinite(width) || width < 0 || width > 10_000) return null;
    widths.push(width);
  }
  const colspan = parseSpanAttr(element.getAttribute("colspan"));
  return widths.length === colspan ? widths : null;
};

const validateColwidth = (value: unknown): void => {
  if (value === null) return;
  if (!Array.isArray(value) || value.length > docTableMaxSpan) {
    throw new TypeError("Table colwidth must be null or a bounded array of numbers.");
  }
  for (const item of value) {
    if (typeof item !== "number" || !Number.isFinite(item) || item < 0 || item > 10_000) {
      throw new TypeError("Table colwidth entries must be finite non-negative numbers.");
    }
  }
};

const validateAlign = (value: unknown): void => {
  if (value !== null && value !== "left" && value !== "center" && value !== "right") {
    throw new TypeError("Table cell alignment must be left, center, right, or null.");
  }
};

const parseAlignAttr = (element: HTMLElement): DocTableAlignment | null =>
  normalizeDocTableAlignment(element.getAttribute("data-align")) ??
  normalizeDocTableAlignment(element.getAttribute("align")) ??
  normalizeDocTableAlignment(element.style?.textAlign);

const sharedCellAttributes = () => ({
  colspan: {
    default: 1,
    validate: validateSpan,
    parseHTML: (element: HTMLElement) => parseSpanAttr(element.getAttribute("colspan")),
    renderHTML: (attributes: { colspan?: number }) =>
      typeof attributes.colspan === "number" && attributes.colspan > 1
        ? { colspan: String(Math.min(attributes.colspan, docTableMaxSpan)) }
        : {},
  },
  rowspan: {
    default: 1,
    validate: validateSpan,
    parseHTML: (element: HTMLElement) => parseSpanAttr(element.getAttribute("rowspan")),
    renderHTML: (attributes: { rowspan?: number }) =>
      typeof attributes.rowspan === "number" && attributes.rowspan > 1
        ? { rowspan: String(Math.min(attributes.rowspan, docTableMaxSpan)) }
        : {},
  },
  colwidth: {
    default: null,
    validate: validateColwidth,
    parseHTML: parseColwidthAttr,
    renderHTML: (attributes: { colwidth?: readonly number[] | null }) =>
      Array.isArray(attributes.colwidth) && attributes.colwidth.length > 0
        ? { "data-colwidth": attributes.colwidth.join(",") }
        : {},
  },
  align: {
    default: null,
    validate: validateAlign,
    parseHTML: parseAlignAttr,
    renderHTML: (attributes: { align?: unknown }) => {
      const normalized = normalizeDocTableAlignment(attributes.align);
      return normalized === null ? {} : { "data-align": normalized };
    },
  },
});

const tableRoles: Readonly<Record<string, string>> = {
  table: "table",
  tableRow: "row",
  tableHeader: "header_cell",
  tableCell: "cell",
};

export const Table = Node.create({
  name: "table",
  group: "block",
  content: "tableRow+",
  isolating: true,

  extendNodeSchema(extension) {
    const tableRole = tableRoles[extension.name];
    return tableRole === undefined ? {} : { tableRole };
  },

  parseHTML() {
    return [{ tag: "table" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["table", mergeAttributes(HTMLAttributes), ["tbody", 0]];
  },
});

export const TableRow = Node.create({
  name: "tableRow",
  content: "(tableCell | tableHeader)+",

  parseHTML() {
    return [{ tag: "tr" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["tr", mergeAttributes(HTMLAttributes), 0];
  },
});

export const TableHeader = Node.create({
  name: "tableHeader",
  content: "paragraph+",
  isolating: true,

  addAttributes() {
    return sharedCellAttributes();
  },

  parseHTML() {
    return [{ tag: "th" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["th", mergeAttributes(HTMLAttributes), 0];
  },
});

export const TableCell = Node.create({
  name: "tableCell",
  content: "paragraph+",
  isolating: true,

  addAttributes() {
    return sharedCellAttributes();
  },

  parseHTML() {
    return [{ tag: "td" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["td", mergeAttributes(HTMLAttributes), 0];
  },
});
