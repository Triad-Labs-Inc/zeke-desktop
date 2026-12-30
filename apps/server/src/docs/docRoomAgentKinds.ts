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
import type { DocAgentEditRefused, DocAgentOp } from "@zeke/shared";
import type { DocAgentUndoCounts } from "@zeke/shared/docAgentRunWords";
import type { StudioDocBlockNoun, StudioDocMark } from "@zeke/shared/studioDocRuns";
import * as Y from "yjs";

/**
 * What an agent's operations and an Undo do to a doc's Yjs state, by the
 * kind of doc. Everything else about them is the same for every kind, and
 * the room's (`docRoomAgentRuns.ts`). A function here throws on a state
 * that does not read as its kind.
 */

/** The kinds of docs agents may change in a Space. */
export type AgentDocKind = "doc" | "whiteboard";

interface Seen {
  readonly title: string | null;
  readonly stateVector: Uint8Array | null;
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

export type AgentAsked = ProseAsked | BoardAsked;

/** What one call changed, as Postgres keeps it: a prose doc's or a whiteboard's. */
export type AgentChanges = StudioDocChanges | SpaceBoardChanges;

export const isBoardChanges = (changes: AgentChanges): changes is SpaceBoardChanges =>
  "board" in changes;
export const isProseChanges = (changes: AgentChanges): changes is StudioDocChanges =>
  !isBoardChanges(changes);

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
  const answer = applyStudioDocOps(doc, ops, { title: seen.title, blocks: marksById(seen.blocks) });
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
    { title: seen.title, items: marksById(seen.items) },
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
      problems: answer.problems.map(({ index, op, code, message }) => ({
        index,
        op,
        code,
        message,
      })),
      blocks: [],
      changedBy: editors.flatMap((copies) => [...copies]),
    };
  }
  const { changes, change, stateVector } = answer;
  if (isEmptySpaceBoardChange(changes)) return { kind: "unchanged" };
  return { kind: "applied", body: { changes }, change, stateVector };
};

/** Applies an agent's operations to the doc as it is: all of them, or none and why. */
export const applyAgentOps = (doc: DocNow, asked: AgentAsked): AgentApplied =>
  "boardOps" in asked ? applyToBoard(doc, asked) : applyToProse(doc, asked);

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
  /** Where what stays is, with what a prose doc said there before. */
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
const takeBackBoard = (doc: DocNow, own: ReadonlyArray<AgentCallMade>): AgentTakenBack | null => {
  const calls = own.filter(isBoardCall);
  const back = takeBackSpaceBoardRun(
    doc,
    calls.map(({ changes }) => changes),
  );
  if (back.isTooLarge) return null;
  const { restored, removed, kept, gone } = back;
  const asked = kept.map(({ id, fields }) =>
    fields.map(({ name, at }) => ({ id, name, since: vectorOf(calls[at]?.stateVector) })),
  );
  const found = readSpaceBoardEditors(
    doc.update,
    asked.flat().flatMap(({ since, ...field }) => (since === null ? [] : [{ ...field, since }])),
  ).values();
  // Each field that stays was written by someone, and all of them are named or nobody is.
  const editors = asked.flatMap((fields): ReadonlyArray<Copies | null> =>
    fields.length === 0
      ? [null]
      : fields.map(({ since }) => (since === null ? null : (found.next().value ?? null))),
  );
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
    editors: [...editors, ...Array.from({ length: gone }, () => null)],
    renamed: [],
    places: [],
  };
};

/**
 * Takes back what the calls of a run (`own`) changed, as far as nobody
 * changed it since; `null` when the doc has no room for what was there.
 * `others` are the other runs on record, whose blocks may stand beside.
 */
export const takeBackAgentRun = (
  kind: AgentDocKind,
  doc: DocNow,
  own: ReadonlyArray<AgentCallMade>,
  others: ReadonlyArray<ReadonlyArray<AgentChanges>>,
): AgentTakenBack | null =>
  kind === "whiteboard" ? takeBackBoard(doc, own) : takeBackProse(doc, own, others);

/** A call on record as it reads after an Undo that made blocks anew. An item keeps its id. */
export const followAgentUndo = (
  changes: AgentChanges,
  { renamed, places }: Pick<AgentTakenBack, "renamed" | "places">,
): AgentChanges =>
  isBoardChanges(changes)
    ? changes
    : (renameStudioDocChanges([changes], new Map(renamed), new Map(places))[0] ?? changes);
