import type { StudioSlideElement } from "@zeke/shared/studioSlides";
import { isPlainValue, type PlainValue } from "./yjsEntries.ts";
import { formatVersionMarkerKey } from "./yjsUpdateFormat.ts";

/**
 * How a Space deck is kept in a Yjs document. `deckYjsRead.ts` reads it as
 * Studio Slides deck JSON (deck format 2) and `deckYjs.ts` writes it.
 *
 * Root types:
 *
 * - `deck` (Y.Map): `schemaVersion`, `width` and `height` (Studio's, which
 *   one format fixes), `theme` (one value: a theme is chosen whole), and
 *   `formatVersion.<n>: true`, written only by a format `<n>` newer than the
 *   first ({@link deckFormatVersionKey}).
 * - `slideOrder` (Y.Array): slide ids in order. Duplicates from concurrent
 *   moves are read once, at their first place.
 * - `slides` (Y.Map): slide id to the slide's Y.Map, made once by whoever
 *   adds the slide. Deleting a slide deletes its map, so edits sent at the
 *   same time are dropped and a move sent at the same time, which lists it
 *   again, names no slide.
 * - `commentAnchors` (Y.Map): comment id to where the comment stands,
 *   written by the doc room only, outside undo (`deckCommentAnchors.ts`).
 *
 * A slide's Y.Map: `title`, `layout` and `background` (one value each),
 * `notes` (Y.Text), `elementOrder` (Y.Array of element ids, bottom layer
 * first, as the deck's element list) and `elements` (Y.Map of element id to
 * the element's Y.Map, deleted as a slide is).
 *
 * An element's Y.Map holds one entry per property, named as in the deck
 * JSON (`x`, `rotation`, `fill`, `label`, …), so two people changing
 * different properties of one element both keep theirs. A text box's
 * paragraphs are a Y.Text (`paragraphs`, {@link deckTextFormat}), so two
 * people typing in one box both keep their text. A table's grid (its rows
 * with their column widths, alignments and cell fills, which must agree in
 * shape) is one value (`tableGrid`), and so is a chart (`chartContent`):
 * two people editing one table's cells or one chart at once, the last
 * write wins.
 *
 * An entry the reader does not know is kept through edits of its element.
 * Empty notes read as none, as Studio's `set_notes` stores them.
 *
 * What the reader skips stays in the document: a slide or element past
 * Studio's limits, and an element two edits made unreadable together (a
 * line made zero wide by one person and zero high by another). A write
 * deletes only what the deck it last read held, and keeps the skipped
 * ids in their order, so nothing is lost for want of being read.
 *
 * Studio's limits hold under concurrent edits: two people adding the last
 * free slide (or element on a slide) at once both keep theirs in the
 * document, and every client reads the same ones, the first by order
 * (then by id for unlisted ones). The others are read again as soon as
 * deleting frees their room.
 */

export const deckRootNames = {
  meta: "deck",
  slideOrder: "slideOrder",
  slides: "slides",
  commentAnchors: "commentAnchors",
} as const;

/** The `deck` map entry a format `version` newer than the first sets to `true`. */
export const deckFormatVersionKey = formatVersionMarkerKey;

/** The entries of a slide's Y.Map. */
export const deckSlideKeys = {
  title: "title",
  layout: "layout",
  background: "background",
  notes: "notes",
  elementOrder: "elementOrder",
  elements: "elements",
} as const;

/** The entries of an element's Y.Map that do not hold one property each. */
export const deckElementKeys = {
  paragraphs: "paragraphs",
  tableGrid: "tableGrid",
  chartContent: "chartContent",
} as const;

/** A table's properties kept together in its `tableGrid` value. */
export const tableGridProperties = ["rows", "columnWidths", "columnAligns", "cellFills"] as const;

/** A chart's properties kept together in its `chartContent` value. */
export const chartContentProperties = ["chartId", "chart"] as const;

/** Every property name of some kind of element in deck JSON. */
type DeckElementPropertyName = StudioSlideElement extends infer Element
  ? Element extends unknown
    ? keyof Element
    : never
  : never;

/**
 * Each element property but its id, so the compiler names one added to
 * `StudioSlideElement` until it is listed here, and one listed that no
 * element has.
 */
const elementProperties = {
  kind: true,
  x: true,
  y: true,
  width: true,
  height: true,
  rotation: true,
  opacity: true,
  zIndex: true,
  groupId: true,
  paragraphs: true,
  fontSize: true,
  fontWeight: true,
  align: true,
  verticalAlign: true,
  color: true,
  backgroundColor: true,
  borderColor: true,
  borderRadius: true,
  padding: true,
  lineHeight: true,
  fontFamily: true,
  shape: true,
  fill: true,
  stroke: true,
  strokeWidth: true,
  label: true,
  arrowStart: true,
  arrowEnd: true,
  assetId: true,
  fit: true,
  crop: true,
  alt: true,
  rows: true,
  headerRow: true,
  columnWidths: true,
  headerFill: true,
  headerColor: true,
  stripeFill: true,
  cellColor: true,
  borders: true,
  columnAligns: true,
  cellFills: true,
  chartId: true,
  chart: true,
} as const satisfies Record<Exclude<DeckElementPropertyName, "id">, true>;

const groupedProperties: ReadonlySet<string> = new Set([
  ...tableGridProperties,
  ...chartContentProperties,
]);

/**
 * The entries an element of any kind can hold for its properties: each
 * one but its id and the grouped ones, and the groups. A write removes
 * those of them its element lacks, and keeps any other entry.
 */
export const deckElementPropertyNames: ReadonlySet<string> = new Set([
  ...Object.keys(elementProperties).filter((name) => !groupedProperties.has(name)),
  deckElementKeys.tableGrid,
  deckElementKeys.chartContent,
]);

/**
 * The entries an element is stored as, but its paragraphs: its properties
 * one by one, with a table's grid and a chart's content each grouped into
 * one value. Absent optional properties have no entry.
 */
export const deckElementEntries = (element: StudioSlideElement): Map<string, PlainValue> => {
  const entries = new Map<string, PlainValue>();
  const grouped: Record<string, unknown> = {};
  const groupKeys: ReadonlyArray<string> =
    element.kind === "table"
      ? tableGridProperties
      : element.kind === "chart"
        ? chartContentProperties
        : [];
  for (const [key, entry] of Object.entries(element)) {
    const value: unknown = entry;
    if (key === "id" || !isPlainValue(value)) continue;
    if (element.kind === "text" && key === deckElementKeys.paragraphs) continue;
    if (groupKeys.includes(key)) {
      grouped[key] = value;
      continue;
    }
    entries.set(key, value);
  }
  if (element.kind === "table") entries.set(deckElementKeys.tableGrid, grouped);
  if (element.kind === "chart") entries.set(deckElementKeys.chartContent, grouped);
  return entries;
};

/**
 * How a text box's paragraphs are kept in its Y.Text: each paragraph is
 * its runs' text followed by one `\n`, so the text of `n` paragraphs holds
 * `n` line breaks and an empty box none. A run's marks are Yjs formatting
 * attributes on its characters; a paragraph's own (`bullet`) is on its
 * `\n`. Text after the last `\n` reads as one more paragraph.
 */
export const deckTextFormat = {
  paragraphEnd: "\n",
  runColor: "color",
  bullet: "bullet",
} as const;
