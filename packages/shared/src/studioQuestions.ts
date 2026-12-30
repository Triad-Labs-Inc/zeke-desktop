import type { StudioThreadMessage } from "./DesktopStudio.ts";
import {
  type GeneratedUiAnswers,
  type GeneratedUiSpec,
  type SavedGeneratedUi,
  saveGeneratedUi,
} from "./generatedUi.ts";

/**
 * What an agent asked, and what came back: the `payload` of a `question` and
 * of an `answer` among a thread's messages. Their `body` holds the same in
 * words. Effect-free, for the window and main alike.
 */

export interface StudioQuestionPayload {
  readonly ui: SavedGeneratedUi;
}

export const studioQuestionPayload = (spec: GeneratedUiSpec): StudioQuestionPayload => ({
  ui: saveGeneratedUi(spec),
});

/** What `about: "repository"` asks. The words and the choices are Zeke's, so no agent can dress up a question as this one. */
export const studioRepositoryQuestionText = "Which repo is this for?";

const repositoryQuestionKind = "repository";

/** Only main saves this, and it holds nothing an agent wrote. */
export const studioRepositoryQuestionPayload = { app: repositoryQuestionKind } as const;

const fieldOf = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined;

/** The layout as it was saved, to give to `readSavedGeneratedUi` or `<GeneratedQuestion saved>`. */
export const savedStudioQuestion = (question: Pick<StudioThreadMessage, "payload">): unknown =>
  fieldOf(question.payload, "ui");

/** Whether a question is Zeke's own for a repository, which the app draws itself (`savedStudioQuestion` has nothing for it). */
export const isStudioRepositoryQuestion = (
  question: Pick<StudioThreadMessage, "payload">,
): boolean => fieldOf(question.payload, "app") === repositoryQuestionKind;

export type StudioAnswerPayload =
  /** By the question's own ids, each fitting it. */
  | { readonly outcome: "answered"; readonly answers: GeneratedUiAnswers }
  /** In words only, which are the message's `body`: another thread's answer, or the person's to a question that could not be drawn. */
  | { readonly outcome: "words" }
  /** The linked repository the person chose; its name is the message's `body`. */
  | { readonly outcome: "repository"; readonly codebaseId: string }
  /** What became of a message the agent wanted to send as the person (`studioWorkspaceSends.ts`). */
  | { readonly outcome: "send" }
  /** What became of a change the agent wanted to make to a Space's doc (`studioSpaceEdits.ts`). */
  | { readonly outcome: "edit" }
  | { readonly outcome: "skipped" };

export const readStudioAnswer = (
  answer: Pick<StudioThreadMessage, "payload">,
): StudioAnswerPayload => {
  const outcome = fieldOf(answer.payload, "outcome");
  if (outcome === "skipped" || outcome === "send" || outcome === "edit") {
    return { outcome };
  }
  const codebaseId = fieldOf(answer.payload, "codebaseId");
  if (outcome === "repository" && typeof codebaseId === "string") {
    return { outcome, codebaseId };
  }
  const answers = fieldOf(answer.payload, "answers");
  return outcome === "answered" && typeof answers === "object" && answers !== null
    ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- main saved it from checked answers
      { outcome, answers: answers as GeneratedUiAnswers }
    : { outcome: "words" };
};

/** A question a thread asked, with the answer it got. */
export interface StudioThreadQuestion {
  readonly question: StudioThreadMessage;
  readonly answer: StudioThreadMessage | null;
  /** Why nobody will answer a closed one; `null` while it is not closed. */
  readonly closedBy: "went_on" | "stopped" | null;
}

export type StudioQuestionStatus =
  /** The thread above has it, and may still pass it to the person. */
  | "with_parent"
  /** The person has it. */
  | "with_person"
  | "answered"
  | "skipped"
  /** Nobody will answer: its run was stopped, or the person went on without it. */
  | "closed";

export const studioQuestionStatus = ({
  question,
  answer,
}: Pick<StudioThreadQuestion, "question" | "answer">): StudioQuestionStatus => {
  if (answer !== null) {
    return readStudioAnswer(answer).outcome === "skipped" ? "skipped" : "answered";
  }
  if (question.state === "cancelled") {
    return "closed";
  }
  return question.toChatId === null ? "with_person" : "with_parent";
};
