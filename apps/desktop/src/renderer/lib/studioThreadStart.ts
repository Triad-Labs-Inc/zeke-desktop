import { withWordsAdded } from "./studioNewThreadDrafts.ts";
import { isStudioOnboardingActive } from "./studioOnboarding.ts";
import { isFocusNowhere } from "./studioQuestionFocus.ts";
import { studioStore } from "./studioStore.ts";
import { newChatDraftKey, type StudioStoreState } from "./studioStoreTypes.ts";

const messageBoxSelector = 'textarea[aria-label="Message Studio"]';

/** Puts the caret at the end of Studio's message box, where there is one. */
export const focusStudioMessageBox = () => {
  // The message box is in the page on the next frame.
  requestAnimationFrame(() => {
    const box = document.querySelector<HTMLTextAreaElement>(messageBoxSelector);
    if (box !== null) {
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
    }
  });
};

/** As long as a slow double press takes. */
const secondPressMs = 500;

const dropReturnInMessageBox = (event: KeyboardEvent) => {
  if (
    event.key === "Enter" &&
    event.target instanceof Element &&
    event.target.matches(messageBoxSelector)
  ) {
    event.preventDefault();
    event.stopPropagation();
  }
};

/** The second of two quick presses on Return must not send what the message box holds. */
const dropSecondReturn = () => {
  const target = window;
  target.addEventListener("keydown", dropReturnInMessageBox, true);
  setTimeout(
    () => target.removeEventListener("keydown", dropReturnInMessageBox, true),
    secondPressMs,
  );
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
 */
export async function startStudioThread(text: string) {
  dropSecondReturn();
  const { actions } = studioStore.getState();
  actions.startNewChat(null);
  const state = studioStore.getState();
  if (canStartAtOnce(state)) {
    // A failure leaves `text` in the message box, and the page says why.
    await actions.sendPrompt(text, undefined, { fromMessageBox: false });
    if (isFocusNowhere()) focusStudioMessageBox();
    return;
  }
  actions.setDraft(null, withWordsAdded(state.draftsByChat[newChatDraftKey] ?? "", text));
  focusStudioMessageBox();
}
