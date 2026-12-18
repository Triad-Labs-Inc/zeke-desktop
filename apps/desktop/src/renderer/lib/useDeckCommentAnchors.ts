import { type DeckCommentAnchorPlace, readDeckCommentAnchors } from "@zeke/doc-format/deckEditing";
import { useMemo, useSyncExternalStore } from "react";
import type * as Y from "yjs";

/**
 * Where each of a Space deck's comments stands now, by comment id
 * (`readDeckCommentAnchors`), read again after every change to the
 * window's copy of the deck, local or remote. A viewer, or a deck with no
 * comments (a private one), passes `enabled: false`: nothing is read or
 * heard, and the map is always empty.
 */

const noAnchors: ReadonlyMap<string, DeckCommentAnchorPlace> = new Map();

const samePlace = (a: DeckCommentAnchorPlace, b: DeckCommentAnchorPlace | undefined) =>
  b !== undefined &&
  a.slideId === b.slideId &&
  a.elementId === b.elementId &&
  a.range?.from === b.range?.from &&
  a.range?.to === b.range?.to;

const samePlaces = (
  a: ReadonlyMap<string, DeckCommentAnchorPlace>,
  b: ReadonlyMap<string, DeckCommentAnchorPlace>,
) => a.size === b.size && [...a].every(([id, place]) => samePlace(place, b.get(id)));

interface AnchorStore {
  readonly read: () => ReadonlyMap<string, DeckCommentAnchorPlace>;
  readonly subscribe: (onChange: () => void) => () => void;
}

/** The anchors of `ydoc`, the same map until one of them changes. */
const makeAnchorStore = (ydoc: Y.Doc): AnchorStore => {
  let current = readDeckCommentAnchors(ydoc);
  const refresh = () => {
    const next = readDeckCommentAnchors(ydoc);
    if (samePlaces(current, next)) return false;
    current = next;
    return true;
  };
  return {
    read: () => current,
    subscribe: (onChange) => {
      const onUpdate = () => {
        if (refresh()) onChange();
      };
      ydoc.on("update", onUpdate);
      // A change between the first read and now.
      onUpdate();
      return () => ydoc.off("update", onUpdate);
    },
  };
};

const readNone = () => noAnchors;
const subscribeNone = () => () => {};

export function useDeckCommentAnchors(
  ydoc: Y.Doc | null,
  enabled: boolean,
): ReadonlyMap<string, DeckCommentAnchorPlace> {
  const store = useMemo(
    () => (enabled && ydoc !== null ? makeAnchorStore(ydoc) : null),
    [ydoc, enabled],
  );
  return useSyncExternalStore(store?.subscribe ?? subscribeNone, store?.read ?? readNone);
}
