import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { DocCellsCursor, DocLocalPlace } from "../../docsIpc.ts";
import {
  collaboratorsOf,
  makeCellsCursorSender,
  peopleBySheet,
  type SheetCollaborator,
  type SheetPresencePerson,
  sheetPlaceOf,
} from "./sheetsPresence.ts";
import type { NormalizedSheetRange } from "./studioSheetsGridModel.ts";
import type { DocSessionStore } from "./useDocSession.ts";

const nobody: ReadonlyArray<SheetCollaborator> = [];

/** What the grid draws of the others: frames on the open sheet, dots on every tab. */
export interface SheetsPresenceView {
  readonly onSheet: ReadonlyArray<SheetCollaborator>;
  readonly bySheet: ReadonlyMap<string, ReadonlyArray<SheetPresencePerson>>;
}

/**
 * The grid's side of presence: the others (none in Studio) split by sheet,
 * and this window's place told to `onPlace` as it moves (the cell it types
 * in with what it typed, or its selection; `null` once the grid is gone).
 */
export function useSheetsPresence(
  collaborators: ReadonlyArray<SheetCollaborator> | undefined,
  onPlace: ((place: DocCellsCursor | null) => void) | undefined,
  place: {
    readonly sheetId: string | undefined;
    readonly selection: NormalizedSheetRange;
    readonly editing: { readonly row: number; readonly col: number; readonly draft: string } | null;
  },
): SheetsPresenceView {
  const { sheetId, selection, editing } = place;
  const { startRow, startCol, endRow, endCol } = selection;
  const editRow = editing?.row;
  const editCol = editing?.col;
  const draft = editing?.draft;
  const here = useMemo(
    () =>
      sheetId === undefined
        ? null
        : sheetPlaceOf({
            sheetId,
            selection: { startRow, startCol, endRow, endCol },
            editing:
              editRow === undefined || editCol === undefined || draft === undefined
                ? null
                : { row: editRow, col: editCol, draft },
          }),
    [sheetId, startRow, startCol, endRow, endCol, editRow, editCol, draft],
  );
  useEffect(() => {
    onPlace?.(here);
  }, [onPlace, here]);
  useEffect(() => () => onPlace?.(null), [onPlace]);

  const others = collaborators ?? nobody;
  return useMemo(
    () => ({
      onSheet: others.filter((each) => each.cells.sheetId === sheetId),
      bySheet: peopleBySheet(others),
    }),
    [others, sheetId],
  );
}

/**
 * A Space workbook's presence, from its doc session (`useDocSession`): the
 * others' cells, read from the session's one cursor store, and where this
 * window's place goes, at most ten times a second (`makeCellsCursorSender`).
 * The session and the room keep a viewer's place, or a value typed by
 * someone who may not edit, from the others.
 */
export function useSessionSheetsPresence(store: DocSessionStore) {
  const collaborators = useSyncExternalStore(store.cursors.subscribe, () =>
    collaboratorsOf(store.cursors.get()),
  );
  // Made at the first place for `store`, and disposed when the store
  // changes or the effect is cleaned up: under StrictMode, or once the grid
  // is gone, a place after cleanup starts a fresh sender, whose first send
  // goes at once, never a stray timer.
  const sender = useRef<{
    readonly store: DocSessionStore;
    readonly sender: ReturnType<typeof makeCellsCursorSender>;
  } | null>(null);
  const onPlace = useCallback(
    (cells: DocCellsCursor | null) => {
      if (sender.current?.store !== store) {
        sender.current?.sender.dispose();
        sender.current = {
          store,
          sender: makeCellsCursorSender((each) =>
            store.sendPlace(
              each === null ? null : ({ kind: "cells", cells: each } satisfies DocLocalPlace),
            ),
          ),
        };
      }
      sender.current.sender.place(cells);
    },
    [store],
  );
  useEffect(
    () => () => {
      const current = sender.current?.sender;
      sender.current = null;
      current?.place(null);
      current?.dispose();
    },
    [],
  );
  return { collaborators, onPlace };
}
