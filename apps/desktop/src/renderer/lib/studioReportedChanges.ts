import type { StudioChat } from "@zeke/shared";
import { isGitBackedChat } from "./studioGitReview.ts";
import { studioStore } from "./studioStore.ts";

/**
 * Reads what a thread changed once its work is over, for a report on screen
 * that says how many files that is. One read for each piece of work, however
 * many parts of the window ask, and none for what was over before.
 */

const askedAt = new Map<string, number>();

export const readStudioChangesSince = (chat: StudioChat, sinceMs: number): void => {
  const state = studioStore.getState();
  const { chatId } = chat;
  if (!isGitBackedChat(state, chat)) return;
  const known = state.diffSummaries[chatId];
  if (known !== undefined && Date.parse(known.inspectedAt) > sinceMs) return;
  if ((askedAt.get(chatId) ?? Number.NEGATIVE_INFINITY) >= sinceMs) return;
  askedAt.set(chatId, Date.now());
  void state.actions.refreshDiffSummary(chatId);
};

export const resetStudioReportedChangesForTests = (): void => {
  askedAt.clear();
};
