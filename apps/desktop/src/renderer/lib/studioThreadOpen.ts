import { studioStore } from "./studioStore.ts";
import { isStudioThreadsPaneShown, openThreadFromStudioPane } from "./studioThreadsPane.ts";

/**
 * Goes to another thread from inside a conversation or its header: a card's
 * row, a report, the button to the thread above. The Threads pane stays if
 * it shows, whatever kind of thread that one is. A thread that waits for an
 * answer opens at its end, where its question is; the way to one question's
 * own card belongs here.
 */
export const openStudioThread = (chatId: string): void => {
  if (isStudioThreadsPaneShown()) openThreadFromStudioPane(chatId, true);
  else void studioStore.getState().actions.selectChat(chatId);
};

/** The same, with what it changed beside it. */
export const openStudioThreadChanges = (chatId: string): void => {
  openStudioThread(chatId);
  studioStore.getState().actions.openDiffPane(chatId);
};

/** The same, with its files beside it. */
export const openStudioThreadFiles = (chatId: string): void => {
  openStudioThread(chatId);
  studioStore.getState().actions.openFilesDrawer(chatId);
};
