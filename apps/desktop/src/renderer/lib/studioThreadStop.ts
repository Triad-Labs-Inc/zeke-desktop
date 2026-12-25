import { studioThreadTitle } from "./studioProjects.ts";
import { studioStore } from "./studioStore.ts";
import { studioThreadCountWords, type StudioThreadNode } from "./studioThreadTree.ts";

/**
 * Stopping a thread from one of its rows, or a whole tree from its main
 * thread. Everything inside the thread stops with it, so Stop is also there
 * while only threads inside are at work, as it is in the message box.
 */

const atWorkInside = ({ inside }: StudioThreadNode): number => inside.running + inside.queued;

export const canStopStudioThread = (node: StudioThreadNode): boolean => {
  const { activeRunStatus } = node.summary;
  return activeRunStatus !== "cancelling" && (activeRunStatus !== null || atWorkInside(node) > 0);
};

/** What Stop does to a thread, for a screen reader: "Stop Landing page and 2 threads inside". */
export const studioStopThreadLabel = (node: StudioThreadNode): string => {
  const title = studioThreadTitle(node.summary.chat);
  const inside = atWorkInside(node);
  if (inside === 0) return `Stop ${title}`;
  const threads = `${studioThreadCountWords(inside)} inside`;
  return node.summary.activeRunStatus === null
    ? `Stop ${threads} ${title}`
    : `Stop ${title} and ${threads}`;
};

export const stopStudioThread = (chatId: string): void => {
  void studioStore.getState().actions.stopThread(chatId);
};
