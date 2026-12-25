import type { StudioRun } from "@zeke/shared";
import { isTerminalRunStatus } from "@zeke/shared/studioState";
import { isStudioThreadStateOpen } from "@zeke/shared/studioThreadProgress";
import { studioThreadTitle } from "./studioProjects.ts";
import { studioStore } from "./studioStore.ts";
import { isRightAfterStudioMove } from "./studioThreadMove.ts";
import {
  studioThreadCountWords,
  studioThreadForestOf,
  type StudioThreadNode,
} from "./studioThreadTree.ts";

/**
 * Stopping a thread from one of its rows, from its message box, or a whole
 * tree from its main thread. Everything inside the thread stops with it, so
 * Stop is also there while only threads inside have work to stop.
 */

/**
 * How many threads inside one Stop ends: all that are open, as the store
 * counts them. One that waits for an approval or an answer goes too.
 */
export const studioThreadsToStopInside = ({ inside }: Pick<StudioThreadNode, "inside">): number =>
  inside.open;

/**
 * Whether the thread itself has something to stop. Without a run, a thread under another one may
 * still be open: it asked something, or was interrupted, and the one above waits for it.
 */
const canStopItself = ({ state, summary }: StudioThreadNode): boolean =>
  summary.activeRunStatus !== null ||
  (summary.chat.parentChatId !== null && isStudioThreadStateOpen(state));

export const canStopStudioThread = (node: StudioThreadNode): boolean =>
  node.summary.activeRunStatus !== "cancelling" &&
  (canStopItself(node) || studioThreadsToStopInside(node) > 0);

/** What Stop does to a thread, for a screen reader: "Stop Landing page and 2 threads inside". */
export const studioStopThreadLabel = (node: StudioThreadNode): string => {
  const title = studioThreadTitle(node.summary.chat);
  const inside = studioThreadsToStopInside(node);
  if (inside === 0) return `Stop ${title}`;
  const threads = `${studioThreadCountWords(inside)} inside`;
  return canStopItself(node) ? `Stop ${title} and ${threads}` : `Stop ${threads} ${title}`;
};

const doublePressMillis = 500;
let stopped: { readonly chatId: string; readonly isForAll: boolean; readonly at: number } | null =
  null;

/** Whether a press on a thread's row is the second of two on the Stop that was over it. */
export const isRightAfterStudioStop = (chatId: string): boolean =>
  stopped?.chatId === chatId && Date.now() - stopped.at < doublePressMillis;

/** What a thread itself has at work or in its queue, the task that Stop is for first. */
export const studioRunsInTurn = (
  activeRuns: ReadonlyArray<StudioRun>,
  chatId: string,
): ReadonlyArray<StudioRun> =>
  activeRuns
    .filter((run) => run.chatId === chatId && !isTerminalRunStatus(run.status))
    .toSorted(
      (a, b) =>
        Number(a.status === "queued") - Number(b.status === "queued") ||
        a.createdAt.localeCompare(b.createdAt) ||
        a.runId.localeCompare(b.runId),
    );

/**
 * `isForAll` for a Stop of the whole tree, whatever its threads are at. Any other is aimed at the
 * task the thread shows, so one that takes its place meanwhile is left alone. The second of two
 * quick presses does nothing: it would be aimed at what the first one let go next.
 */
export const stopStudioThread = (chatId: string, isForAll = false): void => {
  if (isRightAfterStudioMove(chatId)) return;
  if (stopped?.isForAll === isForAll && isRightAfterStudioStop(chatId)) return;
  stopped = { chatId, isForAll, at: Date.now() };
  const state = studioStore.getState();
  const runId = isForAll ? undefined : studioRunsInTurn(state.activeRuns, chatId)[0]?.runId;
  const node = studioThreadForestOf(state).byId.get(chatId);
  const withInside = node !== undefined && studioThreadsToStopInside(node) > 0;
  const seen = runId === undefined ? undefined : { runId, withInside };
  void state.actions.stopThread(chatId, seen, isForAll);
};

export const resetStudioThreadStopForTests = (): void => {
  stopped = null;
};
