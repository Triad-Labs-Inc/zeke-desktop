import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { DocCellsCursor } from "../../docsIpc.ts";
import {
  type CellsCursorStore,
  makeCellsCursorSender,
  peopleBySheet,
  type SheetCollaborator,
  type SheetPresencePerson,
  sheetPlaceOf,
} from "./sheetsPresence.ts";
import type { NormalizedSheetRange } from "./studioSheetsGridModel.ts";

/** Other people in a workbook, and where this person's place goes (`useDocSession`'s store). */
export interface StudioSheetsPresence {
  readonly cells: CellsCursorStore;
  readonly sendCells: (cells: DocCellsCursor | null) => void;
}

const nobody: ReadonlyArray<SheetCollaborator> = [];

const nobodyHere: CellsCursorStore = {
  get: () => nobody,
  subscribe: () => () => {},
};

/** What the grid draws of the others: frames on the open sheet, dots on every tab. */
export interface SheetsPresenceView {
  readonly onSheet: ReadonlyArray<SheetCollaborator>;
  readonly bySheet: ReadonlyMap<string, ReadonlyArray<SheetPresencePerson>>;
}

/**
 * The others in the workbook (none without `presence`, as in Studio), and
 * this window's place sent to them as it moves: the cell it types in with
 * what it typed, or its selection; nothing once the grid is gone. A
 * viewer's place is never sent: the room would not show it anyway.
 */
export function useSheetsPresence(
  presence: StudioSheetsPresence | undefined,
  place: {
    readonly sheetId: string | undefined;
    readonly selection: NormalizedSheetRange;
    readonly editing: { readonly row: number; readonly col: number; readonly draft: string } | null;
    readonly sends: boolean;
  },
): SheetsPresenceView {
  const store = presence?.cells ?? nobodyHere;
  const collaborators = useSyncExternalStore(store.subscribe, store.get);
  const { sheetId, selection, editing, sends } = place;
  const { startRow, startCol, endRow, endCol } = selection;
  const editRow = editing?.row;
  const editCol = editing?.col;
  const draft = editing?.draft;
  const here = useMemo(
    () =>
      !sends || sheetId === undefined
        ? null
        : sheetPlaceOf({
            sheetId,
            selection: { startRow, startCol, endRow, endCol },
            editing:
              editRow === undefined || editCol === undefined || draft === undefined
                ? null
                : { row: editRow, col: editCol, draft },
          }),
    [sends, sheetId, startRow, startCol, endRow, endCol, editRow, editCol, draft],
  );

  // The latest place, for a sender made after it moved; then the sender.
  const latest = useRef<DocCellsCursor | null>(null);
  const sender = useRef<ReturnType<typeof makeCellsCursorSender> | undefined>(undefined);
  useEffect(() => {
    latest.current = here;
    sender.current?.place(here);
  }, [here]);
  const send = presence?.sendCells;
  useEffect(() => {
    if (send === undefined) {
      return undefined;
    }
    const made = makeCellsCursorSender(send);
    sender.current = made;
    made.place(latest.current);
    return () => {
      made.place(null);
      made.dispose();
      if (sender.current === made) {
        sender.current = undefined;
      }
    };
  }, [send]);

  return useMemo(
    () => ({
      onSheet: collaborators.filter((each) => each.cells.sheetId === sheetId),
      bySheet: peopleBySheet(collaborators),
    }),
    [collaborators, sheetId],
  );
}
