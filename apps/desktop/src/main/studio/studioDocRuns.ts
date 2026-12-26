import {
  readStudioDocBlocks,
  type StudioDocBlockChange,
  type StudioDocChanges,
  type StudioDocKeptReason,
  type StudioDocPlace,
  type StudioDocState,
  takeBackStudioDocChanges,
  writtenDocBlocks,
} from "@zeke/doc-format/studioDocAgents";
import type { StudioRun } from "@zeke/shared";
import { studioDocBlockNoun, type StudioDocRunSummary } from "@zeke/shared/studioDocRuns";
import type { StudioDocMark, StudioDocRun } from "../../studioIpc.ts";
import type {
  DocBlockTrace,
  DocCallTrace,
  DocRunRecord,
  DocRunUndone,
  ShownDocChanges,
} from "./store/StudioStore.ts";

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

/** Tells a block's content without a word of it, as `readStudioDocBlocks` marks it. */
const markOfBlock = (json: unknown): string | null => {
  const place = { above: null, below: null };
  const change = { kind: "added", id: "", after: json, place } as const;
  return writtenDocBlocks({ version: 1, title: null, blocks: [change] })[0]?.mark ?? null;
};

/** Whether two states of a block say the same. Runs of text may be cut elsewhere, which only the mark sees through. */
const isSame = (a: unknown, b: unknown): boolean =>
  saidBy(a) === saidBy(b) || markOfBlock(a) === markOfBlock(b);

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

const runOf = ({ runId, chatId, target, status }: StudioRun) => ({
  runId,
  chatId,
  provider: target.provider,
  isWaiting: status === "waiting_approval",
});

/** What the window shows of a run's calls. */
export const shownDocChanges = (calls: ReadonlyArray<StudioDocChanges>): ShownDocChanges => {
  const net = netChangesOf(calls);
  return {
    summary: summaryOf(net),
    marks: net.blocks.map((each) => markOf(each, net.neighbours)),
  };
};

/** A run that changed the doc, as the window shows it. */
export const docRunOf = ({ run, ...record }: DocRunRecord): StudioDocRun => ({
  ...runOf(run),
  isMaker: false,
  ...record,
});

/** The run that still works on the doc it made. */
export const docMakerOf = (run: StudioRun): StudioDocRun => ({
  ...runOf(run),
  isActive: true,
  isMaker: true,
  summary: shownDocChanges([]).summary,
  limit: null,
  undone: null,
  isClosed: false,
  marks: [],
});

const traceOf = (step: StudioDocBlockChange): DocBlockTrace => ({
  wasId: step.kind === "added" ? null : step.wasId,
  before: step.kind === "added" ? null : markOfBlock(step.before),
  id: step.kind === "removed" ? null : step.id,
  after: step.kind === "removed" ? null : markOfBlock(step.after),
});

/** What a call changed, to be told apart later from what others did to the same blocks. */
export const docTraceOf = ({ blocks }: StudioDocChanges): ReadonlyArray<DocBlockTrace> =>
  blocks.map(traceOf);

/** Where a block a run changed is after all later calls, if nobody else touched it. */
interface Followed {
  readonly id: string | null;
  readonly mark: string | null;
  /** Whether one of the calls was another run's. */
  readonly byAgent: boolean;
  /** One of the calls found it other than the one before left it. */
  readonly byPerson: boolean;
}

/** Follows a block from where `change` of `runId` left it through the calls after; `null` when that is not remembered. */
const followBlock = (
  change: StudioDocBlockChange,
  runId: string,
  traces: ReadonlyArray<DocCallTrace>,
): Followed | null => {
  const made = traceOf(change);
  const isIts = (step: DocBlockTrace) =>
    step.id !== null &&
    step.id === made.id &&
    step.wasId === made.wasId &&
    step.before === made.before &&
    step.after === made.after;
  const from = traces.findLastIndex((trace) => trace.runId === runId && trace.steps.some(isIts));
  const own = traces[from]?.steps.find(isIts);
  if (own === undefined) return null;
  let now: Followed = { id: own.id, mark: own.after, byAgent: false, byPerson: false };
  for (const { runId: by, steps } of traces.slice(from + 1)) {
    const step = steps.find(({ wasId }) => wasId !== null && wasId === now.id);
    if (step === undefined) continue;
    const byPerson = now.byPerson || step.before !== now.mark;
    now = { id: step.id, mark: step.after, byAgent: now.byAgent || by !== runId, byPerson };
  }
  return now;
};

/** What a block said before the run's `steps`: as whoever wrote there last, between them maybe, left it. */
const wordingBefore = ([first, ...others]: ReadonlyArray<StudioDocBlockChange>): unknown =>
  first === undefined ? null : others.reduce(joined, begun(first)).before;

type KeptFor = StudioDocKeptReason | "byOthers" | "unknown";

/**
 * `doc` with what `calls` of the run `runId` changed taken back as far as
 * nobody changed it since, and what to say of it. `traces` are all calls on
 * the doc, and `others` what is kept of every other run's. Throws on a doc the
 * schema cannot read.
 */
export const takeBackDocRun = (
  doc: StudioDocState,
  { runId, calls }: { readonly runId: string; readonly calls: ReadonlyArray<StudioDocChanges> },
  traces: ReadonlyArray<DocCallTrace>,
  others: ReadonlyArray<ReadonlyArray<StudioDocChanges>>,
): { readonly change: Uint8Array; readonly title: string } & DocRunUndone => {
  const net = netChangesOf(calls);
  const back = takeBackStudioDocChanges(doc, calls, others);
  const { keptReasons, renamed, places } = back;
  const lastKept = ({ steps }: NetChange) => steps.findLast((step) => keptReasons.has(step));

  const followed = new Map(
    net.blocks.map((each) => {
      const step = lastKept(each);
      return [each, step === undefined ? null : followBlock(step, runId, traces)] as const;
    }),
  );
  const ids = [...followed].flatMap(([each, now]) =>
    [each.id, now?.id ?? null].filter((id) => id !== null),
  );
  const { blocks } = readStudioDocBlocks(doc, { ids });
  const marksNow = new Map(blocks.map(({ id, mark }) => [id, mark]));

  const reasonFor = (each: NetChange): KeptFor => {
    const step = lastKept(each);
    const reason = step === undefined ? undefined : keptReasons.get(step);
    if (reason !== undefined && reason !== "edited") return reason;
    const now = followed.get(each) ?? null;
    if (now === null) return "unknown";
    const mark = now.id === null ? null : (marksNow.get(now.id) ?? null);
    return now.byPerson || mark !== now.mark ? "edited" : now.byAgent ? "byOthers" : "unknown";
  };

  const kept = net.blocks.filter((each) => lastKept(each) !== undefined);
  const reasons = kept.map(reasonFor);
  const count = (reason: KeptFor) => reasons.filter((each) => each === reason).length;
  const undone = net.blocks.filter((each) => lastKept(each) === undefined);
  const restored = undone.filter(({ kind }) => kind !== "added");
  // One that someone deleted is gone either way: there is nothing to say of it.
  const removed = undone.filter(({ kind, id }) => kind === "added" && marksNow.has(id ?? ""));
  const idNow = (id: string) => renamed.get(id) ?? id;
  return {
    change: back.change,
    title: back.doc.title,
    standing: back.kept.map(traceOf),
    renamed,
    places,
    undone: {
      restored: restored.length,
      removed: removed.length,
      edited: count("edited"),
      byOthers: count("byOthers"),
      unknown: count("unknown"),
      tied: count("tied"),
      onlyCopy: count("onlyCopy"),
      stillThere: count("stillThere"),
      noun: studioDocBlockNoun(namesOf([...restored, ...removed, ...kept])),
      title: !net.isRenamed ? null : back.keepsTitle ? "kept" : "restored",
      marks: kept.map((each) => {
        const mark = markOf(each, net.neighbours);
        return {
          ...mark,
          before: wordingBefore(each.steps.slice(0, each.steps.indexOf(lastKept(each)!) + 1)),
          // Of one that is gone, its words before the run are shown where it was.
          blockId: each.id !== null && marksNow.has(each.id) ? idNow(each.id) : null,
          above: mark.above.map(idNow),
          below: mark.below.map(idNow),
        };
      }),
    },
  };
};
