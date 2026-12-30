import { useSyncExternalStore } from "react";
import type {
  StudioAnswerSendRequest,
  StudioAnswerSpaceEditRequest,
  StudioQuestionReply,
} from "../../studioIpc.ts";
import { forgetQuestionDraft } from "./studioQuestionDrafts.ts";
import { studioStore } from "./studioStore.ts";
import type { StudioQuestionOutcome } from "./studioStoreTypes.ts";

/**
 * Answers on their way to main, and why one could not be saved, by question.
 * Outside the cards, since one can be left and opened again meanwhile.
 */

export interface StudioQuestionAnswering {
  /** What was pressed; it stays until the question itself is no longer open. */
  readonly saving: "send" | "skip" | null;
  /** Why the last try was not saved. */
  readonly problem: string | null;
}

const idle: StudioQuestionAnswering = { saving: null, problem: null };
// A question's ID is one of a kind, whatever its workspace.
const byQuestion = new Map<string, StudioQuestionAnswering>();
const listeners = new Set<() => void>();

const change = (questionId: string, next: StudioQuestionAnswering): void => {
  if (next === idle) byQuestion.delete(questionId);
  else byQuestion.set(questionId, next);
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const questionAnsweringOf = (questionId: string): StudioQuestionAnswering =>
  byQuestion.get(questionId) ?? idle;

export const useQuestionAnswering = (questionId: string): StudioQuestionAnswering =>
  useSyncExternalStore(subscribe, () => questionAnsweringOf(questionId));

/** Rejects only when the answer was not saved, never when nobody can tell any more. */
const save = async (
  questionId: string,
  saving: "send" | "skip",
  answer: () => Promise<StudioQuestionOutcome>,
): Promise<void> => {
  change(questionId, { saving, problem: null });
  const { scope } = studioStore.getState();
  const outcome = await answer();
  if (outcome.kind === "saved") {
    if (scope !== null) forgetQuestionDraft(scope, questionId);
    // The card changes once main tells every window.
    return;
  }
  if (!byQuestion.has(questionId)) {
    // It closed meanwhile, so the refusal is no news and nothing is left to try again.
    return;
  }
  if (outcome.kind === "left") {
    change(questionId, idle);
    return;
  }
  change(questionId, { saving: null, problem: outcome.reason });
  // Reported, so it holds none of what was asked or answered.
  throw new Error("An answer to a Studio question was not saved.");
};

export const answerStudioQuestion = (
  questionId: string,
  reply: StudioQuestionReply,
): Promise<void> =>
  save(questionId, reply.kind === "skip" ? "skip" : "send", () =>
    studioStore.getState().actions.answerQuestion(questionId, reply),
  );

/** Sends or declines the message a question is about, which has the same ID. */
export const answerStudioSend = (
  questionId: string,
  action: StudioAnswerSendRequest["action"],
): Promise<void> =>
  save(questionId, action.kind === "decline" ? "skip" : "send", () =>
    studioStore.getState().actions.answerSend(questionId, action),
  );

/** Allows or declines the change to a doc a question is about, which has the same ID. */
export const answerStudioSpaceEdit = (
  questionId: string,
  action: StudioAnswerSpaceEditRequest["action"],
): Promise<void> =>
  save(questionId, action === "decline" ? "skip" : "send", () =>
    studioStore.getState().actions.answerSpaceEdit(questionId, action),
  );

/** Once a question is no longer open. */
export const forgetQuestionAnswering = (questionId: string): void => {
  if (byQuestion.has(questionId)) change(questionId, idle);
};

/** The same for all but `questionIds`, which are still open: a card out of sight can't tell. */
export const keepQuestionAnsweringTo = (questionIds: ReadonlySet<string>): void => {
  for (const id of byQuestion.keys()) {
    if (!questionIds.has(id)) forgetQuestionAnswering(id);
  }
};

export const resetQuestionAnsweringForTests = (): void => byQuestion.clear();
