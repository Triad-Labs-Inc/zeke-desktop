import {
  type GeneratedUiAnswers,
  type GeneratedUiPlainWords,
  generatedUiPlainWords,
  type GeneratedUiReading,
  readSavedGeneratedUi,
} from "@zeke/shared/generatedUi";
import { Component, lazy, type ReactNode, Suspense, useEffect, useMemo, useRef } from "react";
import { analyticsException } from "../analyticsClient.ts";
import { PlainQuestion } from "./plain-question.tsx";

// json-render, zod and the components load with the first question.
const QuestionForm = lazy(() => import("./question-form.tsx"));

/** Shows the plain question when drawing the real one throws, or fails to load. */
class QuestionBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: unknown) {
    analyticsException(error);
  }

  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

export interface GeneratedQuestionProps {
  /**
   * Which question this is. Another key, or another question under the same
   * key, starts empty, whatever the last one held.
   */
  questionKey: string;
  /** As stored by `saveGeneratedUi`. Anything else is shown as plain words. */
  saved: unknown;
  /** While an answer is on its way: nothing can be changed or sent. */
  disabled?: boolean;
  /**
   * The answers by question id. A question shown as plain words answers under
   * `answer`. Once this or `onSkip` is called, neither is called again until
   * `disabled` has gone on and off: that is how to let a person try again
   * after an answer could not be saved.
   */
  onSend: (answers: GeneratedUiAnswers) => void;
  onSkip: () => void;
}

/**
 * A question an agent laid out, with Send and Skip. This file is what the
 * rest of the app imports from this folder: it costs little until it is
 * drawn, and whatever is wrong with the question, it never throws. It
 * draws no card around itself.
 */
export function GeneratedQuestion({ questionKey, saved, ...rest }: GeneratedQuestionProps) {
  const reading = useMemo(() => readSavedGeneratedUi(saved), [saved]);
  const identity = useMemo(
    () => `${questionKey} ${JSON.stringify(reading)}`,
    [questionKey, reading],
  );
  return <OneQuestion key={identity} reading={reading} {...rest} />;
}

function OneQuestion({
  reading,
  disabled = false,
  onSend,
  onSkip,
}: Omit<GeneratedQuestionProps, "questionKey" | "saved"> & { reading: GeneratedUiReading }) {
  // A second click can land before the parent has drawn `disabled`.
  const answered = useRef(false);
  useEffect(() => {
    if (!disabled) {
      answered.current = false;
    }
  }, [disabled]);
  const once = (answer: () => void) => {
    if (!answered.current) {
      answered.current = true;
      answer();
    }
  };
  const shared = {
    disabled,
    onSend: (answers: GeneratedUiAnswers) => once(() => onSend(answers)),
    onSkip: () => once(onSkip),
  };
  const plain = (words: GeneratedUiPlainWords, newer: boolean) => (
    <PlainQuestion words={words} newer={newer} {...shared} />
  );
  if (reading.status === "plain") {
    return plain(reading.words, reading.reason === "newer");
  }
  return (
    <QuestionBoundary fallback={plain(generatedUiPlainWords(reading.spec), false)}>
      <Suspense fallback={<p className="text-detail text-muted-foreground">Loading question…</p>}>
        <QuestionForm spec={reading.spec} {...shared} />
      </Suspense>
    </QuestionBoundary>
  );
}
