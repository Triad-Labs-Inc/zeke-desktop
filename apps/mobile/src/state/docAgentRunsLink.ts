import {
  type DocAgentChangeMark,
  type DocAgentRuns,
  type DocAgentRunShown,
  type DocAgentRunsView,
  makeDocAgentRuns,
  noDocAgentRuns,
} from "@zeke/shared/docAgentRunsView";
import { docAgentUndoWaitsWords } from "@zeke/shared/docAgentRunWords";
import type { DocCommentResult, DocServices } from "./docServices.ts";

/**
 * What agents changed in the open doc or whiteboard of a Space, for the lines under its
 * header (`DocAgentRunsStrip.tsx`) and the page, which draws the
 * changes of the one being looked at. What shows when is decided for the
 * desktop and the phone together, in `docAgentRunsView.ts`. Read again when
 * the doc's room says so, and when the phone is back online.
 */

export type DocAgentRunServices = Pick<
  DocServices,
  | "listDocAgentRuns"
  | "getDocAgentRun"
  | "undoDocAgentRun"
  | "onDocAgentRunsChanged"
  | "closedDocAgentRuns"
  | "keepClosedDocAgentRuns"
>;

export interface DocAgentRunAccess {
  /** A prose doc or a whiteboard in a Space, which the person may open: no other has any. */
  readonly isInSpace: boolean;
  /** Only those who may edit get the earlier wording, so another role asks anew. */
  readonly canEdit: boolean;
}

const noop = () => undefined;

const answerOf = <A>(result: DocCommentResult<A>) =>
  result.ok
    ? { status: "done" as const, value: result.value }
    : { status: "error" as const, message: result.problem };

export const createDocAgentRunsLink = ({
  docId,
  services,
  draw,
  reveal,
  beforeUndo,
}: {
  readonly docId: string;
  readonly services: DocAgentRunServices;
  /** Has the page draw these changes, and no others. */
  readonly draw: (marks: ReadonlyArray<DocAgentChangeMark>) => void;
  /** `run` was opened, and its changes are drawn: whether they are brought into view is the page's. */
  readonly reveal: (run: DocAgentRunShown) => void;
  /** Whether the doc's room has every edit made here: an Undo keeps only edits it knows of. */
  readonly beforeUndo: () => Promise<boolean>;
}) => {
  const listeners = new Set<() => void>();
  let access: DocAgentRunAccess = { isInSpace: false, canEdit: false };
  let isStarted = false;
  let runs: DocAgentRuns | null = null;
  let stopHearing: () => void = noop;
  /** Tells one opening from the next, while the phone's store is read. */
  let opening = 0;
  let drawn = noDocAgentRuns.marks;
  let scrolledTo: string | null = null;

  const view = (): DocAgentRunsView => runs?.get() ?? noDocAgentRuns;

  const changed = () => {
    const { marks, openRunId, runs: listed } = view();
    if (marks !== drawn) {
      drawn = marks;
      draw(marks);
    }
    if (openRunId === null) scrolledTo = null;
    else if (openRunId !== scrolledTo && marks.length > 0) {
      scrolledTo = openRunId;
      const run = listed.find(({ id }) => id === openRunId);
      if (run !== undefined) reveal(run);
    }
    for (const listener of listeners) listener();
  };

  const close = () => {
    opening += 1;
    stopHearing();
    stopHearing = noop;
    if (runs === null) return;
    runs.stop();
    runs = null;
    changed();
  };

  const open = async () => {
    opening += 1;
    const mine = opening;
    const closed = await services.closedDocAgentRuns(docId);
    if (mine !== opening) return;
    const opened = makeDocAgentRuns({
      list: async () => answerOf(await services.listDocAgentRuns(docId)),
      read: async (runId) => answerOf(await services.getDocAgentRun(docId, runId)),
      undo: async (runId) =>
        (await beforeUndo())
          ? answerOf(await services.undoDocAgentRun(docId, runId))
          : { status: "error", message: docAgentUndoWaitsWords },
      closed,
      saveClosed: (next) => services.keepClosedDocAgentRuns(docId, next),
    });
    runs = opened;
    opened.subscribe(changed);
    stopHearing = services.onDocAgentRunsChanged((changedDocId) => {
      if (changedDocId === null || changedDocId === docId) void opened.refresh();
    });
    await opened.refresh();
  };

  return {
    view,

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    setAccess: (next: DocAgentRunAccess) => {
      if (next.isInSpace === access.isInSpace && next.canEdit === access.canEdit) return;
      access = next;
      if (!isStarted) return;
      close();
      if (access.isInSpace) void open();
    },

    start: () => {
      isStarted = true;
      if (access.isInSpace) void open();
    },

    stop: () => {
      isStarted = false;
      close();
    },

    /** A new page draws the changes the last one did. */
    pageEnded: () => {
      if (drawn.length > 0) draw(drawn);
    },

    /** Shows a run's changes in the doc, or no run's. */
    show: (runId: string | null) => {
      void runs?.open(runId);
    },
    undo: (runId: string) => {
      void runs?.undo(runId);
    },
    /** Closes a run's line, for this person alone. */
    dismiss: (runId: string) => runs?.close(runId),
  };
};

export type DocAgentRunsLink = ReturnType<typeof createDocAgentRunsLink>;
