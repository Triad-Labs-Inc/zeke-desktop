import { isPlainObject } from "@zeke/shared/studioSlidesElementValidation";
import * as Y from "yjs";
import { deckRootNames, deckSlideKeys } from "./deckYjsLayout.ts";
import { readOrderedIds } from "./deckYjsRead.ts";
import { yMapAt } from "./yjsEntries.ts";

/**
 * The pictures of a deck's Yjs state. In a Space deck a picture's
 * `assetId`, on an image element or a slide's background, is the id of
 * one of the doc's images (`doc_images`), as an image block's `imageId`
 * is in a prose doc (`docMediaYjs.ts`). The server uses these to copy a
 * kept version's images into the new deck.
 *
 * Both read every slide and element the document stores, not only those
 * a reader shows: one past Studio's limits, or unreadable for now, is
 * kept in a copy and shows again once room frees up, so its picture must
 * be copied with it.
 */

/** Where a stored picture's id is kept. */
type StoredPicture =
  | { readonly on: "background"; readonly slide: Y.Map<unknown> }
  | { readonly on: "element"; readonly element: Y.Map<unknown> };

/** The Y.Maps `map` holds, those `order` lists first, then the others by key. */
const yMapsInOrder = (map: Y.Map<unknown>, order: unknown): Array<Y.Map<unknown>> =>
  readOrderedIds(
    order instanceof Y.Array ? order.toArray() : [],
    map.keys(),
    (id) => yMapAt(map, id) !== undefined,
    Number.POSITIVE_INFINITY,
  ).map((id) => yMapAt(map, id)!);

/**
 * Every place `ydoc` stores a picture's id, in slide and layer order: a
 * slide's background holding an `assetId` entry, and an element of any
 * kind holding one (only an image shows it, but one whose kind a
 * concurrent edit changes back could show it again).
 */
const storedPictures = (ydoc: Y.Doc): Array<StoredPicture> => {
  const pictures: Array<StoredPicture> = [];
  const slides = yMapsInOrder(
    ydoc.getMap<unknown>(deckRootNames.slides),
    ydoc.getArray<unknown>(deckRootNames.slideOrder),
  );
  for (const slide of slides) {
    const background: unknown = slide.get(deckSlideKeys.background);
    if (isPlainObject(background) && "assetId" in background) {
      pictures.push({ on: "background", slide });
    }
    const elements = yMapAt(slide, deckSlideKeys.elements);
    if (elements === undefined) continue;
    for (const element of yMapsInOrder(elements, slide.get(deckSlideKeys.elementOrder))) {
      if (element.has("assetId")) pictures.push({ on: "element", element });
    }
  }
  return pictures;
};

/** The id a stored picture holds, whatever its type. */
const storedIdOf = (picture: StoredPicture): unknown => {
  if (picture.on === "element") return picture.element.get("assetId");
  const background: unknown = picture.slide.get(deckSlideKeys.background);
  return isPlainObject(background) ? background.assetId : undefined;
};

/**
 * The image ids of every picture a deck's whole state stores (on elements
 * and slide backgrounds, shown or not), each once, in slide order. They
 * are the ids as the deck holds them: the server still checks each is an
 * image of the doc. Throws on bytes a `Y.Doc` cannot apply.
 */
export const collectDeckImageIdsFromYjsUpdate = (update: Uint8Array): ReadonlyArray<string> => {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, update);
    const ids = new Set<string>();
    for (const picture of storedPictures(ydoc)) {
      const id = storedIdOf(picture);
      if (typeof id === "string" && id !== "") ids.add(id);
    }
    return [...ids];
  } finally {
    ydoc.destroy();
  }
};

/**
 * A deck's whole state with each stored picture's id replaced by the one
 * `idMap` gives it, for a copy whose images were copied under new ids. A
 * picture whose id `idMap` lacks loses it: its image is not one of the
 * copy's, so the copy must not name it. An image element without one is
 * not read; a background keeps its colour. Every other entry is kept.
 * Answers the whole state (`Y.encodeStateAsUpdate`); throws on bytes a
 * `Y.Doc` cannot apply.
 */
export const rewriteDeckImageIdsInYjsUpdate = (
  update: Uint8Array,
  idMap: ReadonlyMap<string, string>,
): Uint8Array => {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, update);
    ydoc.transact(() => {
      for (const picture of storedPictures(ydoc)) {
        const current = storedIdOf(picture);
        const next = typeof current === "string" ? idMap.get(current) : undefined;
        if (next === current) continue;
        if (picture.on === "element") {
          if (next === undefined) picture.element.delete("assetId");
          else picture.element.set("assetId", next);
          continue;
        }
        const background: unknown = picture.slide.get(deckSlideKeys.background);
        if (!isPlainObject(background)) continue;
        const { assetId: _dropped, ...rest } = background;
        picture.slide.set(
          deckSlideKeys.background,
          next === undefined ? rest : { ...rest, assetId: next },
        );
      }
    });
    return Y.encodeStateAsUpdate(ydoc);
  } finally {
    ydoc.destroy();
  }
};
