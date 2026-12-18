import { isValidStudioChartHexColor } from "@zeke/shared/studioCharts";
import {
  studioMaxElementsPerSlide,
  studioMaxSlideNotesLength,
  studioMaxSlides,
  studioMaxSlideTitleLength,
  type StudioSlide,
  type StudioSlideBackground,
  type StudioSlideElement,
  studioSlideHeight,
  type StudioSlideLayoutId,
  studioSlideLayoutIds,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import {
  type ElementValidationContext,
  isPlainObject,
  isSafeAssetRefId,
  isSafeIdString,
  isXmlSafeString,
  validateSlideElement,
} from "@zeke/shared/studioSlidesElementValidation";
import { validateStudioSlideTheme } from "@zeke/shared/studioSlidesThemes";
import * as Y from "yjs";
import {
  chartContentProperties,
  deckElementKeys,
  deckRootNames,
  deckSlideKeys,
  tableGridProperties,
} from "./deckYjsLayout.ts";
import { readDeckNotes, readDeckParagraphs } from "./deckYjsText.ts";
import { yMapAt, yTextAt } from "./yjsEntries.ts";

/** Reading a Space deck from its Yjs layout (`deckYjsLayout.ts`). */

/** How much of a document is read, at most. */
export interface DeckReadLimits {
  readonly slides: number;
  readonly elementsPerSlide: number;
}

/** Studio Slides' own limits, which {@link readDeckFromYDoc} reads within. */
export const deckReadLimits: DeckReadLimits = {
  slides: studioMaxSlides,
  elementsPerSlide: studioMaxElementsPerSlide,
};

/**
 * The ids `order` lists that `accept` takes, each once at its first place,
 * then those `keys` holds that it does not list, by id: an id is listed
 * by whoever adds it, so an unlisted one is only ever kept, never lost.
 * At most `max`.
 */
const readOrderedIds = (
  order: ReadonlyArray<unknown>,
  keys: Iterable<string>,
  accept: (id: string) => boolean,
  max: number,
): Array<string> => {
  const ids: Array<string> = [];
  const seen = new Set<string>();
  const take = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    if (accept(id)) ids.push(id);
  };
  for (const value of order) {
    if (ids.length >= max) return ids;
    if (typeof value === "string") take(value);
  }
  for (const id of [...keys].filter((key) => !seen.has(key)).toSorted()) {
    if (ids.length >= max) break;
    take(id);
  }
  return ids;
};

const ignoreIssue = () => {};

/**
 * A path's first property after `prefix` (`p.label.text` is `label`); `""`
 * for `prefix` itself. It relies on `validateSlideElement` naming an issue
 * `<elPath>.<property>…` (`[` for an index), which `deckYjs.test.ts` pins.
 */
export const propertyOfPath = (path: string, prefix: string): string =>
  path.slice(prefix.length + 1).split(/[.[]/, 1)[0] ?? "";

/** Properties without which an element is not one of its kind. */
const requiredProperties: ReadonlySet<string> = new Set([
  "",
  "id",
  "kind",
  "x",
  "y",
  "width",
  "height",
  "paragraphs",
  "shape",
  "assetId",
  "rows",
]);

/**
 * A set that also holds every id of `below` without copying it: each
 * element is checked against the deck read so far, in time of its own.
 */
class SetOver extends Set<string> {
  readonly #below: ReadonlySet<string>;

  constructor(below: ReadonlySet<string>) {
    super();
    this.#below = below;
  }

  override has(value: string): boolean {
    return super.has(value) || this.#below.has(value);
  }
}

/** What the deck read so far holds, for the ids Studio wants unique over the deck. */
interface Seen {
  readonly elementIds: Set<string>;
  readonly inlineChartIds: Set<string>;
}

/**
 * `raw` checked as Studio Slides checks an element, or `null`. Two
 * properties written at once can disagree (a line turned into a box
 * while made zero high): an optional property that does not check is left
 * out, as Studio leaves out one it does not know; an element whose own
 * position, size or content does not check is not read.
 */
const checkElement = (raw: Record<string, unknown>, seen: Seen): StudioSlideElement | null => {
  const path = "e";
  const attempt = (candidate: Record<string, unknown>) => {
    const problems = new Set<string>();
    // Only this element's ids are added here; `seen` takes them once it is read.
    const elementIds = new SetOver(seen.elementIds);
    const inlineChartIds = new SetOver(seen.inlineChartIds);
    const context: ElementValidationContext = {
      push: (issuePath) => problems.add(propertyOfPath(issuePath, path)),
      seenElementIds: elementIds,
      seenInlineChartIds: inlineChartIds,
      pendingChartRefs: [],
    };
    return {
      element: validateSlideElement(candidate, path, context),
      problems,
      elementIds,
      inlineChartIds,
    };
  };
  let checked = attempt(raw);
  if (checked.problems.size > 0) {
    if ([...checked.problems].some((property) => requiredProperties.has(property))) return null;
    const kept = { ...raw };
    for (const property of checked.problems) delete kept[property];
    checked = attempt(kept);
    if (checked.problems.size > 0) return null;
  }
  for (const id of checked.elementIds) seen.elementIds.add(id);
  for (const id of checked.inlineChartIds) seen.inlineChartIds.add(id);
  return checked.element;
};

/** An element's entries gathered back into deck JSON, before it is checked. */
const rawElement = (id: string, map: Y.Map<unknown>): Record<string, unknown> => {
  const raw: Record<string, unknown> = { id };
  for (const [key, value] of map.entries()) {
    if (value instanceof Y.AbstractType) continue;
    raw[key] = value;
  }
  const group = (entry: string, properties: ReadonlyArray<string>) => {
    const value = raw[entry];
    delete raw[entry];
    if (!isPlainObject(value)) return;
    for (const property of properties) {
      if (value[property] !== undefined) raw[property] = value[property];
    }
  };
  if (raw["kind"] === "table") group(deckElementKeys.tableGrid, tableGridProperties);
  if (raw["kind"] === "chart") group(deckElementKeys.chartContent, chartContentProperties);
  if (raw["kind"] === "text") {
    // Version 1's text fields are Studio's to migrate, never stored here.
    delete raw["text"];
    delete raw["bullets"];
    const text = yTextAt(map, deckElementKeys.paragraphs);
    raw["paragraphs"] = text === undefined ? [] : readDeckParagraphs(text);
  }
  return raw;
};

const readBackground = (value: unknown): StudioSlideBackground | undefined => {
  if (!isPlainObject(value)) return undefined;
  return {
    ...(isValidStudioChartHexColor(value.color) ? { color: value.color } : {}),
    ...(isSafeAssetRefId(value.assetId) ? { assetId: value.assetId } : {}),
  };
};

const readSlide = (
  id: string,
  map: Y.Map<unknown>,
  limits: DeckReadLimits,
  seen: Seen,
): StudioSlide => {
  const title = map.get(deckSlideKeys.title);
  const layoutValue = map.get(deckSlideKeys.layout);
  const layout: StudioSlideLayoutId | undefined = studioSlideLayoutIds.find(
    (known) => known === layoutValue,
  );
  const background = readBackground(map.get(deckSlideKeys.background));
  const notesText = yTextAt(map, deckSlideKeys.notes);
  const notes =
    notesText === undefined ? undefined : readDeckNotes(notesText, studioMaxSlideNotesLength);
  const elementMaps = yMapAt(map, deckSlideKeys.elements);
  const orderValue = map.get(deckSlideKeys.elementOrder);
  const elements: Array<StudioSlideElement> = [];
  if (elementMaps !== undefined) {
    const order = orderValue instanceof Y.Array ? orderValue.toArray() : [];
    // Ids are checked first, so every client past the limit reads the same elements.
    const ids = readOrderedIds(
      order,
      elementMaps.keys(),
      (elementId) => isSafeIdString(elementId) && yMapAt(elementMaps, elementId) !== undefined,
      Number.POSITIVE_INFINITY,
    );
    for (const elementId of ids) {
      if (elements.length >= limits.elementsPerSlide) break;
      if (seen.elementIds.has(elementId)) continue;
      const element = checkElement(rawElement(elementId, yMapAt(elementMaps, elementId)!), seen);
      if (element !== null) elements.push(element);
    }
  }
  return {
    id,
    ...(isXmlSafeString(title) && title.length <= studioMaxSlideTitleLength ? { title } : {}),
    ...(layout !== undefined ? { layout } : {}),
    ...(background !== undefined ? { background } : {}),
    ...(notes !== undefined ? { notes } : {}),
    elements,
  };
};

/**
 * The deck `ydoc` holds, without writing to it. Never throws: entries that
 * are not of the layout are skipped, and what is past Studio Slides' limits
 * (slides, elements on a slide, text) is not read, the same part on every
 * client. A document nobody has written yet holds no slides, and so can
 * one whose last slides two people deleted at once: `slides` can be empty,
 * which `validateStudioSlidesDeck` refuses. Otherwise the result is a
 * valid deck.
 */
export const readDeckFromYDoc = (ydoc: Y.Doc): StudioSlidesDeck =>
  readDeckFromYDocWithin(ydoc, deckReadLimits);

/** {@link readDeckFromYDoc} within `limits`; tests use small ones. */
export const readDeckFromYDocWithin = (ydoc: Y.Doc, limits: DeckReadLimits): StudioSlidesDeck => {
  const meta = ydoc.getMap<unknown>(deckRootNames.meta);
  const slideMaps = ydoc.getMap<unknown>(deckRootNames.slides);
  const ids = readOrderedIds(
    ydoc.getArray<unknown>(deckRootNames.slideOrder).toArray(),
    slideMaps.keys(),
    (id) => isSafeIdString(id) && yMapAt(slideMaps, id) !== undefined,
    limits.slides,
  );
  const seen: Seen = { elementIds: new Set(), inlineChartIds: new Set() };
  return {
    schemaVersion: studioSlidesSchemaVersion,
    width: studioSlideWidth,
    height: studioSlideHeight,
    theme: validateStudioSlideTheme(meta.get("theme"), ignoreIssue),
    slides: ids.map((id) => readSlide(id, yMapAt(slideMaps, id)!, limits, seen)),
  };
};
