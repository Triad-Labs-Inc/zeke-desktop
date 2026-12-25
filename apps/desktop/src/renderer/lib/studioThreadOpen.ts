import { expectStudioArrival } from "./studioConversationPlace.ts";
import { wantStudioQuestion } from "./studioQuestionFocus.ts";
import { studioStore } from "./studioStore.ts";
import { isStudioThreadsPaneShown, openThreadFromStudioPane } from "./studioThreadsPane.ts";

/**
 * Goes to another thread from inside a conversation or its header: a card's
 * row, a report, the button to the thread above. The Threads pane stays if
 * it shows, whatever kind of thread that one is.
 *
 * Going into a thread shows its end, or the question it asks the person if it
 * waits for one. Going back shows the place the person left it at.
 */

const doublePressMillis = 400;
let wentAt = Number.NEGATIVE_INFINITY;

/** The second press of two quick ones, on whatever took the place of what was pressed. */
const isSecondPress = (): boolean => Date.now() - wentAt < doublePressMillis;

/** For a button that an Open takes the place of: a second quick press opens nothing. */
export const holdStudioThreadOpen = (): void => {
  wentAt = Date.now();
};

const show = (chatId: string): void => {
  wentAt = Date.now();
  if (isStudioThreadsPaneShown()) openThreadFromStudioPane(chatId, true);
  else void studioStore.getState().actions.selectChat(chatId);
};

/** Without a look at how quick it is, for the title bar: two presses there are two steps. */
export const stepIntoStudioThread = (chatId: string): void => {
  const question = studioStore
    .getState()
    .questionsForPerson.find(({ fromChatId }) => fromChatId === chatId);
  if (question === undefined) expectStudioArrival({ kind: "into", chatId });
  // Its card takes the keyboard as it appears.
  else wantStudioQuestion(question.id, chatId);
  show(chatId);
};

export const stepBackToStudioThread = (chatId: string): void => {
  const { activeView, selectedChatId } = studioStore.getState();
  expectStudioArrival({
    kind: "back",
    chatId,
    from: activeView === "chats" ? selectedChatId : null,
  });
  show(chatId);
};

export const openStudioThread = (chatId: string): void => {
  if (!isSecondPress()) stepIntoStudioThread(chatId);
};

export const returnToStudioThread = (chatId: string): void => {
  if (!isSecondPress()) stepBackToStudioThread(chatId);
};

/** The same, with what it changed beside it. */
export const openStudioThreadChanges = (chatId: string): void => {
  if (isSecondPress()) return;
  stepIntoStudioThread(chatId);
  studioStore.getState().actions.openDiffPane(chatId);
};

/** The same, with its files beside it. */
export const openStudioThreadFiles = (chatId: string): void => {
  if (isSecondPress()) return;
  stepIntoStudioThread(chatId);
  studioStore.getState().actions.openFilesDrawer(chatId);
};

export const resetStudioThreadOpenForTests = (): void => {
  wentAt = Number.NEGATIVE_INFINITY;
};
