import {
  readDocBlockMarks,
  shownStudioDocChanges,
  type StudioDocBlockChange,
  type StudioDocChanges,
  type StudioDocKeptReason,
  studioDocMarkOf,
  type StudioDocState,
  takeBackStudioDocRun,
} from "@zeke/doc-format/studioDocAgents";
import type { StudioRun } from "@zeke/shared";
import type { StudioDocRun } from "../../studioIpc.ts";
import type {
  DocBlockTrace,
  DocCallTrace,
  DocRunRecord,
  DocRunUndone,
} from "./store/StudioStore.ts";

/** An agent's runs on a private doc as the window shows them, and taking one back. */

const runOf = ({ runId, chatId, target, status }: StudioRun) => ({
  runId,
  chatId,
  provider: target.provider,
  isWaiting: status === "waiting_approval",
});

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
  summary: shownStudioDocChanges([]).summary,
  limit: null,
  undone: null,
  isClosed: false,
  marks: [],
});

const traceOf = (step: StudioDocBlockChange): DocBlockTrace => ({
  wasId: step.kind === "added" ? null : step.wasId,
  before: step.kind === "added" ? null : studioDocMarkOf(step.before),
  id: step.kind === "removed" ? null : step.id,
  after: step.kind === "removed" ? null : studioDocMarkOf(step.after),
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
  const back = takeBackStudioDocRun(doc, calls, others);
  const { kept, renamed, places } = back;
  const followed = new Map(
    kept.map(({ step }) => [step, followBlock(step, runId, traces)] as const),
  );
  const marksNow = readDocBlockMarks(
    doc,
    [...followed.values()].flatMap((now) => (now === null || now.id === null ? [] : [now.id])),
  );

  const reasons = kept.map(({ step, reason }): KeptFor => {
    if (reason !== "edited") return reason;
    const now = followed.get(step) ?? null;
    if (now === null) return "unknown";
    const mark = now.id === null ? null : (marksNow.get(now.id) ?? null);
    return now.byPerson || mark !== now.mark ? "edited" : now.byAgent ? "byOthers" : "unknown";
  });
  const count = (reason: KeptFor) => reasons.filter((each) => each === reason).length;
  return {
    change: back.change,
    title: back.title,
    standing: back.standing.map(traceOf),
    renamed,
    places,
    undone: {
      restored: back.restored,
      removed: back.removed,
      edited: count("edited"),
      byOthers: count("byOthers"),
      unknown: count("unknown"),
      tied: count("tied"),
      onlyCopy: count("onlyCopy"),
      stillThere: count("stillThere"),
      noun: back.noun,
      title: back.renaming,
      marks: kept.map(({ mark }) => mark),
    },
  };
};
