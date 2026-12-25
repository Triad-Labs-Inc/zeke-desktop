import { studioThreadTitle } from "./studioProjects.ts";
import { studioStore } from "./studioStore.ts";
import { studioThreadCountWords, type StudioThreadNode } from "./studioThreadTree.ts";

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

export const canStopStudioThread = (node: StudioThreadNode): boolean => {
  const { activeRunStatus } = node.summary;
  return (
    activeRunStatus !== "cancelling" &&
    (activeRunStatus !== null || studioThreadsToStopInside(node) > 0)
  );
};

/** What Stop does to a thread, for a screen reader: "Stop Landing page and 2 threads inside". */
export const studioStopThreadLabel = (node: StudioThreadNode): string => {
  const title = studioThreadTitle(node.summary.chat);
  const inside = studioThreadsToStopInside(node);
  if (inside === 0) return `Stop ${title}`;
  const threads = `${studioThreadCountWords(inside)} inside`;
  return node.summary.activeRunStatus === null
    ? `Stop ${threads} ${title}`
    : `Stop ${title} and ${threads}`;
};

const doublePressMillis = 500;
let stopped: { readonly chatId: string; readonly at: number } | null = null;

export const stopStudioThread = (chatId: string): void => {
  stopped = { chatId, at: Date.now() };
  void studioStore.getState().actions.stopThread(chatId);
};

/** Whether a press on a thread's row is the second of two on the Stop that was over it. */
export const isRightAfterStudioStop = (chatId: string): boolean =>
  stopped?.chatId === chatId && Date.now() - stopped.at < doublePressMillis;
