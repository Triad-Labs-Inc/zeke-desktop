import {
  docPresenceColorOf,
  docPresenceName,
  type DocPresenceColor,
} from "@zeke/shared/docPresence";
import { docMaxCursorCellIndex, docMaxCursorEditingLength } from "@zeke/shared/docSyncProtocol";
import type { DocCellsCursor, DocRemoteCursor } from "../../docsIpc.ts";
import type { NormalizedSheetRange } from "./studioSheetsGridModel.ts";

/**
 * Who else is where in a workbook (board D23), plain TypeScript without
 * React: the others' cells as the room relays them (the open doc's cursor
 * store, kept in memory only), and this window's own place, sent at most
 * ten times a second.
 */

/** Someone else's place in the workbook: one connection, with its person's colour. */
export interface SheetCollaborator {
  readonly connectionId: string;
  readonly userId: string;
  readonly name: string;
  readonly color: DocPresenceColor;
  readonly cells: DocCellsCursor;
}

const collaboratorsByCursors = new WeakMap<
  ReadonlyMap<string, DocRemoteCursor>,
  ReadonlyArray<SheetCollaborator>
>();

/**
 * The others with cells in a workbook, oldest first, from the open doc's
 * cursors by connection; the same array for the same map, so a store's
 * reader renders only when the cursors change.
 */
export function collaboratorsOf(
  cursors: ReadonlyMap<string, DocRemoteCursor>,
): ReadonlyArray<SheetCollaborator> {
  const known = collaboratorsByCursors.get(cursors);
  if (known !== undefined) {
    return known;
  }
  const collaborators: Array<SheetCollaborator> = [];
  for (const cursor of cursors.values()) {
    if (cursor.cells !== undefined) {
      collaborators.push({
        connectionId: cursor.connectionId,
        userId: cursor.userId,
        name: docPresenceName(cursor.name),
        color: docPresenceColorOf(cursor.userId),
        cells: cursor.cells,
      });
    }
  }
  collaboratorsByCursors.set(cursors, collaborators);
  return collaborators;
}

/** How often, at most, the window's place goes to main: the room takes about ten a second. */
export const cellsCursorSendMs = 100;

const samePlace = (a: DocCellsCursor | null, b: DocCellsCursor | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.sheetId === b.sheetId &&
    a.startRow === b.startRow &&
    a.startCol === b.startCol &&
    a.endRow === b.endRow &&
    a.endCol === b.endCol &&
    a.editing === b.editing);

/**
 * Sends the window's place through `send`, at most once every
 * {@link cellsCursorSendMs}: a burst (typing, a drag) sends its first and
 * its last place, and a place equal to the last one sent is not sent again.
 */
export function makeCellsCursorSender(send: (cells: DocCellsCursor | null) => void) {
  let last: { readonly cells: DocCellsCursor | null } | undefined;
  let lastAt = Number.NEGATIVE_INFINITY;
  let waiting: { readonly cells: DocCellsCursor | null } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const flush = () => {
    timer = undefined;
    if (waiting === undefined) {
      return;
    }
    const { cells } = waiting;
    waiting = undefined;
    if (last !== undefined && samePlace(last.cells, cells)) {
      return;
    }
    last = { cells };
    lastAt = Date.now();
    send(cells);
  };
  return {
    place: (cells: DocCellsCursor | null) => {
      if (disposed) {
        return;
      }
      waiting = { cells };
      if (timer !== undefined) {
        return;
      }
      const wait = lastAt + cellsCursorSendMs - Date.now();
      if (wait <= 0) {
        flush();
      } else {
        timer = setTimeout(flush, wait);
      }
    },
    /** Sends what is waiting now, then nothing more. */
    dispose: () => {
      clearTimeout(timer);
      flush();
      disposed = true;
    },
  };
}

const cellIndex = (value: number) => Math.min(docMaxCursorCellIndex, Math.max(1, value));

/**
 * The window's place in sheet `sheetId`: the cell it types in (with what it
 * typed so far, cut to what a frame carries), or else its selection.
 */
export function sheetPlaceOf(input: {
  readonly sheetId: string;
  readonly selection: NormalizedSheetRange;
  readonly editing: {
    readonly row: number;
    readonly col: number;
    readonly draft: string;
  } | null;
}): DocCellsCursor {
  const { sheetId, selection, editing } = input;
  if (editing !== null) {
    const row = cellIndex(editing.row);
    const col = cellIndex(editing.col);
    return {
      sheetId,
      startRow: row,
      startCol: col,
      endRow: row,
      endCol: col,
      editing: editing.draft.slice(0, docMaxCursorEditingLength),
    };
  }
  return {
    sheetId,
    startRow: cellIndex(selection.startRow),
    startCol: cellIndex(selection.startCol),
    endRow: cellIndex(selection.endRow),
    endCol: cellIndex(selection.endCol),
    editing: null,
  };
}

/** One person on a sheet, for its tab's dot. */
export interface SheetPresencePerson {
  readonly userId: string;
  readonly name: string;
  readonly color: DocPresenceColor;
}

/** Who is on each sheet, by sheet id: each person once, in the order they came. */
export function peopleBySheet(
  collaborators: ReadonlyArray<SheetCollaborator>,
): ReadonlyMap<string, ReadonlyArray<SheetPresencePerson>> {
  const bySheet = new Map<string, Array<SheetPresencePerson>>();
  for (const each of collaborators) {
    const people = bySheet.get(each.cells.sheetId) ?? [];
    if (!people.some((person) => person.userId === each.userId)) {
      people.push({ userId: each.userId, name: each.name, color: each.color });
    }
    bySheet.set(each.cells.sheetId, people);
  }
  return bySheet;
}

/** How one collaborator's frame touches one cell. */
export interface CellPresenceMark {
  readonly collaborator: SheetCollaborator;
  readonly top: boolean;
  readonly right: boolean;
  readonly bottom: boolean;
  readonly left: boolean;
  /** The frame's top right cell carries the name tag. */
  readonly tag: boolean;
  /** What they are typing here, or `null`. */
  readonly typing: string | null;
}

const noCellPresence: ReadonlyArray<CellPresenceMark> = [];

/** The frames of `collaborators` (all on this sheet) that cover the cell at `row`, `col`. */
export function cellPresenceOf(
  collaborators: ReadonlyArray<SheetCollaborator>,
  row: number,
  col: number,
): ReadonlyArray<CellPresenceMark> {
  if (collaborators.length === 0) {
    return noCellPresence;
  }
  const marks: Array<CellPresenceMark> = [];
  for (const collaborator of collaborators) {
    const { startRow, startCol, endRow, endCol, editing } = collaborator.cells;
    if (row < startRow || row > endRow || col < startCol || col > endCol) {
      continue;
    }
    marks.push({
      collaborator,
      top: row === startRow,
      right: col === endCol,
      bottom: row === endRow,
      left: col === startCol,
      tag: row === startRow && col === endCol,
      typing: editing !== null && row === startRow && col === startCol ? editing : null,
    });
  }
  return marks;
}

/** The first collaborator whose frame spans column `col`, for its header's tint. */
export function columnPresenceOf(
  collaborators: ReadonlyArray<SheetCollaborator>,
  col: number,
): SheetCollaborator | undefined {
  return collaborators.find((each) => col >= each.cells.startCol && col <= each.cells.endCol);
}
