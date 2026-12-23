import * as Y from "yjs";
import { whiteboardItemKeys, whiteboardRootNames } from "./whiteboardYjsLayout.ts";
import { yMapsIn } from "./yjsEntries.ts";

/**
 * The pictures of a whiteboard's Yjs state. A picture's `assetId` is the
 * id of one of the document's images (`doc_images`), as a deck's is
 * (`deckMediaYjs.ts`). Both read every item the document stores that has
 * one, not only those a reader shows, so a copy keeps the image of an item
 * that reads again later.
 */

const itemsWithPictures = (ydoc: Y.Doc): ReadonlyArray<Y.Map<unknown>> =>
  yMapsIn(ydoc.getMap<unknown>(whiteboardRootNames.items)).filter((item) =>
    item.has(whiteboardItemKeys.assetId),
  );

/**
 * The image ids a whiteboard's whole state stores, each once, as the board
 * holds them: the server still checks each is an image of the document.
 * Throws on bytes a `Y.Doc` cannot apply.
 */
export const collectWhiteboardImageIdsFromYjsUpdate = (
  update: Uint8Array,
): ReadonlyArray<string> => {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, update);
    const ids = new Set<string>();
    for (const item of itemsWithPictures(ydoc)) {
      const id = item.get(whiteboardItemKeys.assetId);
      if (typeof id === "string" && id !== "") ids.add(id);
    }
    return [...ids];
  } finally {
    ydoc.destroy();
  }
};

/**
 * A whiteboard's whole state with each stored image id replaced by the one
 * `idMap` gives it, for a copy whose images were copied under new ids. A
 * picture whose id `idMap` lacks loses it, so the copy never names another
 * document's image, and is not read. Every other entry is kept. Throws on
 * bytes a `Y.Doc` cannot apply.
 */
export const rewriteWhiteboardImageIdsInYjsUpdate = (
  update: Uint8Array,
  idMap: ReadonlyMap<string, string>,
): Uint8Array => {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, update);
    ydoc.transact(() => {
      for (const item of itemsWithPictures(ydoc)) {
        const current = item.get(whiteboardItemKeys.assetId);
        const next = typeof current === "string" ? idMap.get(current) : undefined;
        if (next === undefined) item.delete(whiteboardItemKeys.assetId);
        else if (next !== current) item.set(whiteboardItemKeys.assetId, next);
      }
    });
    return Y.encodeStateAsUpdate(ydoc);
  } finally {
    ydoc.destroy();
  }
};
