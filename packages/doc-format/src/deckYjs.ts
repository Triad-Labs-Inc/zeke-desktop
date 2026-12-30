import type { StudioSlide, StudioSlideElement, StudioSlidesDeck } from "@zeke/shared/studioSlides";
import * as Y from "yjs";
import {
  deckElementEntries,
  deckElementKeys,
  deckElementPropertyNames,
  deckRootNames,
  deckSlideKeys,
} from "./deckYjsLayout.ts";
import { writeDeckNotes, writeDeckParagraphs } from "./deckYjsText.ts";
import { readDeckFromYDoc } from "./deckYjsRead.ts";
import { isYArray, isYMap, isYText, setEntry, yMapAt } from "./yjsEntries.ts";
import { writeIdOrder } from "./yjsIdOrder.ts";

/** Writing a Space deck to its Yjs layout (`deckYjsLayout.ts`). */

/** The value at `key` in `map` that `isWanted` takes, set there from `make` when it holds another. */
const typeAt = <T>(
  map: Y.Map<unknown>,
  key: string,
  isWanted: (value: unknown) => value is T,
  make: () => T,
): T => {
  const current = map.get(key);
  if (isWanted(current)) return current;
  const made = make();
  map.set(key, made);
  return made;
};

const mapAt = (map: Y.Map<unknown>, key: string) => typeAt(map, key, isYMap, () => new Y.Map());
const textAt = (map: Y.Map<unknown>, key: string) => typeAt(map, key, isYText, () => new Y.Text());
const arrayAt = (map: Y.Map<unknown>, key: string) =>
  typeAt(map, key, isYArray, () => new Y.Array());

/**
 * `target` with the ids `array` lists that the reader skipped (`isSkipped`)
 * put back, each once, after the id listed before it that `target` holds
 * (or first): writing the order then keeps them where they were.
 */
const withSkippedIds = (
  array: Y.Array<unknown>,
  target: ReadonlyArray<string>,
  isSkipped: (id: string) => boolean,
): ReadonlyArray<string> => {
  const inTarget = new Set(target);
  const after = new Map<string | null, Array<string>>();
  const placed = new Set<string>();
  let anchor: string | null = null;
  for (const value of array.toArray()) {
    if (typeof value !== "string") continue;
    if (inTarget.has(value)) {
      anchor = value;
    } else if (!placed.has(value) && isSkipped(value)) {
      placed.add(value);
      const skipped = after.get(anchor);
      if (skipped === undefined) after.set(anchor, [value]);
      else skipped.push(value);
    }
  }
  if (placed.size === 0) return target;
  return [...(after.get(null) ?? []), ...target.flatMap((id) => [id, ...(after.get(id) ?? [])])];
};

/**
 * Deletes from `maps` the ids `before` held that `after` does not. An id
 * the reader skipped was never in `before`, so it stays.
 */
const deleteRemoved = (
  maps: Y.Map<unknown>,
  before: ReadonlyArray<{ readonly id: string }>,
  after: ReadonlySet<string>,
) => {
  for (const { id } of before) {
    if (!after.has(id) && maps.has(id)) maps.delete(id);
  }
};

const writeElement = (elements: Y.Map<unknown>, element: StudioSlideElement) => {
  const map = mapAt(elements, element.id);
  const entries = deckElementEntries(element);
  for (const key of map.keys()) {
    const kept =
      entries.has(key) || (element.kind === "text" && key === deckElementKeys.paragraphs);
    if (!kept && deckElementPropertyNames.has(key)) map.delete(key);
  }
  for (const [key, value] of entries) setEntry(map, key, value);
  if (element.kind === "text") {
    writeDeckParagraphs(textAt(map, deckElementKeys.paragraphs), element.paragraphs);
  }
};

/**
 * The ids `order` should list: `ids`, and those it lists that the reader
 * skipped, which are neither in `prior` nor removed (`maps` still holds
 * them).
 */
const orderToWrite = (
  order: Y.Array<unknown>,
  ids: ReadonlyArray<string>,
  maps: Y.Map<unknown>,
  prior: ReadonlyArray<{ readonly id: string }>,
): ReadonlyArray<string> => {
  const read = new Set(prior.map(({ id }) => id));
  return withSkippedIds(order, ids, (id) => !read.has(id) && yMapAt(maps, id) !== undefined);
};

const writeSlide = (
  slides: Y.Map<unknown>,
  slide: StudioSlide,
  prior: StudioSlide | undefined,
  unchanged: ReadonlySet<StudioSlideElement>,
) => {
  const map = mapAt(slides, slide.id);
  setEntry(map, deckSlideKeys.title, slide.title);
  setEntry(map, deckSlideKeys.layout, slide.layout);
  setEntry(map, deckSlideKeys.background, slide.background);
  writeDeckNotes(textAt(map, deckSlideKeys.notes), slide.notes ?? "");
  const elements = mapAt(map, deckSlideKeys.elements);
  const order = arrayAt(map, deckSlideKeys.elementOrder);
  const ids = slide.elements.map((element) => element.id);
  const priorElements = prior?.elements ?? [];
  deleteRemoved(elements, priorElements, new Set(ids));
  for (const element of slide.elements) {
    if (!unchanged.has(element)) writeElement(elements, element);
  }
  writeIdOrder(order, orderToWrite(order, ids, elements, priorElements));
};

/**
 * Makes `ydoc` read as `deck`, in one transaction, writing only what
 * differs from what it holds: a property, the characters typed, a move.
 * `deck` should be valid (`validateStudioSlidesDeck`) and use ids nobody
 * else could pick for a new slide or element at the same time (random
 * ones).
 *
 * A slide or element is deleted only when the deck `ydoc` read as before
 * this write held it and `deck` does not: what the reader skipped
 * (`deckYjsLayout.ts`) stays, in its place in the order. That deck is
 * `previous` when given, else read from `ydoc` here. `previous` must be
 * what `ydoc` reads as now: read it, apply the change and write in one
 * go, with no update applied to `ydoc` in between. Written from an older
 * read, a slide or element someone else added since stays, but one the
 * older read held that `deck` lacks is deleted, and every property `deck`
 * holds is written over theirs. Its slides and elements that `deck` holds
 * unchanged (the same objects, as Studio's commands keep them) are not
 * compared again.
 */
export const writeDeckToYDoc = (
  ydoc: Y.Doc,
  deck: StudioSlidesDeck,
  previous?: StudioSlidesDeck,
): void => {
  ydoc.transact(() => {
    const prior = previous ?? readDeckFromYDoc(ydoc);
    const priorById = new Map(prior.slides.map((slide) => [slide.id, slide]));
    const meta = ydoc.getMap<unknown>(deckRootNames.meta);
    setEntry(meta, "schemaVersion", deck.schemaVersion);
    setEntry(meta, "width", deck.width);
    setEntry(meta, "height", deck.height);
    setEntry(meta, "theme", deck.theme);
    const slides = ydoc.getMap<unknown>(deckRootNames.slides);
    const ids = deck.slides.map((slide) => slide.id);
    deleteRemoved(slides, prior.slides, new Set(ids));
    for (const slide of deck.slides) {
      const before = priorById.get(slide.id);
      // Only `previous` is the caller's own objects; a fresh read is all new ones.
      if (previous !== undefined && before === slide) continue;
      writeSlide(slides, slide, before, new Set(previous === undefined ? [] : before?.elements));
    }
    const order = ydoc.getArray<unknown>(deckRootNames.slideOrder);
    writeIdOrder(order, orderToWrite(order, ids, slides, prior.slides));
  });
};

/** The whole Yjs state of a new document holding `deck`. */
export const deckToYjsUpdate = (deck: StudioSlidesDeck): Uint8Array => {
  const ydoc = new Y.Doc();
  try {
    writeDeckToYDoc(ydoc, deck);
    return Y.encodeStateAsUpdate(ydoc);
  } finally {
    ydoc.destroy();
  }
};

/** The deck a whole Yjs state holds. Throws on bytes Yjs cannot apply. */
export const deckFromYjsUpdate = (update: Uint8Array): StudioSlidesDeck => {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, update);
    return readDeckFromYDoc(ydoc);
  } finally {
    ydoc.destroy();
  }
};
