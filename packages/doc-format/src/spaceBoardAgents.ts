import type { SpaceBoardRunSummary } from "@zeke/shared/studioBoardRuns";
import type { StudioBoardBody } from "@zeke/shared/studioBoards";
import { normalizeDocTitle } from "@zeke/shared/docRules";
import { whiteboardMaxItems } from "@zeke/shared/whiteboard";
import * as Y from "yjs";
import {
  type AgentTitleChange,
  agentTitleConflict,
  isRenamedBy,
  takeBackTitle,
} from "./agentTitle.ts";
import { decodeYDocFromUpdate } from "./docReading.ts";
import { lastIndexWhere } from "./lastIndex.ts";
import {
  applyStudioBoardOps,
  type StudioBoardOpProblem,
  studioBoardItemMark,
} from "./studioBoardOps.ts";
import {
  emptyStudioBoardRunChanges,
  isEmptyStudioBoardRun,
  mergeStudioBoardRunChanges,
  type StudioBoardRunChanges,
  studioBoardRunChangesBetween,
  studioBoardRunDeeds,
  summarizeStudioBoardRunChanges,
  undoStudioBoardRun,
} from "./studioBoardRunChanges.ts";
import { mergeStudioBoard, studioBoardFromYDoc } from "./whiteboardFile.ts";
import { whiteboardRootNames } from "./whiteboardYjsLayout.ts";
import { isYMap, updateOfTransaction } from "./yjsEntries.ts";

/**
 * Agents' changes to a whiteboard in a Space, and taking back what a run did.
 * The operations and their records are a private board's. But others work on
 * this one at once, so what comes of them is written as a small Yjs update
 * that merges with whatever is on its way. Each call has a record of its
 * own, and a run's are joined only when they are shown or taken back.
 */

/** A Space's board: its title, and all of its Yjs document as one update. */
export interface SpaceBoardState {
  readonly title: string;
  readonly update: Uint8Array;
}

export interface SpaceBoardSeen {
  /** `null` while the agent has not read it. */
  readonly title: string | null;
  /** The {@link studioBoardItemMark} of each item it read. */
  readonly items: ReadonlyMap<string, string>;
}

/** What one call changed, as JSON holds it. */
export interface SpaceBoardChanges {
  readonly version: 1;
  readonly title: AgentTitleChange | null;
  /** Its own `title` is always `null`: that of a doc in a Space is not on the board. */
  readonly board: StudioBoardRunChanges;
  /** The id each item an operation named got on the board. */
  readonly ids: Readonly<Record<string, string>>;
  /** The items the agent knows as they were then: those it made, and those it had read and changed. */
  readonly written: ReadonlyArray<{ readonly id: string; readonly mark: string }>;
}

export type SpaceBoardOpsAnswer =
  | {
      readonly ok: true;
      readonly changes: SpaceBoardChanges;
      /** Only what changed on the board; `null` for nothing. */
      readonly change: Uint8Array | null;
      /** The board's Yjs state vector after the change. */
      readonly stateVector: Uint8Array;
    }
  | { readonly ok: false; readonly problems: ReadonlyArray<StudioBoardOpProblem> };

/** Whether a call left the board and its title as they were. */
export const isEmptySpaceBoardChange = ({ board, title }: SpaceBoardChanges): boolean =>
  title === null && isEmptyStudioBoardRun(board);

/** The board a Yjs document holds, for an agent to read. */
export const readSpaceBoard = (update: Uint8Array): StudioBoardBody => {
  const ydoc = decodeYDocFromUpdate(update);
  try {
    return studioBoardFromYDoc(ydoc);
  } finally {
    ydoc.destroy();
  }
};

const boardState = (body: StudioBoardBody) => ({ title: "", body, assets: [] });

/**
 * Applies an agent's operations and title: all of it, or nothing and why.
 * Throws on a document that does not read as a board.
 */
export const applySpaceBoardOps = (
  { title, update }: SpaceBoardState,
  request: { readonly boardOps: ReadonlyArray<unknown>; readonly title?: string | undefined },
  seen: SpaceBoardSeen,
): SpaceBoardOpsAnswer => {
  const problems: Array<StudioBoardOpProblem> = [];
  // A board without a title is no reason to refuse what leaves that be.
  const next = request.title === undefined ? title : normalizeDocTitle(request.title);
  const wrongTitle = (code: StudioBoardOpProblem["code"], message: string) =>
    problems.push({ index: null, op: null, code, message });
  if (request.title !== undefined && (next === null || next === "")) {
    wrongTitle("invalid_payload", "title must have 1 to 200 characters.");
  } else if (request.title !== undefined && next !== null) {
    const conflict = agentTitleConflict(title, next, seen.title, "whiteboard", { isInSpace: true });
    if (conflict !== null) wrongTitle("version_conflict", conflict);
  }

  const ydoc = decodeYDocFromUpdate(update);
  try {
    const before = studioBoardFromYDoc(ydoc);
    const applied =
      request.boardOps.length === 0
        ? ({ ok: true, body: before, ids: {} } as const)
        : applyStudioBoardOps(before, request.boardOps, seen.items, { isInSpace: true });
    if (!applied.ok) problems.push(...applied.problems);
    if (!applied.ok || problems.length > 0 || next === null) return { ok: false, problems };

    const change = updateOfTransaction(ydoc, () => mergeStudioBoard(ydoc, before, applied.body));
    const after = studioBoardFromYDoc(ydoc);
    const board = studioBoardRunChangesBetween(boardState(before), boardState(after));
    const was = new Map(before.items.map((item) => [item.id, item]));
    const changed = new Set(board.items.map(({ id }) => id));
    return {
      ok: true,
      changes: {
        version: 1,
        title: next === title ? null : { before: title, after: next },
        board,
        ids: applied.ids,
        written: after.items.flatMap((item) => {
          if (!changed.has(item.id)) return [];
          const old = was.get(item.id);
          // Something may have changed an item the agent never read as it is, such as a frame's contents.
          const isKnown = old === undefined || seen.items.get(item.id) === studioBoardItemMark(old);
          return isKnown ? [{ id: item.id, mark: studioBoardItemMark(item) }] : [];
        }),
      },
      change,
      stateVector: Y.encodeStateVector(ydoc),
    };
  } finally {
    ydoc.destroy();
  }
};

const joined = (calls: ReadonlyArray<SpaceBoardChanges>): StudioBoardRunChanges =>
  calls.reduce(
    (known, { board }) => mergeStudioBoardRunChanges(known, board),
    emptyStudioBoardRunChanges,
  );

/** An item a run left on the board, and what it did to it. */
export interface SpaceBoardMark {
  readonly id: string;
  readonly kind: "added" | "moved" | "changed";
}

/** What a run's calls changed, all in all. */
export const shownSpaceBoardChanges = (
  calls: ReadonlyArray<SpaceBoardChanges>,
): { readonly summary: SpaceBoardRunSummary; readonly marks: ReadonlyArray<SpaceBoardMark> } => {
  const board = joined(calls);
  return {
    summary: {
      ...summarizeStudioBoardRunChanges(board),
      kind: "whiteboard",
      renamed: isRenamedBy(calls.map(({ title }) => title)),
    },
    marks: studioBoardRunDeeds(board).flatMap(({ id, deed }): ReadonlyArray<SpaceBoardMark> =>
      deed === "deleted" ? [] : [{ id, kind: deed }],
    ),
  };
};

/** A field someone changed after the run's call `at`. */
interface HeldField {
  readonly name: string;
  readonly at: number;
}

export interface SpaceBoardTakenBack {
  /** Only what changed on the board; `null` for nothing. */
  readonly change: Uint8Array | null;
  readonly title: string;
  /** Whether the run had renamed the board, and whether that was taken back. */
  readonly renaming: "restored" | "kept" | null;
  /** How many items are as they were before the run. */
  readonly restored: number;
  /** How many items the run had added are gone again. */
  readonly removed: number;
  /** What stays as someone changed it. */
  readonly kept: ReadonlyArray<SpaceBoardMark & { readonly fields: ReadonlyArray<HeldField> }>;
  /** How many items the run had changed someone deleted. */
  readonly gone: number;
  /** Whether the board would hold more than one may. */
  readonly isTooLarge: boolean;
}

/** The last of `calls` that wrote this field of the item, or at least the item. */
const lastCallOn = (calls: ReadonlyArray<SpaceBoardChanges>, id: string, name: string): number => {
  const stepsOf = ({ board }: SpaceBoardChanges) =>
    board.items.find((item) => item.id === id)?.steps ?? [];
  const at = lastIndexWhere(calls, (call) =>
    stepsOf(call).some((step) => name in step.after || name in step.before),
  );
  return at >= 0 ? at : lastIndexWhere(calls, (call) => stepsOf(call).length > 0);
};

/** The last of `calls` that added the item. */
const callAdding = (calls: ReadonlyArray<SpaceBoardChanges>, id: string): number =>
  lastIndexWhere(calls, ({ board }) =>
    board.items.some((item) => item.id === id && item.steps.some(({ kind }) => kind === "added")),
  );

/**
 * Takes back what a run's `calls` changed, oldest first, wherever nobody
 * changed the same since. An item somebody did stays whole, as it is now.
 * Throws on a document that does not read as a board.
 */
export const takeBackSpaceBoardRun = (
  { title, update }: SpaceBoardState,
  calls: ReadonlyArray<SpaceBoardChanges>,
): SpaceBoardTakenBack => {
  const titles = calls.map((call) => call.title);
  const backTitle = takeBackTitle(title, titles);
  const { marks } = shownSpaceBoardChanges(calls);
  const kindOf = new Map(marks.map(({ id, kind }) => [id, kind]));
  const ydoc = decodeYDocFromUpdate(update);
  try {
    const before = studioBoardFromYDoc(ydoc);
    const { state, items } = undoStudioBoardRun(boardState(before), joined(calls), {
      isWhole: true,
    });
    const count = (outcome: "restored" | "removed" | "gone") =>
      items.filter((each) => each.outcome === outcome).length;
    const size = state.body.items.length;
    return {
      change: updateOfTransaction(ydoc, () => mergeStudioBoard(ydoc, before, state.body)),
      title: backTitle.title,
      renaming: !isRenamedBy(titles) ? null : backTitle.keeps ? "kept" : "restored",
      restored: count("restored"),
      removed: count("removed"),
      kept: items.flatMap(({ id, outcome, held, isSinceAdded }) =>
        outcome === "kept"
          ? [
              {
                id,
                kind: kindOf.get(id) ?? "changed",
                fields: held.map((name) => ({
                  name,
                  at: isSinceAdded ? callAdding(calls, id) : lastCallOn(calls, id, name),
                })),
              },
            ]
          : [],
      ),
      gone: count("gone"),
      isTooLarge: size > whiteboardMaxItems && size > before.items.length,
    };
  } finally {
    ydoc.destroy();
  }
};

/** Who wrote `item`, or in the text it holds, after `since`. */
const writersSince = (
  item: Y.Item | null | undefined,
  since: ReadonlyMap<number, number>,
  into: Set<number>,
): void => {
  if (item === null || item === undefined) return;
  const { client, clock } = item.id;
  if (clock + item.length > (since.get(client) ?? 0)) into.add(client);
  if (!(item.content instanceof Y.ContentType)) return;
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Yjs has no public way to the items of a type
  for (let next = item.content.type._start; next !== null; next = next.right) {
    writersSince(next, since, into);
  }
};

export interface SpaceBoardFieldAsked {
  readonly id: string;
  /** A field of the item, or `null` for all of them but its place in the stack. */
  readonly name: string | null;
  /** The state vector of the board as it was before what is asked about. */
  readonly since: ReadonlyMap<number, number>;
}

/**
 * The copies of the board that wrote each of the fields `asked` for, also
 * where another wrote it again after. Yjs does not say who took a field or an
 * item away, so a set may be empty.
 */
export const readSpaceBoardEditors = (
  update: Uint8Array,
  asked: ReadonlyArray<SpaceBoardFieldAsked>,
): ReadonlyArray<ReadonlySet<number>> => {
  if (asked.length === 0) return [];
  const ydoc = decodeYDocFromUpdate(update);
  try {
    const items = ydoc.getMap<unknown>(whiteboardRootNames.items);
    return asked.map(({ id, name, since }) => {
      const clients = new Set<number>();
      const map = items.get(id);
      if (!isYMap(map)) return clients;
      // oxlint-disable-next-line eslint/no-underscore-dangle -- as above
      for (const [key, item] of map._map) {
        if (item.deleted || (name === null ? key === "order" : key !== name)) continue;
        // To its left are the values it replaced, which someone else may have written.
        for (let each: Y.Item | null = item; each !== null; each = each.left) {
          writersSince(each, since, clients);
        }
      }
      return clients;
    });
  } finally {
    ydoc.destroy();
  }
};
