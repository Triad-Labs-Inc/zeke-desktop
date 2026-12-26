import {
  readStudioDocBlocks,
  type StudioDocBlockChange,
  type StudioDocChanges,
  type StudioDocPlace,
  type StudioDocState,
  takeBackStudioDocChanges,
  writtenDocBlocks,
} from "@zeke/doc-format/studioDocAgents";
import type { StudioRun } from "@zeke/shared";
import { studioDocBlockNoun, type StudioDocRunSummary } from "@zeke/shared/studioDocRuns";
import type { StudioDocMark, StudioDocRun, StudioDocUndone } from "../../studioIpc.ts";
import type { DocRunRecord } from "./store/StudioStore.ts";

/**
 * An agent run's calls on a private doc as one change, the way the person
 * sees it: a block it wrote three times changed once, and one it added and
 * then deleted never was. And taking that back.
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

const joined = (net: NetChange, step: StudioDocBlockChange): NetChange => {
  const steps = [...net.steps, step];
  if (step.kind === "removed") {
    return { ...net, kind: "removed", id: null, after: null, place: step.place, steps };
  }
  const kind = net.kind === "changed" && step.kind === "moved" ? "moved" : net.kind;
  return { ...net, kind, id: step.id, after: step.after, steps };
};

const begun = (step: StudioDocBlockChange): NetChange => ({
  kind: step.kind,
  id: step.kind === "removed" ? null : step.id,
  before: step.kind === "added" ? null : step.before,
  after: step.kind === "removed" ? null : step.after,
  place: step.place,
  steps: [step],
});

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
        if (known?.kind === "added") {
          // It was never there for the person.
          nets.delete(key);
          continue;
        }
      } else {
        keyOf.set(step.id, key);
        if (step.id !== wasId) renamed.set(wasId, step.id);
      }
      nets.set(key, known === undefined ? begun(step) : joined(known, step));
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

const runOf = ({ runId, chatId, target }: StudioRun) => ({
  runId,
  chatId,
  provider: target.provider,
});

/** A run that changed the doc, as the window shows it. */
export const docRunOf = (record: DocRunRecord): StudioDocRun => {
  const { run, isActive, calls, limit, undone, isClosed } = record;
  const net = netChangesOf(calls);
  return {
    ...runOf(run),
    isActive,
    isMaker: false,
    summary: summaryOf(net),
    limit,
    undone,
    isClosed,
    marks:
      isClosed || undone !== null ? [] : net.blocks.map((each) => markOf(each, net.neighbours)),
  };
};

/** The run that still works on the doc it made. */
export const docMakerOf = (run: StudioRun): StudioDocRun => ({
  ...runOf(run),
  isActive: true,
  isMaker: true,
  summary: summaryOf(netChangesOf([])),
  limit: null,
  undone: null,
  isClosed: false,
  marks: [],
});

const idsIn = (calls: ReadonlyArray<StudioDocChanges>): ReadonlySet<string> =>
  new Set(
    calls.flatMap(({ blocks }) =>
      blocks.flatMap((step) => [
        ...(step.kind === "added" ? [] : [step.wasId]),
        ...(step.kind === "removed" ? [] : [step.id]),
      ]),
    ),
  );

/**
 * `doc` with what `calls` changed taken back as far as nobody changed it
 * since, and what to say of it. `later` are the calls other runs made after
 * these. Throws on a doc the schema cannot read.
 */
export const takeBackDocRun = (
  doc: StudioDocState,
  calls: ReadonlyArray<StudioDocChanges>,
  later: ReadonlyArray<StudioDocChanges>,
): { readonly change: Uint8Array; readonly title: string; readonly undone: StudioDocUndone } => {
  const net = netChangesOf(calls);
  const back = takeBackStudioDocChanges(doc, calls);
  const keptSteps = new Set(back.kept);
  const isKept = ({ steps }: NetChange) => steps.some((step) => keptSteps.has(step));

  const ids = net.blocks.flatMap(({ id }) => (id === null ? [] : [id]));
  const now = readStudioDocBlocks(doc, { ids });
  const marksNow = new Map(now.blocks.map(({ id, mark }) => [id, mark]));
  const isAsLeft = ({ id, steps }: NetChange) => {
    const last = steps.at(-1);
    if (id === null || last === undefined) return true;
    const [left] = writtenDocBlocks({ version: 1, title: null, blocks: [last] });
    return marksNow.get(id) === left?.mark;
  };
  const changedLater = idsIn(later);

  const kept = net.blocks.filter(isKept);
  // A block it added that someone deleted is gone either way: there is nothing to say of it.
  const restored = net.blocks.filter(
    (each) => !isKept(each) && (each.kind !== "added" || marksNow.has(each.id ?? "")),
  );
  const changed = kept.filter((each) => !isAsLeft(each));
  const byOthers = changed.filter(({ id }) => id !== null && changedLater.has(id)).length;
  return {
    change: back.change,
    title: back.doc.title,
    undone: {
      restored: restored.length,
      edited: changed.length - byOthers,
      byOthers,
      tied: kept.length - changed.length,
      noun: studioDocBlockNoun(namesOf([...restored, ...kept])),
      title: !net.isRenamed ? null : back.keepsTitle ? "kept" : "restored",
      marks: kept.map((each) => ({
        ...markOf(each, net.neighbours),
        // Its words before the run are shown where it was.
        ...(each.id !== null && !marksNow.has(each.id) ? { blockId: null } : {}),
      })),
    },
  };
};
