import type { StudioChat } from "@zeke/shared";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { selectGitBackedChatId } from "./studioGitReview.ts";
import { studioStore, useStudioStore } from "./studioStore.ts";
import type { StudioStoreSlice, StudioStoreState } from "./studioStoreTypes.ts";
import { studioThreadForestOf, type StudioThreadNode } from "./studioThreadTree.ts";

/**
 * When the Threads pane shows. Unlike the other panes it belongs to a tree,
 * not to one thread, so it stays while the person goes from one of its
 * threads to the next. It is remembered apart for coding threads, where it
 * shares its place with Changes, and for the others, for as long as the app
 * is open; so it is kept out of Studio's scoped store, which starts over with
 * every workspace.
 */

type ThreadKind = "coding" | "other";

const openFor = createStore<Readonly<Record<ThreadKind, boolean>>>(() => ({
  coding: false,
  other: false,
}));

const kindOf = (chat: StudioChat): ThreadKind =>
  chat.codebaseId === null || chat.executionMode === "project_only" ? "other" : "coding";

/** The main thread over the open thread, while there is more than one in its tree. */
export const openStudioTree = (s: StudioStoreState): StudioThreadNode | null => {
  if (s.activeView !== "chats" || s.selectedChatId === null) return null;
  const forest = studioThreadForestOf(s);
  const mainId = forest.places.get(s.selectedChatId)?.mainId;
  const main = mainId === undefined ? undefined : forest.byId.get(mainId);
  return main === undefined || main.children.length === 0 ? null : main;
};

/** The open thread's kind, or `null` while it has no tree to show. */
const openKind = (s: StudioStoreState): ThreadKind | null => {
  if (s.selectedChatId === null || openStudioTree(s) === null) return null;
  const node = studioThreadForestOf(s).byId.get(s.selectedChatId);
  return node === undefined ? null : kindOf(node.summary.chat);
};

/** The open thread, while its changes show beside it. */
export const selectShownDiffChatId = (s: StudioStoreSlice): string | null => {
  const chatId = selectGitBackedChatId(s);
  return chatId !== null && s.diffPane?.chatId === chatId ? chatId : null;
};

const otherPaneShows = (s: StudioStoreSlice): boolean =>
  s.previewTarget !== null ||
  s.prPanelChatId === s.selectedChatId ||
  s.filesDrawerChatId === s.selectedChatId ||
  selectShownDiffChatId(s) !== null;

/** Whether the pane shows: open for this kind of thread, and no other pane over it. */
export const useStudioThreadsPaneShows = (): boolean => {
  const kind = useStudioStore(openKind);
  const isCovered = useStudioStore(otherPaneShows);
  const isOpen = useStore(openFor, (state) => kind !== null && state[kind]);
  return isOpen && !isCovered;
};

/** The same at this moment, for something the person just did. */
export const isStudioThreadsPaneShown = (): boolean => {
  const s = studioStore.getState();
  const kind = openKind(s);
  return kind !== null && openFor.getState()[kind] && !otherPaneShows(s);
};

const remember = (isOpen: boolean): void => {
  const kind = openKind(studioStore.getState());
  if (kind !== null) openFor.setState({ [kind]: isOpen });
};

/** Shows the pane beside the open thread, in the place of any other. */
export const openStudioThreadsPane = (): void => {
  const { previewTarget, actions } = studioStore.getState();
  if (previewTarget !== null) actions.closeFilePreview();
  actions.closeDiffPane();
  actions.closePrPanel();
  actions.closeFilesDrawer();
  remember(true);
};

export const closeStudioThreadsPane = (): void => remember(false);

/** Before the pane goes: the keyboard, if it is in there, moves to the button that opens it. */
export const leaveStudioWorkPane = (): void => {
  if (document.activeElement?.closest("[data-studio-work-pane]") != null) {
    document.querySelector<HTMLElement>("[data-studio-threads-button]")?.focus();
  }
};

/** Closes what is beside the thread, whether its changes or its tree show there. */
export const closeStudioWorkPane = (): void => {
  leaveStudioWorkPane();
  studioStore.getState().actions.closeDiffPane();
  closeStudioThreadsPane();
};

let threadInSight: string | null = null;

/**
 * Closes the pane when another thread is opened, from anywhere, and the pane
 * would lie over it. Call it whenever the thread or the room for both changes;
 * without a new thread it does nothing, so the pane can still be opened there.
 */
export const makeRoomForStudioThread = (chatId: string | null, isCompact: boolean): void => {
  if (chatId === threadInSight) return;
  threadInSight = chatId;
  const { coding, other } = openFor.getState();
  if (!isCompact || (!coding && !other)) return;
  leaveStudioWorkPane();
  openFor.setState({ coding: false, other: false });
};

/** Goes to another thread of the tree; the pane stays, whatever kind that one is. */
export const openThreadFromStudioPane = (chatId: string, keepsPane: boolean): void => {
  const { selectedChatId, actions } = studioStore.getState();
  if (!keepsPane) closeStudioThreadsPane();
  if (chatId === selectedChatId) return;
  void actions.selectChat(chatId);
  if (keepsPane) openStudioThreadsPane();
  else closeStudioThreadsPane();
};

export const resetStudioThreadsPaneForTests = (): void => {
  openFor.setState({ coding: false, other: false }, true);
  threadInSight = null;
};
