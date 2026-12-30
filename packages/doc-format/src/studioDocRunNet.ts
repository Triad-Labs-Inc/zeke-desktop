import {
  studioDocBlockNoun,
  type StudioDocBlockNoun,
  type StudioDocMark,
  type StudioDocRunSummary,
} from "@zeke/shared/studioDocRuns";
import { readDocBlockMarks, type StudioDocState } from "./studioDocBlocks.ts";
import { agentDocSchema, docBlockMark } from "./studioDocModel.ts";
import {
  type StudioDocBlockChange,
  type StudioDocChanges,
  type StudioDocKeptReason,
  type StudioDocPlace,
  type StudioDocTakenBack,
  takeBackStudioDocChanges,
} from "./studioDocRunChanges.ts";

/**
 * An agent run's calls on a doc as one change, the way a person sees it: a
 * block it wrote three times changed once, and one it added and then deleted
 * never was. And taking that back.
 */

/** One block, from before the run to after it. */
interface NetChange {
  readonly kind: StudioDocMark["kind"];
  /** Its id now; `null` once the run removed it. */
  readonly id: string | null;
  readonly before: unknown;
  readonly after: unknown;
  readonly place: StudioDocPlace;
  /** What the calls did to it, oldest first. */
  readonly steps: ReadonlyArray<StudioDocBlockChange>;
}

interface NetChanges {
  readonly blocks: ReadonlyArray<NetChange>;
  readonly isRenamed: boolean;
  /** The ids of what stood above or below a place, nearest first, as they are after the run. */
  readonly neighbours: (place: StudioDocPlace, side: "above" | "below") => ReadonlyArray<string>;
}

/** How many neighbours tell where a removed block was. */
const maxNeighbours = 12;

/** All a block says, without the `blockId` that the editor gives it at any time. */
const saidBy = (node: unknown): string =>
  JSON.stringify(node, (key, value: unknown) => (key === "blockId" ? undefined : value));

const nodeNameOf = (node: unknown): string => {
  const name: unknown =
    typeof node === "object" && node !== null ? Reflect.get(node, "type") : undefined;
  return typeof name === "string" ? name : "";
};
/** What a block is called by: what it was, or for a new one what it is. */
const namesOf = (blocks: ReadonlyArray<NetChange>): ReadonlyArray<string> =>
  blocks.map(({ before, after }) => nodeNameOf(before ?? after));

/** Tells the content of a block on record without a word of it, as `readStudioDocBlocks` marks it. */
export const studioDocMarkOf = (json: unknown): string =>
  docBlockMark(agentDocSchema().nodeFromJSON(json));

/** Whether two states of a block say the same. Runs of text may be cut elsewhere, which only the mark sees through. */
const isSame = (a: unknown, b: unknown): boolean =>
  saidBy(a) === saidBy(b) || studioDocMarkOf(a) === studioDocMarkOf(b);

const begun = (step: StudioDocBlockChange): NetChange => ({
  kind: step.kind,
  id: step.kind === "removed" ? null : step.id,
  before: step.kind === "added" ? null : step.before,
  after: step.kind === "removed" ? null : step.after,
  place: step.place,
  steps: [step],
});

const joined = (net: NetChange, step: StudioDocBlockChange): NetChange => {
  const steps = [...net.steps, step];
  if (step.kind !== "added" && !isSame(net.after, step.before)) {
    // Someone wrote there between the two calls: what the run changed is what they left.
    return { ...begun(step), steps };
  }
  if (step.kind === "removed") {
    return { ...net, kind: "removed", id: null, after: null, place: step.place, steps };
  }
  const kind = net.kind === "changed" && step.kind === "moved" ? "moved" : net.kind;
  return { ...net, kind, id: step.id, after: step.after, steps };
};

const netChangesOf = (calls: ReadonlyArray<StudioDocChanges>): NetChanges => {
  /** In the order they were first changed. */
  const nets = new Map<string, NetChange>();
  /** Which of them has this id by now. */
  const keyOf = new Map<string, string>();
  /** The id a block has after a call that made it anew. */
  const renamed = new Map<string, string>();
  const removedFrom = new Map<string, StudioDocPlace>();
  for (const call of calls) {
    for (const step of call.blocks) {
      const wasId = step.kind === "added" ? step.id : step.wasId;
      const key = keyOf.get(wasId) ?? wasId;
      const known = keyOf.has(wasId) ? nets.get(key) : undefined;
      keyOf.delete(wasId);
      if (step.kind === "removed") {
        removedFrom.set(wasId, step.place);
      } else {
        keyOf.set(step.id, key);
        if (step.id !== wasId) renamed.set(wasId, step.id);
      }
      const next = known === undefined ? begun(step) : joined(known, step);
      if (next.kind === "removed" && next.before === null) {
        // It was never there for the person.
        nets.delete(key);
      } else nets.set(key, next);
    }
  }
  const first = calls.find(({ title }) => title !== null)?.title;
  const last = calls.findLast(({ title }) => title !== null)?.title;
  return {
    blocks: [...nets.values()].filter(
      ({ kind, before, after }) => kind !== "changed" || saidBy(before) !== saidBy(after),
    ),
    isRenamed: first?.before !== last?.after,
    neighbours: (place, side) => {
      const ids: Array<string> = [];
      let at = place[side];
      while (at !== null && ids.length < maxNeighbours) {
        for (let next = renamed.get(at); next !== undefined; next = renamed.get(at)) at = next;
        if (ids.includes(at)) break;
        ids.push(at);
        at = removedFrom.get(at)?.[side] ?? null;
      }
      return ids;
    },
  };
};

const markOf = (net: NetChange, neighbours: NetChanges["neighbours"]): StudioDocMark => {
  const [step] = net.steps;
  return {
    key: step === undefined ? "" : step.kind === "added" ? step.id : step.wasId,
    kind: net.kind,
    blockId: net.id,
    before: net.before,
    above: neighbours(net.place, "above"),
    below: neighbours(net.place, "below"),
  };
};

const summaryOf = ({ blocks, isRenamed }: NetChanges): StudioDocRunSummary => {
  const count = (kind: NetChange["kind"]) => blocks.filter((each) => each.kind === kind).length;
  return {
    added: count("added"),
    changed: count("changed"),
    moved: count("moved"),
    removed: count("removed"),
    noun: studioDocBlockNoun(namesOf(blocks)),
    renamed: isRenamed,
  };
};

/** What a block said before the run's `steps`: as whoever wrote there last, between them maybe, left it. */
const wordingBefore = ([first, ...others]: ReadonlyArray<StudioDocBlockChange>): unknown =>
  first === undefined ? null : others.reduce(joined, begun(first)).before;

/** What a run's calls changed, all in all. */
export const shownStudioDocChanges = (
  calls: ReadonlyArray<StudioDocChanges>,
): { readonly summary: StudioDocRunSummary; readonly marks: ReadonlyArray<StudioDocMark> } => {
  const net = netChangesOf(calls);
  return {
    summary: summaryOf(net),
    marks: net.blocks.map((each) => markOf(each, net.neighbours)),
  };
};

/** One change of a run that stays. */
export interface StudioDocKeptChange {
  readonly reason: StudioDocKeptReason;
  /** The last thing the run did to the block that stays. */
  readonly step: StudioDocBlockChange;
  /** The block's id in the doc as given; `null` for one that is gone. */
  readonly blockId: string | null;
  /** Where it is, with its wording before the run. */
  readonly mark: StudioDocMark;
}

export interface StudioDocRunTakenBack extends Pick<
  StudioDocTakenBack,
  "change" | "renamed" | "places"
> {
  readonly title: string;
  /** How many blocks are as they were before the run. */
  readonly restored: number;
  /** How many blocks the run had added are gone again. */
  readonly removed: number;
  readonly kept: ReadonlyArray<StudioDocKeptChange>;
  /** Of every block that is back, gone or stays. */
  readonly noun: StudioDocBlockNoun;
  /** Whether the run had renamed the doc, and whether that was taken back. */
  readonly renaming: "restored" | "kept" | null;
  /** Every single step that stays. */
  readonly standing: ReadonlyArray<StudioDocBlockChange>;
}

/**
 * Takes back what a run's `calls` changed as {@link takeBackStudioDocChanges}
 * does, and says what became of each change as a person counts them. Throws
 * on a doc the schema cannot read.
 */
export const takeBackStudioDocRun = (
  doc: StudioDocState,
  calls: ReadonlyArray<StudioDocChanges>,
  others: ReadonlyArray<ReadonlyArray<StudioDocChanges>>,
): StudioDocRunTakenBack => {
  const net = netChangesOf(calls);
  const back = takeBackStudioDocChanges(doc, calls, others);
  const { keptReasons, renamed } = back;
  const there = readDocBlockMarks(
    doc,
    net.blocks.flatMap(({ id }) => (id === null ? [] : [id])),
  );
  const idNow = (id: string) => renamed.get(id) ?? id;

  const undone: Array<NetChange> = [];
  const keptBlocks: Array<NetChange> = [];
  const kept: Array<StudioDocKeptChange> = [];
  for (const each of net.blocks) {
    const at = each.steps.findLastIndex((step) => keptReasons.has(step));
    const step = each.steps[at];
    if (step === undefined) {
      undone.push(each);
      continue;
    }
    keptBlocks.push(each);
    const mark = markOf(each, net.neighbours);
    const blockId = each.id !== null && there.has(each.id) ? each.id : null;
    kept.push({
      reason: keptReasons.get(step)!,
      step,
      blockId,
      mark: {
        ...mark,
        before: wordingBefore(each.steps.slice(0, at + 1)),
        // Of one that is gone, its words before the run are shown where it was.
        blockId: blockId === null ? null : idNow(blockId),
        above: mark.above.map(idNow),
        below: mark.below.map(idNow),
      },
    });
  }
  const restored = undone.filter(({ kind }) => kind !== "added");
  // One that someone deleted is gone either way: there is nothing to say of it.
  const removed = undone.filter(({ kind, id }) => kind === "added" && there.has(id ?? ""));
  return {
    change: back.change,
    renamed,
    places: back.places,
    title: back.doc.title,
    restored: restored.length,
    removed: removed.length,
    kept,
    noun: studioDocBlockNoun(namesOf([...restored, ...removed, ...keptBlocks])),
    renaming: !net.isRenamed ? null : back.keepsTitle ? "kept" : "restored",
    standing: back.kept,
  };
};
