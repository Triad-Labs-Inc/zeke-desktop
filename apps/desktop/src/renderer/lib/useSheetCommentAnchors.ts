import {
  readWorkbookCommentAnchors,
  type WorkbookCommentAnchorPlace,
} from "@zeke/doc-format/workbookEditing";
import { useMemo, useSyncExternalStore } from "react";
import type * as Y from "yjs";

/**
 * Where each of a Space workbook's comments stands now, by comment id
 * (`readWorkbookCommentAnchors`), read again after every change to the
 * window's copy of the workbook, local or remote. A viewer, or a workbook
 * with no comments (a private one, Studio's), passes `enabled: false`:
 * nothing is read or heard, and the map is always empty.
 */

const noAnchors: ReadonlyMap<string, WorkbookCommentAnchorPlace> = new Map();

const samePlace = (a: WorkbookCommentAnchorPlace, b: WorkbookCommentAnchorPlace | undefined) =>
  b !== undefined && a.sheetId === b.sheetId && a.start === b.start && a.end === b.end;

const samePlaces = (
  a: ReadonlyMap<string, WorkbookCommentAnchorPlace>,
  b: ReadonlyMap<string, WorkbookCommentAnchorPlace>,
) => a.size === b.size && [...a].every(([id, place]) => samePlace(place, b.get(id)));

interface AnchorStore {
  readonly read: () => ReadonlyMap<string, WorkbookCommentAnchorPlace>;
  readonly subscribe: (onChange: () => void) => () => void;
}

/** The anchors of `ydoc`, the same map until one of them changes. */
const makeAnchorStore = (ydoc: Y.Doc): AnchorStore => {
  let current = readWorkbookCommentAnchors(ydoc);
  const refresh = () => {
    const next = readWorkbookCommentAnchors(ydoc);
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

export function useSheetCommentAnchors(
  ydoc: Y.Doc | null,
  enabled: boolean,
): ReadonlyMap<string, WorkbookCommentAnchorPlace> {
  const store = useMemo(
    () => (enabled && ydoc !== null ? makeAnchorStore(ydoc) : null),
    [ydoc, enabled],
  );
  return useSyncExternalStore(store?.subscribe ?? subscribeNone, store?.read ?? readNone);
}
