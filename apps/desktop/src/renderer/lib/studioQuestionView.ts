import type { StudioMessage, StudioRun, StudioThreadMessage } from "@zeke/shared";
import { generatedUiQuestions, readSavedGeneratedUi } from "@zeke/shared/generatedUi";
import { savedStudioQuestion, type StudioThreadQuestion } from "@zeke/shared/studioQuestions";
import { isThreadMessageFromPerson, studioUserStopErrorCode } from "@zeke/shared/studioState";
import type { StudioChatPage, StudioChatSummary } from "../../studioIpc.ts";
import { studioThreadTitle } from "./studioProjects.ts";

/** What the window works out about agents' questions. Pure. */

/** A question's title, or its first words when it has none. The agent's own text. */
export const studioQuestionTitle = (question: Pick<StudioThreadMessage, "payload">): string => {
  const reading = readSavedGeneratedUi(savedStudioQuestion(question));
  if (reading.status === "plain") {
    return reading.words.lines[0]?.split("\n")[0]?.slice(0, 200) ?? "";
  }
  const heading = Object.values(reading.spec.elements).find(({ type }) => type === "Heading");
  return heading?.type === "Heading"
    ? heading.props.text
    : (generatedUiQuestions(reading.spec)[0]?.props.label ?? "");
};

/**
 * Why nobody will answer a closed question: whichever came first after its
 * thread asked. The rules are the store's (`isPassedOverByRunSql` and the
 * settling of stopped runs in `studioThreadMessageOps.ts`).
 */
export const studioQuestionClosedBy = (
  question: Pick<StudioThreadMessage, "fromRunId" | "createdAt">,
  runs: ReadonlyArray<StudioRun>,
): "stopped" | "went_on" | null => {
  const asked = runs.findIndex(({ runId }) => runId === question.fromRunId);
  if (asked === -1) {
    return null;
  }
  for (const [index, run] of runs.slice(asked).entries()) {
    const isWordOfThePerson =
      index > 0 &&
      run.origin === "studio" &&
      run.recoveryOfRunId === null &&
      // One already queued when the thread asked says nothing about the question.
      run.createdAt >= question.createdAt;
    if (isWordOfThePerson) {
      return "went_on";
    }
    if (run.errorCode === studioUserStopErrorCode) {
      return "stopped";
    }
  }
  return null;
};

/** What the threads inside one thread need answered. */
export interface StudioQuestionInside {
  readonly chatId: string;
  readonly title: string;
  /** Its open questions for the person, oldest first; never none. */
  readonly questions: ReadonlyArray<StudioThreadMessage>;
}

/** The questions for the person from every thread inside a main thread, however deep, by thread. */
export const studioQuestionsInside = (
  mainChatId: string,
  questionsForPerson: ReadonlyArray<StudioThreadMessage>,
  chats: ReadonlyArray<StudioChatSummary>,
): ReadonlyArray<StudioQuestionInside> => {
  const byThread = new Map<string, Array<StudioThreadMessage>>();
  for (const question of questionsForPerson) {
    if (question.fromChatId !== null && question.fromChatId !== mainChatId) {
      const others = byThread.get(question.fromChatId);
      if (others === undefined) byThread.set(question.fromChatId, [question]);
      else others.push(question);
    }
  }
  if (byThread.size === 0) {
    return [];
  }
  const chatsById = new Map(chats.map(({ chat }) => [chat.chatId, chat]));
  return [...byThread].flatMap(([chatId, questions]) => {
    const chat = chatsById.get(chatId);
    return chat?.rootChatId === mainChatId
      ? [{ chatId, title: studioThreadTitle(chat), questions }]
      : [];
  });
};

/** What one run asked, drawn as one keyed piece of the conversation. */
export interface StudioQuestionGroup {
  /** The same wherever it stands, so its cards keep what is typed in them. */
  readonly key: string;
  readonly entries: ReadonlyArray<StudioThreadQuestion>;
}

export interface StudioQuestionPlaces {
  /** By the last message of the run that asked, under which it goes. */
  readonly afterMessage: ReadonlyMap<string, StudioQuestionGroup>;
  /** Asked by a run the conversation shows nothing of. */
  readonly unplaced: ReadonlyArray<StudioQuestionGroup>;
  readonly askingRunIds: ReadonlySet<string>;
  /** The person's answers, which show at their questions. */
  readonly answerIds: ReadonlySet<string>;
  /** Whether an answer of the person's has not reached the agent yet. */
  readonly isAnswerWaiting: boolean;
}

/** Where a thread's questions and their answers belong in its conversation. */
export const placeStudioQuestions = (
  questions: ReadonlyArray<StudioThreadQuestion> | undefined,
  messages: ReadonlyArray<Pick<StudioMessage, "messageId" | "runId">>,
  threadMessagesByRun: StudioChatPage["threadMessagesByRun"],
): StudioQuestionPlaces => {
  const byRun = new Map<string, Array<StudioThreadQuestion>>();
  const answerIds = new Set<string>();
  for (const entry of questions ?? []) {
    const runId = entry.question.fromRunId ?? "";
    const others = byRun.get(runId);
    if (others === undefined) byRun.set(runId, [entry]);
    else others.push(entry);
    if (entry.answer !== null && isThreadMessageFromPerson(entry.answer)) {
      answerIds.add(entry.answer.id);
    }
  }
  const lastMessages = new Map<string, string>();
  if (byRun.size > 0) {
    for (const { messageId, runId } of messages) {
      if (runId !== null) lastMessages.set(runId, messageId);
    }
  }
  const afterMessage = new Map<string, StudioQuestionGroup>();
  const unplaced: Array<StudioQuestionGroup> = [];
  for (const [runId, entries] of byRun) {
    const group = { key: `questions ${runId}`, entries };
    const messageId = lastMessages.get(runId);
    if (messageId === undefined) unplaced.push(group);
    else afterMessage.set(messageId, group);
  }
  const waiting = new Set(answerIds);
  if (waiting.size > 0) {
    for (const message of Object.values(threadMessagesByRun ?? {}).flat()) {
      waiting.delete(message.id);
    }
  }
  return {
    afterMessage,
    unplaced,
    askingRunIds: new Set(byRun.keys()),
    answerIds,
    isAnswerWaiting: waiting.size > 0,
  };
};
