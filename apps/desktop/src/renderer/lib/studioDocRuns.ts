import type { DocChangeMark } from "@zeke/doc-editor";
import type { StudioScope } from "@zeke/shared";
import {
  type StudioDocMark,
  studioDocRunWords,
  studioDocUndoWords,
} from "@zeke/shared/studioDocRuns";
import { sameStudioScope } from "@zeke/shared/studioState";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { StudioDocRun } from "../../studioIpc.ts";
import { studioProviderLabels } from "./studioModels.ts";
import { studioStore, useStudioStore } from "./studioStore.ts";
import { saveStudioFile } from "./studioWorkspaceSwitch.ts";

/**
 * The agent runs that changed a private doc, one list for the doc's own pane
 * and every reply that names it: Undo in one shows in the other at once. Main
 * keeps the record; here it is asked for again with each version of the doc
 * and whenever a run begins or ends.
 */

export interface StudioDocRunsView {
  /** The newest change first. */
  readonly runs: ReadonlyArray<StudioDocRun>;
  /** The run whose earlier wording shows in the doc. */
  readonly openRunId: string | null;
  /** The run being undone or closed. */
  readonly busyRunId: string | null;
  /** Why the last of these did not work. */
  readonly problem: { readonly runId: string; readonly message: string } | null;
}

const nothing: StudioDocRunsView = { runs: [], openRunId: null, busyRunId: null, problem: null };

interface Held {
  view: StudioDocRunsView;
  readonly listeners: Set<() => void>;
  /** Main is being asked: done once it was asked after the last request, too. */
  asking: Promise<void> | null;
  asksAgain: boolean;
}

const held = new Map<string, Held>();
const keyOf = ({ accountId, workspaceId }: StudioScope, fileId: string) =>
  JSON.stringify([accountId, workspaceId, fileId]);

const heldFor = (scope: StudioScope, fileId: string): Held => {
  const key = keyOf(scope, fileId);
  const known = held.get(key);
  if (known !== undefined) return known;
  const made: Held = { view: nothing, listeners: new Set(), asking: null, asksAgain: false };
  held.set(key, made);
  return made;
};

const show = (doc: Held, change: Partial<StudioDocRunsView>) => {
  doc.view = { ...doc.view, ...change };
  for (const listener of doc.listeners) listener();
};

const ask = async (doc: Held, scope: StudioScope, fileId: string): Promise<void> => {
  doc.asksAgain = false;
  try {
    const answer = await window.zeke.listStudioDocRuns({ fileId, expectedScope: scope });
    if (answer.ok) show(doc, { runs: answer.data });
  } catch (error: unknown) {
    console.error("Could not read what agents changed in a doc", error);
  }
};

/** Asks Main again. Asked for while it answers, it asks once more: that answer may be too old. */
const refresh = (
  scope: StudioScope,
  fileId: string,
  doc = heldFor(scope, fileId),
): Promise<void> => {
  if (doc.asking !== null) {
    doc.asksAgain = true;
    return doc.asking;
  }
  doc.asking = ask(doc, scope, fileId).then(() => {
    doc.asking = null;
    return doc.asksAgain ? refresh(scope, fileId, doc) : undefined;
  });
  return doc.asking;
};

export const useStudioDocRuns = (
  scope: StudioScope | undefined,
  /** `null` for a file that is no private doc. */
  fileId: string | null,
  versionId: string | null,
): StudioDocRunsView => {
  const activity = useStudioStore((s) =>
    fileId === null ? "" : s.activeRuns.map(({ runId, status }) => `${runId} ${status}`).join(),
  );
  const subscribe = useCallback(
    (listener: () => void) => {
      if (scope === undefined || fileId === null) return () => undefined;
      const doc = heldFor(scope, fileId);
      doc.listeners.add(listener);
      return () => {
        doc.listeners.delete(listener);
        // StrictMode and a doc that opens again subscribe once more at once.
        queueMicrotask(() => {
          if (doc.listeners.size === 0) held.delete(keyOf(scope, fileId));
        });
      };
    },
    [scope, fileId],
  );
  const view = useSyncExternalStore(subscribe, () =>
    scope === undefined || fileId === null
      ? nothing
      : (held.get(keyOf(scope, fileId))?.view ?? nothing),
  );
  const trigger = `${versionId ?? ""} ${activity}`;
  useEffect(() => {
    if (scope !== undefined && fileId !== null && trigger !== "") void refresh(scope, fileId);
  }, [scope, fileId, trigger]);
  return view;
};

/** Shows a run's earlier wording in the doc, or no run's. */
export const openStudioDocRun = (scope: StudioScope, fileId: string, runId: string | null) => {
  const doc = heldFor(scope, fileId);
  if (doc.view.openRunId !== runId) show(doc, { openRunId: runId });
};

const during = async (
  scope: StudioScope,
  fileId: string,
  runId: string,
  work: () => Promise<string | null>,
  failed: string,
) => {
  const doc = heldFor(scope, fileId);
  // A second click comes before the buttons show that the first one counts.
  if (doc.view.busyRunId !== null) return;
  show(doc, { busyRunId: runId, problem: null });
  const message = await work().catch(() => failed);
  await refresh(scope, fileId);
  show(doc, { busyRunId: null, problem: message === null ? null : { runId, message } });
  const isListed = doc.view.runs.some((run) => run.runId === runId);
  if (message !== null && !isListed && sameStudioScope(studioStore.getState().scope, scope)) {
    // Its line went, as when another app wrote the file: that alone would look as if it had worked.
    studioStore.setState({ actionError: message });
  }
};

const notUndone = "That did not work, and nothing in the doc changed. Try again.";

/**
 * Takes back what a run changed. What the person typed last is saved first, so
 * it counts as theirs. What they type while Main works on it is safe without:
 * here and in Main, merging puts back words typed in a block that went.
 */
export const undoStudioDocRun = (scope: StudioScope, fileId: string, runId: string) =>
  during(
    scope,
    fileId,
    runId,
    async () => {
      if (!(await saveStudioFile(scope, fileId))) {
        return "Your last edits could not be saved, so nothing was undone. Try again.";
      }
      const answer = await window.zeke.undoStudioDocRun({ fileId, runId, expectedScope: scope });
      if (!answer.ok) return answer.message;
      openStudioDocRun(scope, fileId, null);
      return null;
    },
    notUndone,
  );

export const closeStudioDocRun = (scope: StudioScope, fileId: string, runId: string) => {
  openStudioDocRun(scope, fileId, null);
  return during(
    scope,
    fileId,
    runId,
    async () => {
      const answer = await window.zeke.closeStudioDocRun({ fileId, runId, expectedScope: scope });
      return answer.ok ? null : answer.message;
    },
    "Could not close this. Try again.",
  );
};

/** Whether any of what the run changed can be taken back now. */
export const canUndoStudioDocRun = ({ isActive, isMaker, limit, undone, summary }: StudioDocRun) =>
  !isActive && !isMaker && limit === null && undone === null && studioDocRunWords(summary) !== "";

/** Whether an Undo took anything back. */
export const hasUndone = ({ undone }: StudioDocRun): boolean =>
  undone !== null && (undone.restored + undone.removed > 0 || undone.title === "restored");

/** How many blocks stayed as they are after an Undo. */
export const keptByUndo = ({ undone }: StudioDocRun): number =>
  undone === null ? 0 : undone.marks.length;

/** A run's line over the doc; `null` when there is nothing to say of it. */
export const studioDocRunLine = (run: StudioDocRun): string | null => {
  const name = studioProviderLabels[run.provider];
  if (run.isMaker) return null;
  if (run.isActive) return `${name} is ${run.isWaiting ? "waiting for you" : "editing"}`;
  if (run.undone !== null) return studioDocUndoWords(run.undone);
  const words = studioDocRunWords(run.summary, run.limit);
  if (words === "") return null;
  if (run.limit === null) return `${name} ${words}`;
  return `${name} ${words}. To go back, ask for the version before in its thread.`;
};

/** The runs with a line over the doc: until each is closed, or while its earlier wording shows. */
export const shownStudioDocRuns = ({ runs, openRunId }: StudioDocRunsView) =>
  runs.filter(
    (run) => (!run.isClosed || run.runId === openRunId) && studioDocRunLine(run) !== null,
  );

/** What the editor draws for these runs, the newest change first. */
export const studioDocChangeMarks = (view: StudioDocRunsView): ReadonlyArray<DocChangeMark> =>
  shownStudioDocRuns(view).flatMap((run) => {
    const isOpen = run.runId === view.openRunId;
    const by = studioProviderLabels[run.provider];
    // After Undo, only what stayed is left to show, and only when asked.
    const marks: ReadonlyArray<StudioDocMark> =
      run.undone === null ? run.marks : isOpen ? run.undone.marks : [];
    return marks.map((mark) => ({
      ...mark,
      group: run.runId,
      by,
      isOpen,
      canCopy: run.undone !== null,
    }));
  });

/** What to know before publishing a doc that agents still work on. */
export const studioDocPublishNotes = ({ runs }: StudioDocRunsView): ReadonlyArray<string> => {
  const whoIs = (isWaiting: boolean, what: string): ReadonlyArray<string> => {
    const names = new Set(
      runs
        .filter((run) => run.isActive && run.isWaiting === isWaiting)
        .map(({ provider }) => studioProviderLabels[provider]),
    );
    return names.size === 0
      ? []
      : [`${[...names].join(" and ")} ${names.size === 1 ? "is" : "are"} ${what}.`];
  };
  const said = [
    ...whoIs(false, "still editing this doc"),
    ...whoIs(true, "waiting for you and not done with this doc"),
  ];
  return said.length === 0
    ? []
    : [`${said.join(" ")} Wait for the finished version, or publish it as you see it now.`];
};

/** "changed 2 paragraphs and removed 1" as a sentence of its own, under a run's reply. */
export const studioDocRunNote = (run: StudioDocRun): string => {
  if (run.undone !== null) return studioDocUndoWords(run.undone);
  const words = studioDocRunWords(run.summary, run.limit);
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
};

/** "Show it", or "Show them": the blocks that stayed after an Undo. */
export const showKeptWords = (run: StudioDocRun, isOpen: boolean): string =>
  `${isOpen ? "Hide" : "Show"} ${keptByUndo(run) === 1 ? "it" : "them"}`;

/** Test-only. */
export const resetStudioDocRunsForTests = () => held.clear();
