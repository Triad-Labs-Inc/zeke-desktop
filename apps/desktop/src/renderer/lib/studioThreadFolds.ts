import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";

/**
 * Which main threads show the ones inside them, and which "3 done" lines are
 * open, in the sidebar and (`pane_done`) in the Threads pane: what the person last chose for each, for as long as the app is open.
 * Kept apart from Studio's scoped store, which starts over with every
 * workspace; thread ids never repeat between them.
 */

type FoldKind = "threads" | "done" | "pane_done";

const folds = createStore<Readonly<Record<string, boolean>>>(() => ({}));

const keyOf = (kind: FoldKind, chatId: string) => `${kind}:${chatId}`;

/** Whether the person has it open; `undefined` while they have not chosen. */
export const useStudioThreadFold = (kind: FoldKind, chatId: string): boolean | undefined =>
  useStore(folds, (state) => state[keyOf(kind, chatId)]);

/** Which "3 done" lines of the Threads pane the person has open, by the thread they are inside. */
export const useStudioPaneDoneFolds = (): ((chatId: string) => boolean) => {
  const chosen = useStore(folds);
  return (chatId) => chosen[keyOf("pane_done", chatId)] ?? false;
};

export const setStudioThreadFold = (kind: FoldKind, chatId: string, open: boolean): void => {
  folds.setState({ [keyOf(kind, chatId)]: open });
};

/**
 * The person went into a main thread, or one inside it: what is inside stays
 * open once they leave, unless they had folded it themselves.
 */
export const visitStudioThread = (mainId: string): void => {
  if (folds.getState()[keyOf("threads", mainId)] === undefined) {
    setStudioThreadFold("threads", mainId, true);
  }
};

export const resetStudioThreadFoldsForTests = (): void => {
  folds.setState({}, true);
};
