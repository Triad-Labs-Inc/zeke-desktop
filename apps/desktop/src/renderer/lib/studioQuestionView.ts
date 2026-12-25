import type { StudioMessage, StudioRun, StudioThreadMessage } from "@zeke/shared";
import { generatedUiQuestions, readSavedGeneratedUi } from "@zeke/shared/generatedUi";
import { savedStudioQuestion, type StudioThreadQuestion } from "@zeke/shared/studioQuestions";
import { isThreadMessageFromPerson } from "@zeke/shared/studioState";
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

/** Why nobody will answer a closed question: whichever came first after its thread asked. */
export const studioQuestionClosedBy = (
  question: Pick<StudioThreadMessage, "fromRunId">,
  runs: ReadonlyArray<StudioRun>,
): "stopped" | "went_on" | null => {
  const asked = runs.findIndex(({ runId }) => runId === question.fromRunId);
  if (asked === -1) {
    return null;
  }
  for (const [index, run] of runs.slice(asked).entries()) {
    if (index > 0 && run.origin !== "delegation") {
      return "went_on";
    }
    if (run.status === "cancelled") {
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

export interface StudioQuestionPlaces {
  /** By the run that asked. */
  readonly byRun: ReadonlyMap<string, ReadonlyArray<StudioThreadQuestion>>;
  /** Asked by a run the conversation shows nothing of. */
  readonly unplaced: ReadonlyArray<StudioThreadQuestion>;
  /** The person's answers, which show at their questions. */
  readonly answerIds: ReadonlySet<string>;
  /** Whether an answer of the person's has not reached the agent yet. */
  readonly isAnswerWaiting: boolean;
}

/** Where a thread's questions and their answers belong in its conversation. */
export const placeStudioQuestions = (
  questions: ReadonlyArray<StudioThreadQuestion> | undefined,
  messages: ReadonlyArray<Pick<StudioMessage, "runId">>,
  threadMessagesByRun: StudioChatPage["threadMessagesByRun"],
): StudioQuestionPlaces => {
  const byRun = new Map<string, Array<StudioThreadQuestion>>();
  const unplaced: Array<StudioThreadQuestion> = [];
  const answerIds = new Set<string>();
  if (questions !== undefined && questions.length > 0) {
    const shownRuns = new Set(messages.map(({ runId }) => runId));
    for (const entry of questions) {
      const { fromRunId } = entry.question;
      if (fromRunId === null || !shownRuns.has(fromRunId)) {
        unplaced.push(entry);
      } else {
        byRun.set(fromRunId, [...(byRun.get(fromRunId) ?? []), entry]);
      }
      if (entry.answer !== null && isThreadMessageFromPerson(entry.answer)) {
        answerIds.add(entry.answer.id);
      }
    }
  }
  const waiting = new Set(answerIds);
  if (waiting.size > 0) {
    for (const message of Object.values(threadMessagesByRun ?? {}).flat()) {
      waiting.delete(message.id);
    }
  }
  return { byRun, unplaced, answerIds, isAnswerWaiting: waiting.size > 0 };
};
