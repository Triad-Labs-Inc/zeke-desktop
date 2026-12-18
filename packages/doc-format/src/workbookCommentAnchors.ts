import { formatA1Ref, isSafeSheetId, parseA1Ref } from "@zeke/shared/studioSheets";
import * as Y from "yjs";
import { updateOfTransaction } from "./yjsEntries.ts";
import {
  isWorkbookSheetMapName,
  isWorkbookSheetRootName,
  workbookRootNames,
} from "./workbookYjsLayout.ts";
import { readLiveSheetIds } from "./workbookYjsRead.ts";

/**
 * Where a Space workbook's comments stand. A comment's text, author,
 * quote, replies and mentions live in Postgres only; the workbook's Yjs
 * document holds just its anchor, in the `commentAnchors` root map
 * (`workbookRootNames.commentAnchors`), keyed by the comment's id: the
 * sheet, by id, and one cell (`start`) or the range from its top-left
 * (`start`) to its bottom-right (`end`), in canonical A1.
 *
 * The map is not one of `workbookRootTypes`, so an editor's undo never
 * takes an anchor away, and no workbook reader, writer or export touches
 * it. The doc room writes an anchor for the commenter
 * (`applyWorkbookCommentAnchorToYDoc`), who may not send edits of their own.
 *
 * An anchor is read against the workbook as it is now
 * ({@link readWorkbookCommentAnchors}): renaming its sheet keeps it, as the
 * sheet keeps its id; one whose sheet was deleted is left out, and its
 * comment stays listed without one. Cells are keyed by address and nothing
 * moves them, so a cell's anchor never moves either.
 */

/** The root map of a workbook's comment anchors. */
const workbookCommentAnchorsRootName = workbookRootNames.commentAnchors;

/** The longest comment id an anchor is kept under (a UUID is 36 characters). */
const commentIdMaxLength = 64;

/** Where a comment is to stand, as the room is asked to anchor it: either corner first. */
export interface WorkbookCommentAnchorCells {
  readonly sheetId: string;
  /** A cell's canonical A1 address (`B3`). */
  readonly start: string;
  /** The range's other corner, in canonical A1; none for one cell. */
  readonly end?: string;
}

/** Where a comment stands in the workbook as it reads now. */
export interface WorkbookCommentAnchorPlace {
  readonly sheetId: string;
  /** The cell, or the range's top-left cell, in canonical A1. */
  readonly start: string;
  /** The range's bottom-right cell, in canonical A1; `null` for one cell. */
  readonly end: string | null;
}

const isCommentId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= commentIdMaxLength;

/** The cell `address` names, when it is canonical A1 within Studio Sheets' grid. */
const cellAt = (address: unknown) => {
  if (typeof address !== "string") return null;
  const parsed = parseA1Ref(address);
  return parsed === null || parsed.canonical !== address ? null : parsed;
};

/**
 * `anchor`'s cells with the range's top-left first and bottom-right last,
 * and no `end` for one cell; `null` when the sheet id is not one a
 * workbook may hold or an address is not canonical A1 within the grid.
 */
const normalizedCells = (sheetId: unknown, start: unknown, end: unknown) => {
  if (!isSafeSheetId(sheetId)) return null;
  const from = cellAt(start);
  const to = end === undefined || end === null ? from : cellAt(end);
  if (from === null || to === null) return null;
  const topLeft = formatA1Ref(Math.min(from.row, to.row), Math.min(from.col, to.col));
  const bottomRight = formatA1Ref(Math.max(from.row, to.row), Math.max(from.col, to.col));
  return {
    sheetId,
    start: topLeft,
    end: topLeft === bottomRight ? null : bottomRight,
  } satisfies WorkbookCommentAnchorPlace;
};

/** Whether `sheetId` is a sheet the workbook shows now: listed in its order and not deleted. */
const isLiveSheet = (ydoc: Y.Doc, sheetId: string) => readLiveSheetIds(ydoc).includes(sheetId);

/**
 * The anchor to ask the room for, for a new comment on `target` in the
 * workbook as it reads now (top-left first, no `end` for one cell), or
 * `null` when the sheet id or an address is not one a workbook may hold,
 * or the sheet is not in the workbook. Reads `ydoc`, never writes it.
 */
export const workbookCommentAnchorFor = (
  ydoc: Y.Doc,
  target: WorkbookCommentAnchorCells,
): WorkbookCommentAnchorCells | null => {
  const cells = normalizedCells(target.sheetId, target.start, target.end);
  if (cells === null || !isLiveSheet(ydoc, cells.sheetId)) return null;
  return {
    sheetId: cells.sheetId,
    start: cells.start,
    ...(cells.end === null ? {} : { end: cells.end }),
  };
};

/**
 * Anchors the comment `commentId` at `anchor`, in one transaction that
 * writes only its entry of the `commentAnchors` map, and returns just the
 * update that made (what the room stores and relays). The entry is built
 * from the checked fields alone, a range with its top-left first. `null`,
 * with the workbook untouched, when the comment id, sheet id or an
 * address is not one a workbook may hold, the sheet is not in the
 * workbook now, or the comment already has an anchor.
 */
export const applyWorkbookCommentAnchorToYDoc = (
  ydoc: Y.Doc,
  anchor: WorkbookCommentAnchorCells,
  commentId: string,
): Uint8Array | null => {
  if (!isCommentId(commentId)) return null;
  const cells = normalizedCells(anchor.sheetId, anchor.start, anchor.end);
  if (cells === null || !isLiveSheet(ydoc, cells.sheetId)) return null;
  if (
    ydoc.share.has(workbookCommentAnchorsRootName) &&
    ydoc.getMap<unknown>(workbookCommentAnchorsRootName).has(commentId)
  ) {
    return null;
  }
  const entry = {
    sheetId: cells.sheetId,
    start: cells.start,
    ...(cells.end === null ? {} : { end: cells.end }),
  };
  return updateOfTransaction(ydoc, () =>
    ydoc.getMap<unknown>(workbookCommentAnchorsRootName).set(commentId, entry),
  );
};

/**
 * Every comment anchor `ydoc` holds that still stands in the workbook as
 * it is now, by comment id. One whose sheet was deleted, or that is not a
 * cell or range a workbook may hold, is left out: its comment is listed
 * without an anchor. Reads `ydoc`, never writes it.
 */
export const readWorkbookCommentAnchors = (
  ydoc: Y.Doc,
): ReadonlyMap<string, WorkbookCommentAnchorPlace> => {
  const places = new Map<string, WorkbookCommentAnchorPlace>();
  if (!ydoc.share.has(workbookCommentAnchorsRootName)) return places;
  const live = new Set(readLiveSheetIds(ydoc));
  const anchors = ydoc.getMap<unknown>(workbookCommentAnchorsRootName);
  for (const [commentId, value] of anchors.entries()) {
    if (typeof value !== "object" || value === null) continue;
    const cells = normalizedCells(
      Reflect.get(value, "sheetId"),
      Reflect.get(value, "start"),
      Reflect.get(value, "end"),
    );
    if (cells === null || !live.has(cells.sheetId)) continue;
    places.set(commentId, cells);
  }
  return places;
};

/** A Yjs type, as far as finding its root goes. */
interface NestedType {
  readonly parent: NestedType | null;
}

/** The root type `type` belongs to. */
const rootOf = (type: NestedType): NestedType => {
  let at = type;
  for (let parent = at.parent; parent !== null; parent = at.parent) at = parent;
  return at;
};

/**
 * Whether `transaction` can have changed what {@link readWorkbookCommentAnchors}
 * answers: it touched the anchors, the sheet order or a sheet's own map
 * (where a deleted sheet is marked). A cell edit touches none of them.
 */
export const workbookCommentAnchorsChangedBy = (transaction: Y.Transaction): boolean => {
  if (transaction.changed.size === 0) return false;
  const roots = new Set<NestedType>();
  for (const type of transaction.changed.keys()) roots.add(rootOf(type));
  for (const [name, type] of transaction.doc.share) {
    if (!roots.has(type)) continue;
    if (
      name === workbookCommentAnchorsRootName ||
      name === workbookRootNames.sheetOrder ||
      isWorkbookSheetMapName(name)
    ) {
      return true;
    }
  }
  return false;
};

/** A copy of `value` to put in another document: a Yjs type cloned, any other value as it is. */
const copyOf = (value: unknown): unknown =>
  value instanceof Y.AbstractType ? value.clone() : value;

type WorkbookRootName = (typeof workbookRootNames)[keyof typeof workbookRootNames];

/**
 * How the stripper handles each named root: copied as a map or an array, or
 * left out. Exhaustive, so a new root in `workbookRootNames` fails to compile
 * until it says which.
 */
const workbookRootKinds: Readonly<Record<WorkbookRootName, "map" | "array" | "strip">> = {
  [workbookRootNames.meta]: "map",
  [workbookRootNames.sheetOrder]: "array",
  [workbookRootNames.charts]: "map",
  [workbookRootNames.chartOrder]: "array",
  [workbookRootNames.namedRanges]: "map",
  [workbookRootNames.commentAnchors]: "strip",
};

const isWorkbookRootName = (name: string): name is WorkbookRootName =>
  Object.hasOwn(workbookRootKinds, name);

/** How the stripper handles the root `name`: sheet roots are maps; `undefined` for a root the layout does not write. */
const workbookRootKindOf = (name: string): "map" | "array" | "strip" | undefined =>
  isWorkbookRootName(name)
    ? workbookRootKinds[name]
    : isWorkbookSheetRootName(name)
      ? "map"
      : undefined;

/**
 * A workbook's whole state with no comment anchor, for a copy (a kept
 * version opened as a new workbook, a seeded create, edits saved as a new
 * private workbook): the copy has none of the original's comments. Every
 * sheet (a deleted one's marker too), cell entry (one of a property this
 * code does not know too), chart, named range and format marker is kept.
 *
 * Deleting a Y.Map entry still leaves its key (the comment's id) in the
 * encoded state, so a state that holds the `commentAnchors` map at all is
 * rebuilt in a fresh `Y.Doc` from the workbook's own roots; one that never
 * held it is answered as it is. Answers the whole state
 * (`Y.encodeStateAsUpdate`); throws on bytes a `Y.Doc` cannot apply, that
 * are not a whole state, or that hold a root the workbook layout does not
 * write.
 */
export const stripWorkbookCommentAnchorsFromYjsUpdate = (update: Uint8Array): Uint8Array => {
  const source = new Y.Doc();
  try {
    Y.applyUpdate(source, update);
    // An anchor waiting on what it builds on is not in `share` yet, so an
    // incomplete update is refused before the check for anchors.
    if (source.store.pendingStructs !== null || source.store.pendingDs !== null) {
      throw new Error("Not a whole workbook state.");
    }
    if (!source.share.has(workbookCommentAnchorsRootName)) return update;
    const names = [...source.share.keys()];
    const kinds = names.map((name) => {
      const kind = workbookRootKindOf(name);
      if (kind === undefined) throw new Error("Not a workbook state.");
      return { name, kind };
    });
    const target = new Y.Doc();
    try {
      target.transact(() => {
        for (const { name, kind } of kinds) {
          if (kind === "strip") continue;
          if (kind === "array") {
            const items = source.getArray<unknown>(name).toArray();
            target.getArray<unknown>(name).insert(0, items.map(copyOf));
            continue;
          }
          const to = target.getMap<unknown>(name);
          for (const [key, value] of source.getMap<unknown>(name).entries()) {
            to.set(key, copyOf(value));
          }
        }
      });
      return Y.encodeStateAsUpdate(target);
    } finally {
      target.destroy();
    }
  } finally {
    source.destroy();
  }
};
