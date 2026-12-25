import { isEditableTarget } from "./editableTarget.ts";
import { modalDialogIsOpen } from "./modalDialog.ts";

/**
 * Where the keyboard goes around agents' questions, and which of them a
 * screen reader was told of. An open question's card carries its id in
 * `data-studio-question`.
 */

const openCards = (): ReadonlyArray<HTMLElement> => [
  ...document.querySelectorAll<HTMLElement>("[data-studio-question]"),
];

export const isFocusNowhere = (): boolean =>
  document.activeElement === null || document.activeElement === document.body;

/** What is heard of a question inside another thread: that it is there, not what it asks. */
export const insideKey = (questionId: string): string => `inside ${questionId}`;

/** Heard already, by the focus landing on it or from the live region: once while it is open. */
const heard = new Set<string>();

/** Whether this is the first anyone hears of `key`; from then on it is not. */
export const isFirstHeard = (key: string): boolean => {
  const isFirst = !heard.has(key);
  heard.add(key);
  return isFirst;
};

/** Closed questions: one that is opened again is news again. */
export const forgetHeard = (questionIds: Iterable<string>): void => {
  for (const id of questionIds) {
    heard.delete(id);
    heard.delete(insideKey(id));
  }
};

/** A question somebody asked to see whose thread is still opening. */
let wanted: { readonly questionId: string; readonly chatId: string } | null = null;

/** Moves to a question's card in the open thread. */
export const goToStudioQuestion = (questionId: string): void =>
  openCards()
    .find((each) => each.dataset["studioQuestion"] === questionId)
    ?.focus();

/** Moves to a question once its thread, which is about to open, shows it. */
export const wantStudioQuestion = (questionId: string, chatId: string): void => {
  wanted = { questionId, chatId };
};

/** Another thread was opened instead: nobody waits for that question any more. */
export const keepWantedStudioQuestionIn = (openChatId: string | null): void => {
  if (wanted?.chatId !== openChatId) wanted = null;
};

/**
 * A question's card has appeared. The focus goes to it when the person asked
 * to see it, or when it was nowhere; never away from what they are doing.
 */
export const meetStudioQuestion = (questionId: string, card: HTMLElement): (() => void) => {
  if (wanted?.questionId === questionId) {
    wanted = null;
    if (isEditableTarget(document.activeElement)) return () => undefined;
    isFirstHeard(questionId);
    // After the conversation has scrolled to its end, as it does when it opens.
    const frame = requestAnimationFrame(() => {
      if (!isEditableTarget(document.activeElement)) card.focus();
    });
    return () => cancelAnimationFrame(frame);
  }
  if (!heard.has(questionId) && isFocusNowhere() && !modalDialogIsOpen()) {
    card.focus({ preventScroll: true });
    if (document.activeElement === card) isFirstHeard(questionId);
  }
  return () => undefined;
};

/** After an answer: on to the next open question, or back to the message box. */
export const leaveStudioQuestion = (): void => {
  const next =
    openCards()[0] ?? document.querySelector<HTMLElement>('textarea[aria-label="Message Studio"]');
  next?.focus();
};

export const resetStudioQuestionFocusForTests = (): void => {
  heard.clear();
  wanted = null;
};
