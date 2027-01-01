import { withWordsAdded } from "./studioNewThreadDrafts.ts";
import { isStudioOnboardingActive } from "./studioOnboarding.ts";
import { isFocusNowhere } from "./studioQuestionFocus.ts";
import { studioStore } from "./studioStore.ts";
import { newChatDraftKey, type StudioStoreState } from "./studioStoreTypes.ts";

/** Starts a new thread as the sidebar's button does, ready to type. */
export const studioNewThreadShortcut = "mod+n";

export const studioMessageBox = () =>
  document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Studio"]');

/** Puts the caret at the end of Studio's message box, where there is one. */
export const focusStudioMessageBox = () => {
  // The message box is in the page on the next frame.
  requestAnimationFrame(() => {
    const box = studioMessageBox();
    if (box !== null) {
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
    }
  });
};

/**
 * Whether a new thread can start with what its message box preselects:
 * Studio is set up, its AI is known to be ready, and the message box would
 * not hold the message back.
 */
const canStartAtOnce = (state: StudioStoreState) =>
  state.snapshotLoaded &&
  !isStudioOnboardingActive(state) &&
  state.selectedModel !== "" &&
  state.capabilities.some(
    ({ provider, status }) => provider === state.selectedProvider && status === "ready",
  ) &&
  !state.sending &&
  !state.busyAction;

/**
 * Starts a new Studio thread, in no project, with `text`, as its message box
 * would send it. When something must be chosen or finished first, `text`
 * waits in the message box instead. Words already waiting there are never
 * sent with it.
 *
 * The message box takes the focus only once the thread is open, empty: a
 * second quick press on Return must not send what waits there.
 *
 * Answers whether Studio has `text` now, sent or in a message box: not when
 * the workspace changed before the thread could start.
 */
export async function startStudioThread(text: string): Promise<boolean> {
  const { actions } = studioStore.getState();
  actions.startNewChat(null);
  const state = studioStore.getState();
  if (!canStartAtOnce(state)) {
    actions.setDraft(null, withWordsAdded(state.draftsByChat[newChatDraftKey] ?? "", text));
    return true;
  }
  const started = await actions.sendPrompt(text, undefined, { fromMessageBox: false });
  if (started && isFocusNowhere()) focusStudioMessageBox();
  // A failure leaves `text` in the message box of the workspace it was sent in.
  return started || studioStore.getState().scopeGeneration === state.scopeGeneration;
}
