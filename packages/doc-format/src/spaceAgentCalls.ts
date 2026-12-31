import { normalizeDocTitle } from "@zeke/shared/docRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import * as Y from "yjs";
import { agentTitleConflict } from "./agentTitle.ts";
import type { Editors, OrderChange } from "./spaceRunSteps.ts";
import { idsMovedBetween } from "./yjsIdOrder.ts";

/** What agents' calls on a Space's deck and on its workbook have in common, and Undos of them. */

/** A Space's deck or workbook: its title, and all of its Yjs document as one update. */
export interface SpaceDocState {
  readonly title: string;
  readonly update: Uint8Array;
}

/** What an agent last read. */
export interface SpaceDocSeen {
  /** `null` while the agent has not read it. */
  readonly title: string | null;
  /** The mark of each part it read. */
  readonly parts: ReadonlyMap<string, string>;
  readonly isVersioned?: SeenByVersions;
}

/**
 * Whether an outside agent told what it read, by versions (`spaceVersions.ts`). It can make those
 * up, and nobody else keeps what it read, so all an operation goes by must be as it is now. Of
 * Studio's agents some of that only has to have been read.
 */
export type SeenByVersions = boolean | undefined;

export interface SpaceOpProblem {
  /** Which operation, counted from 0; `null` for the call or the doc as a whole. */
  readonly index: number | null;
  readonly op: string | null;
  readonly code: "invalid_payload" | "limit_exceeded" | "not_found" | "version_conflict";
  readonly message: string;
  /** The parts it is about that the agent had read, and that changed or went since. */
  readonly changedIds?: ReadonlyArray<string>;
}

/** What one call did, or why it did nothing. */
export type SpaceOpsAnswer<Changes> =
  | {
      readonly ok: true;
      readonly changes: Changes;
      /** Only what changed; `null` for nothing. */
      readonly change: Uint8Array | null;
      /** The document's Yjs state vector after the change. */
      readonly stateVector: Uint8Array;
    }
  | { readonly ok: false; readonly problems: ReadonlyArray<SpaceOpProblem> };

/** Kept free for people, as on a whiteboard. */
const capacityBytes = docMaxEncodedBytes - 30_000;

/** The title a call asks for, or the one there is, and why it may not be. */
export const nextTitle = (
  title: string,
  asked: string | undefined,
  seen: string | null,
  what: string,
): { readonly next: string; readonly problem: SpaceOpProblem | null } => {
  // A doc without a title is no reason to refuse what leaves that be.
  if (asked === undefined) return { next: title, problem: null };
  const problem = (code: SpaceOpProblem["code"], message: string) => ({
    next: title,
    problem: { index: null, op: null, code, message },
  });
  const next = normalizeDocTitle(asked);
  if (next === null || next === "") {
    return problem("invalid_payload", "title must have 1 to 200 characters.");
  }
  const conflict = agentTitleConflict(title, next, seen, what, { isInSpace: true });
  return conflict === null ? { next, problem: null } : problem("version_conflict", conflict);
};

/** Whether a change made the document grow past what leaves people room to go on. */
export const isOverCapacity = (ydoc: Y.Doc, was: Uint8Array): boolean => {
  const { byteLength } = Y.encodeStateAsUpdate(ydoc);
  return byteLength > capacityBytes && byteLength > was.byteLength;
};

export const fullProblem = (what: string): SpaceOpProblem => ({
  index: null,
  op: null,
  code: "limit_exceeded",
  message: `The ${what} has no room for this. Delete something first, or send less.`,
});

/** A call of a run that is to be taken back. */
export interface SpaceCallMade<Changes> {
  readonly changes: Changes;
  /** The document's state vector right after it; `null` where nobody knows it any more. */
  readonly stateVector: ReadonlyMap<number, number> | null;
}

/** What an Undo made of a deck or a workbook. */
export interface SpaceTakenBack<Mark> {
  /** Only what changed; `null` for nothing. */
  readonly change: Uint8Array | null;
  readonly title: string;
  /** Whether the run had renamed the doc, and whether that was taken back. */
  readonly renaming: "restored" | "kept" | null;
  /** How many slides, cells and so on are as they were before the run. */
  readonly restored: number;
  /** How many the run had added are gone again. */
  readonly removed: number;
  /** How many hold something someone changed since, which stays. */
  readonly kept: number;
  /** Whose edits those were, one for each thing kept; `null` where that cannot be known. */
  readonly editors: ReadonlyArray<Editors>;
  /** Where what stays is. */
  readonly marks: ReadonlyArray<Mark>;
  /** How many the run had changed someone deleted. */
  readonly gone: number;
  /** Of those kept, how many `marks` has no place for, as a workbook's named range, or a chart someone deleted. */
  readonly unshown?: number;
  /** Whether the document would hold more than one may. */
  readonly isTooLarge: boolean;
}

/** `list` by a key of each. */
export const groupedBy = <Each>(list: ReadonlyArray<Each>, keyOf: (each: Each) => string) => {
  const groups = new Map<string, Array<Each>>();
  for (const each of list) {
    const key = keyOf(each);
    const known = groups.get(key);
    if (known === undefined) groups.set(key, [each]);
    else known.push(each);
  }
  return groups;
};

/** The ids a run's calls moved, all in all, among those in the last of its orders. */
export const movedBy = (orders: ReadonlyArray<OrderChange | null>): ReadonlySet<string> => {
  const known = orders.filter((order) => order !== null);
  const [first, last] = [known[0], known.at(-1)];
  if (first === undefined || last === undefined) return new Set();
  const each = new Set(known.flatMap(({ before, after }) => [...idsMovedBetween(before, after)]));
  const net = idsMovedBetween(first.before, last.after);
  const both = [...each].filter((id) => net.has(id));
  return new Set(both.length > 0 || net.size === 0 ? both : each);
};
