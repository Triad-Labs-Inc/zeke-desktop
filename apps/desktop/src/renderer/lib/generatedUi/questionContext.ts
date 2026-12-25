import type { GeneratedUiQuestionName, GeneratedUiProps } from "@zeke/shared/generatedUi";
import { createContext, useContext } from "react";
import type { useCardPictures } from "./cardPictures.ts";
import type { QuestionDraft } from "./questionAnswers.ts";

export interface QuestionFormState {
  /**
   * The start of every element id a question uses. Made of the question's
   * place, not its id: a question `a-label` would otherwise share an
   * element id with the label of a question `a`.
   */
  readonly controlIdOf: (questionId: string) => string;
  readonly disabled: boolean;
  /** Whether a lone question's label is drawn as the card's title. */
  readonly labelIsTitle: boolean;
  readonly draftOf: (questionId: string) => QuestionDraft;
  readonly setDraft: (questionId: string, draft: QuestionDraft) => void;
  /** What is wrong with an answer, once Send was tried. */
  readonly problemOf: (questionId: string) => string | undefined;
  readonly pictureOf: ReturnType<typeof useCardPictures>;
  /** Hears a component that threw while drawing. */
  readonly onBroken: (error: unknown) => void;
}

export const QuestionFormContext = createContext<QuestionFormState | undefined>(undefined);

export const useQuestionForm = (): QuestionFormState => {
  const form = useContext(QuestionFormContext);
  if (form === undefined) {
    throw new Error("A question is drawn outside its form.");
  }
  return form;
};

/** One question's draft, and the element ids that tie its label, control and problem together. */
export const useQuestion = ({ id }: Pick<GeneratedUiProps<GeneratedUiQuestionName>, "id">) => {
  const form = useQuestionForm();
  const problem = form.problemOf(id);
  const controlId = form.controlIdOf(id);
  const problemId = `${controlId}-problem`;
  return {
    draft: form.draftOf(id),
    setDraft: (draft: QuestionDraft) => form.setDraft(id, draft),
    disabled: form.disabled,
    labelIsTitle: form.labelIsTitle,
    problem,
    problemId,
    controlId,
    labelId: `${controlId}-label`,
    describedBy: problem === undefined ? undefined : problemId,
  };
};
