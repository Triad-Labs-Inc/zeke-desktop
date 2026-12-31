import type {
  SeenByVersions,
  SpaceCallMade,
  SpaceDocState,
  SpaceOpsAnswer,
  SpaceTakenBack,
} from "@zeke/doc-format/spaceAgentCalls";
import {
  applySpaceDeckOps,
  isEmptySpaceDeckChange,
  readSpaceDeckEditors,
  type SpaceDeckChanges,
  type SpaceDeckMark,
  takeBackSpaceDeckRun,
} from "@zeke/doc-format/spaceDeckAgents";
import type { SpaceAgentCopies } from "@zeke/doc-format/spaceRunSteps";
import {
  applySpaceWorkbookOps,
  isEmptySpaceWorkbookChange,
  readSpaceWorkbookEditors,
  type SpaceWorkbookChanges,
  type SpaceWorkbookMark,
  takeBackSpaceWorkbookRun,
  workbookPart,
} from "@zeke/doc-format/spaceWorkbookAgents";
import {
  applySpaceBoardOps,
  isEmptySpaceBoardChange,
  readSpaceBoardEditors,
  type SpaceBoardChanges,
  type SpaceBoardMark,
  takeBackSpaceBoardRun,
} from "@zeke/doc-format/studioBoardAgents";
import {
  applyStudioDocOps,
  readDocBlockEditors,
  readDocStateVector,
  renameStudioDocChanges,
  type StudioDocBlock,
  type StudioDocChanges,
  type StudioDocKeptChange,
  type StudioDocOpsAnswer,
  type StudioDocPlace,
  takeBackStudioDocRun,
} from "@zeke/doc-format/studioDocAgents";
import type { DocAgentEditRefused, DocAgentOp } from "@zeke/shared/Server";
import type { DocAgentUndoCounts } from "@zeke/shared/docAgentRunWords";
import type { DocKind } from "@zeke/shared/docRules";
import type { StudioDocBlockNoun, StudioDocMark } from "@zeke/shared/studioDocRuns";
import * as Y from "yjs";

/**
 * What an agent's operations and an Undo do to a doc's Yjs state, by the
 * kind of doc. Everything else about them is the same for every kind, and
 * the room's (`docRoomAgentRuns.ts`). A function here throws on a state
 * that does not read as its kind.
 */

interface Seen {
  readonly title: string | null;
  readonly stateVector: Uint8Array | null;
  readonly isVersioned?: SeenByVersions;
}

/** An agent's operations on a prose doc. */
interface ProseAsked {
  readonly ops: ReadonlyArray<DocAgentOp>;
  readonly seen: Seen & {
    readonly blocks: ReadonlyArray<{ readonly id: string; readonly mark: string }>;
  };
}

/** An agent's operations on a whiteboard, its new title, or both. */
interface BoardAsked {
  readonly boardOps: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly title?: string | undefined;
  readonly seen: Seen & {
    readonly items: ReadonlyArray<{ readonly id: string; readonly mark: string }>;
  };
}

interface PartsAsked {
  readonly title?: string | undefined;
  readonly seen: Seen & {
    readonly parts: ReadonlyArray<{ readonly id: string; readonly mark: string }>;
  };
}

type PlainOps = ReadonlyArray<Readonly<Record<string, unknown>>>;

/** An agent's operations on a deck, its new title, or both; and the same of a workbook. */
type DeckAsked = PartsAsked & { readonly slideOps: PlainOps };
type WorkbookAsked = PartsAsked & { readonly sheetOps: PlainOps };

export type AgentAsked = ProseAsked | BoardAsked | DeckAsked | WorkbookAsked;

/** What one call changed, as Postgres keeps it: a prose doc's, a whiteboard's, and so on. */
export type AgentChanges =
  StudioDocChanges | SpaceBoardChanges | SpaceDeckChanges | SpaceWorkbookChanges;

export const isBoardChanges = (changes: AgentChanges): changes is SpaceBoardChanges =>
  "board" in changes;
export const isDeckChanges = (changes: AgentChanges): changes is SpaceDeckChanges =>
  "deck" in changes;
export const isWorkbookChanges = (changes: AgentChanges): changes is SpaceWorkbookChanges =>
  "workbook" in changes;
export const isProseChanges = (changes: AgentChanges): changes is StudioDocChanges =>
  "blocks" in changes;

/** What a call made of the doc: JSON, kept until Postgres has it. */
export interface AgentCallBody {
  readonly changes: AgentChanges;
  /** Of a prose doc only. */
  readonly leftOut?: Extract<StudioDocOpsAnswer, { ok: true }>["leftOut"];
  readonly lostComments?: number;
}

/** The copies of the doc, by the ids Yjs gives them, that changed something. */
type Copies = Iterable<number>;

export type AgentApplied =
  | {
      readonly kind: "applied";
      readonly body: AgentCallBody;
      /** `null` when only the title is another. */
      readonly change: Uint8Array | null;
      /** The doc's Yjs state vector after the change. */
      readonly stateVector: Uint8Array;
    }
  /** The doc read like this already. */
  | { readonly kind: "unchanged" }
  | {
      readonly kind: "refused";
      readonly problems: DocAgentEditRefused["problems"];
      readonly blocks: ReadonlyArray<StudioDocBlock>;
      /** Who changed what the problems are about since the agent read it. */
      readonly changedBy: Copies;
    };

interface DocNow {
  readonly title: string;
  readonly update: Uint8Array;
}

const vectorOf = (bytes: Uint8Array | null | undefined) =>
  bytes === null || bytes === undefined ? null : readDocStateVector(bytes);

const marksById = (marks: ReadonlyArray<{ readonly id: string; readonly mark: string }>) =>
  new Map(marks.map(({ id, mark }) => [id, mark]));

const applyToProse = (doc: DocNow, { ops, seen }: ProseAsked): AgentApplied => {
  const answer = applyStudioDocOps(
    doc,
    ops,
    { title: seen.title, blocks: marksById(seen.blocks) },
    { isInSpace: true, isVersioned: seen.isVersioned },
  );
  if (!answer.ok) {
    const { problems, blocks } = answer;
    const since = vectorOf(seen.stateVector);
    const isChanged = problems.some(({ code }) => code === "version_conflict");
    const editors =
      since === null || !isChanged
        ? new Map<string, ReadonlySet<number>>()
        : readDocBlockEditors(doc.update, new Map(blocks.map(({ id }) => [id, since])));
    return {
      kind: "refused",
      problems,
      blocks,
      changedBy: [...editors.values()].flatMap((copies) => [...copies]),
    };
  }
  const { changes } = answer;
  if (changes.blocks.length === 0 && changes.title === null) return { kind: "unchanged" };
  return {
    kind: "applied",
    body: { changes, leftOut: answer.leftOut, lostComments: answer.lostCommentIds.length },
    change: changes.blocks.length === 0 ? null : answer.change,
    stateVector: Y.encodeStateVectorFromUpdate(answer.doc.update),
  };
};

const applyToBoard = (doc: DocNow, { boardOps, title, seen }: BoardAsked): AgentApplied => {
  const answer = applySpaceBoardOps(
    doc,
    { boardOps, title },
    { title: seen.title, items: marksById(seen.items), isVersioned: seen.isVersioned },
  );
  if (!answer.ok) {
    const since = vectorOf(seen.stateVector);
    const changedIds = new Set(answer.problems.flatMap((problem) => problem.changedIds ?? []));
    const editors =
      since === null
        ? []
        : readSpaceBoardEditors(
            doc.update,
            [...changedIds].map((id) => ({ id, name: null, since })),
          );
    return {
      kind: "refused",
      problems: answer.problems,
      blocks: [],
      changedBy: editors.flatMap((copies) => [...copies]),
    };
  }
  const { changes, change, stateVector } = answer;
  if (isEmptySpaceBoardChange(changes)) return { kind: "unchanged" };
  return { kind: "applied", body: { changes }, change, stateVector };
};

/** What applying operations to a deck or a workbook made of it. */
const appliedToParts = <Changes extends AgentChanges>(
  doc: DocNow,
  { seen }: PartsAsked,
  answer: SpaceOpsAnswer<Changes>,
  isEmpty: (changes: Changes) => boolean,
  readEditors: typeof readSpaceDeckEditors,
): AgentApplied => {
  if (answer.ok) {
    const { changes, change, stateVector } = answer;
    if (isEmpty(changes)) return { kind: "unchanged" };
    return { kind: "applied", body: { changes }, change, stateVector };
  }
  const { problems } = answer;
  const since = vectorOf(seen.stateVector);
  const changedIds = new Set(problems.flatMap((problem) => problem.changedIds ?? []));
  const editors = since === null ? [] : readEditors(doc.update, [...changedIds], since);
  return {
    kind: "refused",
    problems,
    blocks: [],
    changedBy: editors.flatMap((copies) => [...copies]),
  };
};

const partsSeen = ({ seen }: PartsAsked) => ({
  title: seen.title,
  parts: marksById(seen.parts),
  isVersioned: seen.isVersioned,
});

/** Applies an agent's operations to the doc as it is: all of them, or none and why. */
export const applyAgentOps = (doc: DocNow, asked: AgentAsked): AgentApplied => {
  if ("boardOps" in asked) return applyToBoard(doc, asked);
  if ("slideOps" in asked) {
    const answer = applySpaceDeckOps(doc, asked, partsSeen(asked));
    return appliedToParts(doc, asked, answer, isEmptySpaceDeckChange, readSpaceDeckEditors);
  }
  if ("sheetOps" in asked) {
    const answer = applySpaceWorkbookOps(doc, asked, partsSeen(asked));
    return appliedToParts(doc, asked, answer, isEmptySpaceWorkbookChange, readSpaceWorkbookEditors);
  }
  return applyToProse(doc, asked);
};

/** One call of a run. */
export interface AgentCallMade {
  readonly changes: AgentChanges;
  /** The doc's Yjs state vector right after it; `null` when the room forgot. */
  readonly stateVector: Uint8Array | null;
}

export interface AgentTakenBack {
  /** `null` when the doc stays as it is, but for its title. */
  readonly change: Uint8Array | null;
  readonly title: string;
  /** `noun` is of a prose doc's blocks. */
  readonly counts: DocAgentUndoCounts & { readonly noun?: StudioDocBlockNoun };
  /** Where what stays is, with what was there before, but for a whiteboard's. */
  readonly marks: ReadonlyArray<StudioDocMark>;
  /** Who changed each thing that stays; `null` where that cannot be known. */
  readonly editors: ReadonlyArray<Copies | null>;
  /** The ids blocks have that were made anew, and where other runs' blocks now were. */
  readonly renamed: ReadonlyArray<readonly [string, string]>;
  readonly places: ReadonlyArray<readonly [string, StudioDocPlace]>;
}

const isProseCall = (
  call: AgentCallMade,
): call is AgentCallMade & { readonly changes: StudioDocChanges } => isProseChanges(call.changes);
const isBoardCall = (
  call: AgentCallMade,
): call is AgentCallMade & { readonly changes: SpaceBoardChanges } => isBoardChanges(call.changes);

/** Who edited the blocks of `kept` after the call that last changed them. */
const proseEditors = (
  update: Uint8Array,
  kept: ReadonlyArray<StudioDocKeptChange>,
  callOf: ReadonlyMap<unknown, AgentCallMade>,
): ReadonlyArray<Copies | null> => {
  const sinceOf = new Map<string, ReadonlyMap<number, number>>();
  const unknown: Array<null> = [];
  for (const { reason, step, blockId } of kept) {
    if (reason !== "edited") continue;
    const since = vectorOf(callOf.get(step)?.stateVector);
    if (blockId === null || since === null) unknown.push(null);
    else sinceOf.set(blockId, since);
  }
  const editors = readDocBlockEditors(update, sinceOf);
  return [...unknown, ...Array.from(sinceOf.keys(), (blockId) => editors.get(blockId) ?? [])];
};

const isEmptyUpdate = (update: Uint8Array): boolean => {
  const { structs, ds } = Y.decodeUpdate(update);
  return structs.length === 0 && ds.clients.size === 0;
};

const takeBackProse = (
  doc: DocNow,
  own: ReadonlyArray<AgentCallMade>,
  others: ReadonlyArray<ReadonlyArray<AgentChanges>>,
): AgentTakenBack => {
  const calls = own.filter(isProseCall);
  const back = takeBackStudioDocRun(
    doc,
    calls.map(({ changes }) => changes),
    others.map((run) => run.filter(isProseChanges)),
  );
  const callOf = new Map<unknown, AgentCallMade>(
    calls.flatMap((call) => call.changes.blocks.map((step) => [step, call] as const)),
  );
  const count = (reason: StudioDocKeptChange["reason"]) =>
    back.kept.filter((each) => each.reason === reason).length;
  return {
    change: back.restored + back.removed === 0 && isEmptyUpdate(back.change) ? null : back.change,
    title: back.title,
    counts: {
      restored: back.restored,
      removed: back.removed,
      edited: count("edited"),
      tied: count("tied"),
      onlyCopy: count("onlyCopy"),
      stillThere: count("stillThere"),
      noun: back.noun,
      title: back.renaming,
    },
    marks: back.kept.map(({ mark }) => mark),
    editors: proseEditors(doc.update, back.kept, callOf),
    renamed: [...back.renamed],
    places: [...back.places],
  };
};

/** Where an item is. What was there before is told to nobody. */
export const boardMark = ({ id, kind }: SpaceBoardMark): StudioDocMark => ({
  key: id,
  kind,
  blockId: id,
  before: null,
  above: [],
  below: [],
});

/** `null` when the board would have more items than one may. */
const takeBackBoard = (
  doc: DocNow,
  own: ReadonlyArray<AgentCallMade>,
  copies: SpaceAgentCopies,
): AgentTakenBack | null => {
  const back = takeBackSpaceBoardRun(
    doc,
    own
      .filter(isBoardCall)
      .map(({ changes, stateVector }) => ({ changes, stateVector: vectorOf(stateVector) })),
    copies,
  );
  if (back.isTooLarge) return null;
  const { restored, removed, kept, gone } = back;
  return {
    change: back.change,
    title: back.title,
    counts: {
      restored,
      removed,
      edited: kept.length + gone,
      gone,
      tied: 0,
      onlyCopy: 0,
      stillThere: 0,
      title: back.renaming,
    },
    marks: kept.map(boardMark),
    editors: [
      ...kept.flatMap(({ editors }) => editors),
      ...Array.from({ length: gone }, () => null),
    ],
    renamed: [],
    places: [],
  };
};

export const deckMark = ({ slideId, elementId, kind, before }: SpaceDeckMark): StudioDocMark => ({
  key: elementId === null ? slideId : `${slideId}#${elementId}`,
  kind,
  blockId: slideId,
  ...(elementId === null ? {} : { elementId }),
  before,
  above: [],
  below: [],
});

const workbookMarkKey = ({ sheetId, cell, chartId }: SpaceWorkbookMark): string => {
  if (chartId !== null) return workbookPart.chart(chartId);
  return cell === null ? workbookPart.sheet(sheetId) : workbookPart.cell(sheetId, cell);
};

export const workbookMark = (mark: SpaceWorkbookMark): StudioDocMark => ({
  key: workbookMarkKey(mark),
  kind: mark.kind,
  blockId: mark.sheetId,
  ...(mark.cell === null ? {} : { cell: mark.cell }),
  ...(mark.chartId === null ? {} : { chartId: mark.chartId }),
  before: mark.before,
  above: [],
  below: [],
});

/** `null` when the deck or workbook would hold more than one may. */
const takeBackParts = <Changes extends AgentChanges, Mark>(
  doc: DocNow,
  own: ReadonlyArray<AgentCallMade>,
  copies: SpaceAgentCopies,
  {
    isOfKind,
    takeBack,
    toMark,
  }: {
    readonly isOfKind: (changes: AgentChanges) => changes is Changes;
    readonly takeBack: (
      state: SpaceDocState,
      calls: ReadonlyArray<SpaceCallMade<Changes>>,
      copies: SpaceAgentCopies,
    ) => SpaceTakenBack<Mark>;
    readonly toMark: (mark: Mark) => StudioDocMark;
  },
): AgentTakenBack | null => {
  const calls = own.flatMap(({ changes, stateVector }) =>
    isOfKind(changes) ? [{ changes, stateVector: vectorOf(stateVector) }] : [],
  );
  const back = takeBack(doc, calls, copies);
  if (back.isTooLarge) return null;
  const { restored, removed, kept, gone } = back;
  return {
    change: back.change,
    title: back.title,
    counts: {
      restored,
      removed,
      edited: kept + gone,
      gone: gone + (back.unshown ?? 0),
      tied: 0,
      onlyCopy: 0,
      stillThere: 0,
      title: back.renaming,
    },
    marks: back.marks.map(toMark),
    editors: [...back.editors, ...Array.from({ length: gone }, () => null)],
    renamed: [],
    places: [],
  };
};

/**
 * Takes back what the calls of a run (`own`) changed, as far as nobody
 * changed it since; `null` when the doc has no room for what was there.
 * `others` are the other runs on record, whose blocks may stand beside in a
 * prose doc, and `copies` those that agents and Undos wrote any other kind as.
 */
export const takeBackAgentRun = (
  kind: DocKind,
  doc: DocNow,
  own: ReadonlyArray<AgentCallMade>,
  others: ReadonlyArray<ReadonlyArray<AgentChanges>>,
  copies: SpaceAgentCopies,
): AgentTakenBack | null => {
  switch (kind) {
    case "doc":
      return takeBackProse(doc, own, others);
    case "whiteboard":
      return takeBackBoard(doc, own, copies);
    case "slides":
      return takeBackParts(doc, own, copies, {
        isOfKind: isDeckChanges,
        takeBack: takeBackSpaceDeckRun,
        toMark: deckMark,
      });
    case "sheets":
      return takeBackParts(doc, own, copies, {
        isOfKind: isWorkbookChanges,
        takeBack: takeBackSpaceWorkbookRun,
        toMark: workbookMark,
      });
  }
  return kind satisfies never;
};

/** A call on record as it reads after an Undo that made blocks anew. Anything else keeps its id. */
export const followAgentUndo = (
  changes: AgentChanges,
  { renamed, places }: Pick<AgentTakenBack, "renamed" | "places">,
): AgentChanges =>
  isProseChanges(changes)
    ? (renameStudioDocChanges([changes], new Map(renamed), new Map(places))[0] ?? changes)
    : changes;
