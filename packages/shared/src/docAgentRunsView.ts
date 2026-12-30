import {
  docAgentKeptCount,
  docAgentRunWords,
  type DocAgentUndoCounts,
  docAgentUndoWords,
  type SpaceRunSummary,
} from "./docAgentRunWords.ts";
import { studioBoardItemCount } from "./studioBoardRuns.ts";
import type { StudioDocMark, StudioDocRunSummary } from "./studioDocRuns.ts";

/**
 * What the apps show over a Space's doc of any kind of what agents changed in it: a line for
 * each turn of an agent, with Show changes and Undo. The desktop window and the phone's screens
 * each hold one {@link makeDocAgentRuns} while a doc is open. Plain ES2022, without Effect, React
 * or the DOM.
 *
 * - The list is read when the doc opens and again when the server says it is another now. Where
 *   the changes are is read only once somebody asks to see them. Reads never overlap, and none
 *   that began before an Undo made here is shown.
 * - Closing a line is this person's alone: everybody else still has it. It comes back when the
 *   same turn goes on and changes more.
 * - A run nobody closed goes by itself after a week, and one that was undone whole with the
 *   screen that showed it: nothing is left of it to look at.
 */

interface Person {
  readonly userId: string;
  readonly name: string;
}

/** `DocAgentRun` in `DocAgentRuns.ts`, as it crosses the wire. */
export interface DocAgentRunShown {
  readonly id: string;
  readonly agent: string;
  readonly person: Person | null;
  readonly summary: StudioDocRunSummary | SpaceRunSummary;
  readonly changedAt: string;
  readonly undone:
    | (DocAgentUndoCounts & {
        readonly editors: ReadonlyArray<Person>;
        readonly isEditorUnknown: boolean;
        readonly at: string;
      })
    | null;
}

/** `DocAgentRunDetail`, likewise. */
export interface DocAgentRunDetailShown {
  readonly run: DocAgentRunShown;
  /** On a whiteboard `blockId` is an item's id; one that is not on the board shows nothing. */
  readonly marks: ReadonlyArray<StudioDocMark>;
}

type Answer<A> =
  | { readonly status: "done"; readonly value: A }
  | { readonly status: "error"; readonly message: string };

/** A change as `DocChangeMark` in `@zeke/doc-editor` draws it. */
export interface DocAgentChangeMark extends StudioDocMark {
  readonly group: string;
  readonly by: string;
  readonly isOpen: boolean;
  readonly canCopy: boolean;
}

/** When each run this person closed had last changed the doc, by its id. */
export type ClosedDocAgentRuns = Readonly<Record<string, string>>;

export interface DocAgentRunsView {
  /** Those with a line, the latest first. */
  readonly runs: ReadonlyArray<DocAgentRunShown>;
  /** The run whose changes show in the doc, or are being read for it. */
  readonly openRunId: string | null;
  /** The changes of that run, once they are here. The same array until they are others. */
  readonly marks: ReadonlyArray<DocAgentChangeMark>;
  readonly busyRunId: string | null;
  /** Why the last thing pressed on a run did not work. */
  readonly problem: { readonly runId: string; readonly message: string } | null;
}

const noMarks: ReadonlyArray<DocAgentChangeMark> = [];
export const noDocAgentRuns: DocAgentRunsView = {
  runs: [],
  openRunId: null,
  marks: noMarks,
  busyRunId: null,
  problem: null,
};

const shownForMillis = 7 * 24 * 60 * 60 * 1_000;

/** "Maya changed 3 things with Claude Code", or once undone what that did. */
export const docAgentRunLine = (
  { agent, person, summary, undone }: DocAgentRunShown,
  viewerId: string,
): string =>
  undone === null
    ? docAgentRunWords(person?.name ?? null, agent, summary)
    : docAgentUndoWords(
        undone,
        undone.editors.map(({ userId, name }) => (userId === viewerId ? "you" : name)),
        undone.isEditorUnknown,
      );

/** Whether anything a run changed is still there to show: only a prose doc shows where something was. */
const hasPlaceFor = (summary: DocAgentRunShown["summary"]): boolean => {
  if (!("kind" in summary)) return true;
  switch (summary.kind) {
    case "whiteboard":
      return [summary.added, summary.changed, summary.moved].some(
        (counts) => studioBoardItemCount(counts) > 0,
      );
    case "slides":
      return summary.added + summary.changed + summary.moved > 0;
    case "sheets":
      return summary.cells + summary.added + summary.changed + summary.moved + summary.charts > 0;
  }
  return summary satisfies never;
};

/** The button that shows a run's changes, or what an Undo left; `null` when there are none to show. */
export const docAgentShowWords = (
  { summary, undone }: DocAgentRunShown,
  isOpen: boolean,
): string | null => {
  const verb = isOpen ? "Hide" : "Show";
  if (undone === null) {
    return hasPlaceFor(summary) ? `${verb} changes` : null;
  }
  const kept = docAgentKeptCount(undone) - (undone.title === "kept" ? 1 : 0) - (undone.gone ?? 0);
  return kept === 0 ? null : `${verb} ${kept === 1 ? "it" : "them"}`;
};

/** A whiteboard's item an agent changed, for the board to outline. */
export interface DocAgentChangedItem {
  readonly id: string;
  readonly kind: "added" | "changed" | "moved";
}

/** The items of a whiteboard that `marks` are on: one that is gone has nothing to outline. */
export const docAgentChangedItems = (
  marks: ReadonlyArray<StudioDocMark>,
): ReadonlyArray<DocAgentChangedItem> =>
  marks.flatMap(({ blockId, kind }) =>
    blockId === null || kind === "removed" ? [] : [{ id: blockId, kind }],
  );

const marksOf = ({ run, marks }: DocAgentRunDetailShown): ReadonlyArray<DocAgentChangeMark> =>
  marks.map((mark) => ({
    ...mark,
    group: run.id,
    by: run.agent,
    isOpen: true,
    canCopy: run.undone !== null,
  }));

/** What a run's changes hang on: the same while they are the same. */
const stampOf = ({ id, changedAt, undone }: DocAgentRunShown): string =>
  `${id} ${changedAt} ${undone?.at ?? ""}`;

/** Whether `run` is as it was before `known`: more is only ever added to a run, and an Undo is for good. */
const isOlder = (run: DocAgentRunShown, known: DocAgentRunShown): boolean =>
  (known.undone !== null && run.undone === null) ||
  Date.parse(run.changedAt) < Date.parse(known.changedAt);

const notDone = "That didn't work. Try again in a moment.";

export interface DocAgentRunsSource {
  readonly list: () => Promise<Answer<{ readonly runs: ReadonlyArray<DocAgentRunShown> }>>;
  readonly read: (runId: string) => Promise<Answer<DocAgentRunDetailShown>>;
  readonly undo: (runId: string) => Promise<Answer<DocAgentRunDetailShown>>;
  /** Closed before, on this computer or phone. */
  readonly closed: ClosedDocAgentRuns;
  readonly saveClosed: (closed: ClosedDocAgentRuns) => void;
  readonly now?: () => number;
}

export const makeDocAgentRuns = (source: DocAgentRunsSource) => {
  const now = source.now ?? Date.now;
  const listeners = new Set<() => void>();
  let view = noDocAgentRuns;
  let all: ReadonlyArray<DocAgentRunShown> = [];
  let closed = source.closed;
  /** The changes read last. */
  let detail: { readonly stamp: string; readonly marks: ReadonlyArray<DocAgentChangeMark> } | null =
    null;
  /** Bumped by each Undo made here: a list asked for before it is too old. */
  let version = 0;
  /** Bumped by whatever makes the changes being read now too old: only the last read counts. */
  let detailRead = 0;
  /** Those that showed while something of them was in the doc. */
  const shown = new Set<string>();
  let isListing = false;
  let isListedAgain = false;
  let isStopped = false;

  const hasLine = ({ id, changedAt, undone }: DocAgentRunShown): boolean => {
    const closedAt = closed[id];
    if (undone !== null && docAgentKeptCount(undone) === 0 && !shown.has(id)) return false;
    return (
      id === view.openRunId ||
      ((closedAt === undefined || Date.parse(changedAt) > Date.parse(closedAt)) &&
        now() - Date.parse(changedAt) < shownForMillis)
    );
  };

  const show = (change: Partial<DocAgentRunsView>) => {
    if (isStopped) return;
    view = { ...view, ...change };
    const open = all.find(({ id }) => id === view.openRunId);
    if (open === undefined && view.openRunId !== null) view = { ...view, openRunId: null };
    view = {
      ...view,
      runs: all.filter(hasLine),
      // Those of before stay until the new ones are here, so that nothing blinks.
      marks:
        open === undefined || detail?.stamp.startsWith(open.id) !== true ? noMarks : detail.marks,
    };
    for (const { id } of view.runs) shown.add(id);
    for (const listener of listeners) listener();
  };

  const keep = (answer: DocAgentRunDetailShown) => {
    detail = { stamp: stampOf(answer.run), marks: marksOf(answer) };
    all = all.map((run) => (run.id === answer.run.id ? answer.run : run));
  };

  /** Reads where the open run's changes are, unless they are here. */
  const readOpen = async (): Promise<void> => {
    detailRead += 1;
    const mine = detailRead;
    const open = all.find(({ id }) => id === view.openRunId);
    if (open === undefined || detail?.stamp === stampOf(open)) return;
    const answer = await source
      .read(open.id)
      .catch(() => ({ status: "error" as const, message: notDone }));
    if (isStopped || mine !== detailRead || view.openRunId !== open.id) return;
    const isOld = answer.status === "done" && isOlder(answer.value.run, open);
    if (answer.status === "done" && !isOld) {
      keep(answer.value);
      show({});
    } else if (detail?.stamp.startsWith(open.id) !== true) {
      const message = answer.status === "error" ? answer.message : notDone;
      show({ openRunId: null, problem: { runId: open.id, message } });
    }
  };

  const refresh = async (): Promise<void> => {
    if (isListing) {
      isListedAgain = true;
      return;
    }
    isListing = true;
    do {
      isListedAgain = false;
      const startedAt = version;
      const answer = await source.list().catch(() => null);
      if (isStopped) {
        isListing = false;
        return;
      }
      if (startedAt !== version) {
        isListedAgain = true;
      } else if (answer?.status === "done") {
        // One that can't be read now is read with the next notice; what is shown stays.
        all = answer.value.runs;
        show({});
        void readOpen();
      }
    } while (isListedAgain);
    isListing = false;
  };

  return {
    get: (): DocAgentRunsView => view,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Reads the list again: when the doc opens, and when it may be another now. */
    refresh,

    /** Shows a run's changes in the doc, or no run's. */
    open: async (runId: string | null): Promise<void> => {
      show({ openRunId: runId, problem: null });
      await readOpen();
    },

    /** Takes back what nobody edited since, for everyone. */
    undo: async (runId: string): Promise<void> => {
      if (view.busyRunId !== null) return;
      show({ busyRunId: runId, problem: null });
      const answer = await source
        .undo(runId)
        .catch(() => ({ status: "error" as const, message: notDone }));
      if (isStopped) return;
      version += 1;
      detailRead += 1;
      if (answer.status === "done") {
        keep(answer.value);
        show({ busyRunId: null, openRunId: null });
      } else {
        show({ busyRunId: null, problem: { runId, message: answer.message } });
      }
      await refresh();
    },

    /** Closes a run's line, for this person alone. */
    close: (runId: string): void => {
      const kept = new Set(all.map(({ id }) => id));
      const run = all.find(({ id }) => id === runId);
      if (run === undefined) return;
      closed = {
        // The server lets go of old runs, and so does this.
        ...Object.fromEntries(Object.entries(closed).filter(([id]) => kept.has(id))),
        [runId]: run.changedAt,
      };
      source.saveClosed(closed);
      show(view.openRunId === runId ? { openRunId: null, problem: null } : { problem: null });
    },

    /** Reads the list as the doc opens; also after a `stop`. */
    start: (): Promise<void> => {
      isStopped = false;
      return refresh();
    },

    /** Nothing that is still being read changes what shows. */
    stop: (): void => {
      isStopped = true;
      detailRead += 1;
      listeners.clear();
    },
  };
};

export type DocAgentRuns = ReturnType<typeof makeDocAgentRuns>;

/** The most docs an app keeps closed lines of in a workspace: the oldest go first. */
const mostClosedDocs = 200;

const readClosed = (value: unknown): ClosedDocAgentRuns =>
  typeof value === "object" && value !== null
    ? Object.fromEntries(
        Object.entries(value).filter(
          (entry): entry is [string, string] =>
            typeof entry[1] === "string" && !Number.isNaN(Date.parse(entry[1])),
        ),
      )
    : {};

type ClosedByDoc = ReadonlyArray<readonly [docId: string, closed: ClosedDocAgentRuns]>;

/** The closed lines of a workspace's docs, from the text {@link withClosedDocAgentRuns} made; none of any other. */
const readClosedByDoc = (text: string | null | undefined): ClosedByDoc => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text ?? "[]");
  } catch {
    return [];
  }
  return Array.isArray(parsed)
    ? parsed.flatMap((each: unknown) =>
        Array.isArray(each) && typeof each[0] === "string"
          ? [[each[0], readClosed(each[1])] as const]
          : [],
      )
    : [];
};

export const closedDocAgentRunsIn = (
  text: string | null | undefined,
  docId: string,
): ClosedDocAgentRuns => readClosedByDoc(text).find(([id]) => id === docId)?.[1] ?? {};

/** What an app saves for a workspace once the person closed `closed` in the doc. */
export const withClosedDocAgentRuns = (
  text: string | null | undefined,
  docId: string,
  closed: ClosedDocAgentRuns,
): string =>
  JSON.stringify(
    [...readClosedByDoc(text).filter(([id]) => id !== docId), [docId, closed]].slice(
      -mostClosedDocs,
    ),
  );
