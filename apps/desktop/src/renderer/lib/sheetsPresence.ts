import {
  docPresenceColorOf,
  docPresenceName,
  type DocPresenceColor,
} from "@zeke/shared/docPresence";
import {
  docCursorHasPlace,
  docMaxCursorCellIndex,
  docMaxCursorEditingLength,
} from "@zeke/shared/docSyncProtocol";
import type { DocCellsCursor, DocRemoteCursor } from "../../docsIpc.ts";
import type { NormalizedSheetRange } from "./studioSheetsGridModel.ts";

/**
 * Who else is where in a workbook (board D23), plain TypeScript without
 * React: the others' cells as the room relays them, kept in memory only,
 * and this window's own place, sent at most ten times a second.
 */

/** Someone else's place in the workbook: one connection, with its person's colour. */
export interface SheetCollaborator {
  readonly connectionId: string;
  readonly userId: string;
  readonly name: string;
  readonly color: DocPresenceColor;
  readonly cells: DocCellsCursor;
}

/** The others' cells by connection, oldest first; never stored. */
export interface CellsCursorStore {
  readonly get: () => ReadonlyArray<SheetCollaborator>;
  readonly subscribe: (listener: () => void) => () => void;
}

interface WritableCellsCursorStore extends CellsCursorStore {
  /** Keeps `cursor`'s cells, or forgets its connection's when it has none. */
  readonly set: (cursor: DocRemoteCursor) => void;
  /** Forgets every connection not in `connectionIds`. */
  readonly prune: (connectionIds: ReadonlyArray<string>) => void;
  readonly clear: () => void;
}

const nobody: ReadonlyArray<SheetCollaborator> = [];

export const createCellsCursorStore = (): WritableCellsCursorStore => {
  let collaborators = nobody;
  const listeners = new Set<() => void>();
  const publish = (next: ReadonlyArray<SheetCollaborator>) => {
    collaborators = next;
    for (const listener of listeners) {
      listener();
    }
  };
  return {
    get: () => collaborators,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (cursor) => {
      const at = collaborators.findIndex((each) => each.connectionId === cursor.connectionId);
      const cells = docCursorHasPlace(cursor) ? cursor.cells : undefined;
      if (cells === undefined) {
        if (at !== -1) {
          publish(collaborators.filter((_, index) => index !== at));
        }
        return;
      }
      const next: SheetCollaborator = {
        connectionId: cursor.connectionId,
        userId: cursor.userId,
        name: docPresenceName(cursor.name),
        color: docPresenceColorOf(cursor.userId),
        cells,
      };
      publish(
        at === -1
          ? [...collaborators, next]
          : collaborators.map((each, index) => (index === at ? next : each)),
      );
    },
    prune: (connectionIds) => {
      const kept = new Set(connectionIds);
      const next = collaborators.filter((each) => kept.has(each.connectionId));
      if (next.length !== collaborators.length) {
        publish(next);
      }
    },
    clear: () => {
      if (collaborators.length > 0) {
        publish(nobody);
      }
    },
  };
};

/** How often, at most, the window's place goes to main: the room takes about ten a second. */
export const cellsCursorSendMs = 100;

/**
 * Sends the window's place through `send`, at most once every
 * {@link cellsCursorSendMs}: a burst (typing, a drag) sends its first and
 * its last place, and a place equal to the last one sent is not sent again.
 */
export function makeCellsCursorSender(send: (cells: DocCellsCursor | null) => void) {
  let lastKey: string | undefined;
  let lastAt = Number.NEGATIVE_INFINITY;
  let waiting: { readonly cells: DocCellsCursor | null } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    timer = undefined;
    if (waiting === undefined) {
      return;
    }
    const { cells } = waiting;
    waiting = undefined;
    const key = JSON.stringify(cells);
    if (key === lastKey) {
      return;
    }
    lastKey = key;
    lastAt = Date.now();
    send(cells);
  };
  return {
    place: (cells: DocCellsCursor | null) => {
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

/** The frames of `collaborators` (all on this sheet) that cover the cell at `row`, `col`. */
export function cellPresenceOf(
  collaborators: ReadonlyArray<SheetCollaborator>,
  row: number,
  col: number,
): ReadonlyArray<CellPresenceMark> {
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
