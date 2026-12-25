import { studioStore } from "./studioStore.ts";
import { newChatDraftKey } from "./studioStoreTypes.ts";

/** Starter prompts the composer is filled with; the person edits before sending. */
export const studioStarterPrompts = {
  deck: "Draft a 6-slide deck about ",
  sheet: "Build a spreadsheet that tracks ",
  brief: "Write a one-page brief about ",
} as const;

/** Whether a draft holds nothing the person wrote: empty, or a starter as it was filled in. */
export const isUntouchedStudioDraft = (draft: string) =>
  draft.trim() === "" || Object.values(studioStarterPrompts).some((prompt) => prompt === draft);

/** Puts the caret at the end of Studio's message box, where there is one. */
export const focusStudioMessageBox = () => {
  // The message box is in the page on the next frame.
  requestAnimationFrame(() => {
    const box = document.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Message Studio"]',
    );
    if (box !== null) {
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
    }
  });
};

/**
 * Opens a new Studio thread, in no project, with `text` in its message box
 * for the person to send: which AI, project and permissions it runs with
 * are theirs to see first. Words already waiting there stay, above it.
 */
export function draftStudioThread(text: string) {
  const { actions, draftsByChat } = studioStore.getState();
  const waiting = draftsByChat[newChatDraftKey] ?? "";
  actions.startNewChat(null);
  actions.setDraft(
    null,
    isUntouchedStudioDraft(waiting) || waiting === text ? text : `${waiting}\n\n${text}`,
  );
  focusStudioMessageBox();
}
