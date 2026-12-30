import type { StudioMessage, StudioThreadMessage } from "@zeke/shared";
import { generatedUiQuestions, readSavedGeneratedUi } from "@zeke/shared/generatedUi";
import {
  isStudioRepositoryQuestion,
  savedStudioQuestion,
  studioRepositoryQuestionText,
  type StudioThreadQuestion,
} from "@zeke/shared/studioQuestions";
import { isStudioSpaceEditQuestion } from "@zeke/shared/studioSpaceEdits";
import { isStudioSendQuestion } from "@zeke/shared/studioWorkspaceSends";
import { isThreadMessageFromPerson } from "@zeke/shared/studioState";
import type { StudioChatPage, StudioChatSummary } from "../../studioIpc.ts";
import { studioThreadTitle } from "./studioProjects.ts";

/** What the window works out about agents' questions. Pure. */

/**
 * A question's title, or its first words when it has none. The agent's own text, but for the
 * questions about a repo, about sending a message and about editing a doc.
 */
export const studioQuestionTitle = (
  question: Pick<StudioThreadMessage, "payload"> & Partial<Pick<StudioThreadMessage, "body">>,
): string => {
  if (isStudioSendQuestion(question) || isStudioSpaceEditQuestion(question)) {
    return question.body?.split("\n")[0] ?? "";
  }
  if (isStudioRepositoryQuestion(question)) {
    return studioRepositoryQuestionText;
  }
  const reading = readSavedGeneratedUi(savedStudioQuestion(question));
  if (reading.status === "plain") {
    return reading.words.lines[0]?.split("\n")[0]?.slice(0, 200) ?? "";
  }
  const heading = Object.values(reading.spec.elements).find(({ type }) => type === "Heading");
  return heading?.type === "Heading"
    ? heading.props.text
    : (generatedUiQuestions(reading.spec)[0]?.props.label ?? "");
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

export interface StudioQuestionGroups {
  /** By the run that asked; `""` for a question that names none. */
  readonly groups: ReadonlyMap<string, StudioQuestionGroup>;
  /** The person's answers, which show at their questions. */
  readonly answerIds: ReadonlySet<string>;
  /** Whether an answer of the person's has not reached the agent yet. */
  readonly isAnswerWaiting: boolean;
}

/** A thread's questions by the run that asked them. Apart from their places, as words that stream in change nothing here. */
export const groupStudioQuestions = (
  questions: ReadonlyArray<StudioThreadQuestion> | undefined,
  threadMessagesByRun: StudioChatPage["threadMessagesByRun"],
): StudioQuestionGroups => {
  const byRun = Map.groupBy(questions ?? [], ({ question }) => question.fromRunId ?? "");
  const answerIds = new Set<string>();
  for (const { answer } of questions ?? []) {
    if (answer !== null && isThreadMessageFromPerson(answer)) answerIds.add(answer.id);
  }
  const waiting = new Set(answerIds);
  if (waiting.size > 0) {
    for (const message of Object.values(threadMessagesByRun ?? {}).flat()) {
      waiting.delete(message.id);
    }
  }
  return {
    groups: new Map(
      [...byRun].map(([runId, entries]) => [runId, { key: `questions ${runId}`, entries }]),
    ),
    answerIds,
    isAnswerWaiting: waiting.size > 0,
  };
};

export interface StudioQuestionPlaces {
  /** By the last message of the run that asked, under which it goes. */
  readonly afterMessage: ReadonlyMap<string, StudioQuestionGroup>;
  /** Asked by a run the conversation shows nothing of. */
  readonly unplaced: ReadonlyArray<StudioQuestionGroup>;
}

/** Where a thread's questions and their answers belong in its conversation. */
export const placeStudioQuestions = (
  groups: StudioQuestionGroups["groups"],
  messages: ReadonlyArray<Pick<StudioMessage, "messageId" | "runId">>,
): StudioQuestionPlaces => {
  const lastMessages = new Map<string, string>();
  if (groups.size > 0) {
    for (const { messageId, runId } of messages) {
      if (runId !== null) lastMessages.set(runId, messageId);
    }
  }
  const afterMessage = new Map<string, StudioQuestionGroup>();
  const unplaced: Array<StudioQuestionGroup> = [];
  for (const [runId, group] of groups) {
    const messageId = lastMessages.get(runId);
    if (messageId === undefined) unplaced.push(group);
    else afterMessage.set(messageId, group);
  }
  return { afterMessage, unplaced };
};
