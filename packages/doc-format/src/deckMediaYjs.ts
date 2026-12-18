import { collectReferencedSlideAssetIds } from "@zeke/shared/studioSlides";
import * as Y from "yjs";
import { deckRootNames, deckSlideKeys, yMapAt } from "./deckYjsLayout.ts";
import { readDeckFromYDoc } from "./deckYjsRead.ts";

/**
 * The pictures of a deck's Yjs state. In a Space deck a picture's
 * `assetId`, on an image element or a slide's background, is the id of
 * one of the doc's images (`doc_images`), as an image block's `imageId`
 * is in a prose doc (`docMediaYjs.ts`). The server uses these to copy a
 * kept version's images into the new deck.
 */

/**
 * The image ids of the pictures a deck's whole state shows (image elements
 * and slide backgrounds), each once, in slide order. They are the ids as
 * the deck holds them: the server still checks each is an image of the
 * doc. Throws on bytes a `Y.Doc` cannot apply.
 */
export const collectDeckImageIdsFromYjsUpdate = (update: Uint8Array): ReadonlyArray<string> => {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, update);
    return [...collectReferencedSlideAssetIds(readDeckFromYDoc(ydoc))];
  } finally {
    ydoc.destroy();
  }
};

const yMaps = (map: Y.Map<unknown> | undefined): Array<Y.Map<unknown>> =>
  map === undefined
    ? []
    : [...map.values()].filter((value): value is Y.Map<unknown> => value instanceof Y.Map);

/**
 * A deck's whole state with each picture's id replaced by the one `idMap`
 * gives it, for a copy whose images were copied under new ids. A picture
 * whose id `idMap` lacks loses it: its image is not one of the copy's, so
 * the copy must not name it. An image element without one is not read; a
 * background keeps its colour. Every other entry is kept. Answers the
 * whole state (`Y.encodeStateAsUpdate`); throws on bytes a `Y.Doc` cannot
 * apply.
 */
export const rewriteDeckImageIdsInYjsUpdate = (
  update: Uint8Array,
  idMap: ReadonlyMap<string, string>,
): Uint8Array => {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, update);
    const rewrite = (current: unknown): string | undefined =>
      typeof current === "string" ? idMap.get(current) : undefined;
    ydoc.transact(() => {
      for (const slide of yMaps(ydoc.getMap<unknown>(deckRootNames.slides))) {
        const background: unknown = slide.get(deckSlideKeys.background);
        if (typeof background === "object" && background !== null && "assetId" in background) {
          const { assetId, ...rest } = background as Record<string, unknown>;
          const next = rewrite(assetId);
          slide.set(
            deckSlideKeys.background,
            next === undefined ? rest : { ...rest, assetId: next },
          );
        }
        for (const element of yMaps(yMapAt(slide, deckSlideKeys.elements))) {
          if (element.get("kind") !== "image" || !element.has("assetId")) continue;
          const next = rewrite(element.get("assetId"));
          if (next === undefined) element.delete("assetId");
          else element.set("assetId", next);
        }
      }
    });
    return Y.encodeStateAsUpdate(ydoc);
  } finally {
    ydoc.destroy();
  }
};
