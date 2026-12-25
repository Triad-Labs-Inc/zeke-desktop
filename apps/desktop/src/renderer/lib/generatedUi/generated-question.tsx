import {
  type GeneratedUiAnswers,
  type GeneratedUiPlainWords,
  generatedUiPlainWords,
  type GeneratedUiReading,
  generatedUiShortcutAnswerId,
  readSavedGeneratedUi,
} from "@zeke/shared/generatedUi";
import { Component, lazy, type ReactNode, Suspense, useEffect, useMemo, useRef } from "react";
import { analyticsException } from "../analyticsClient.ts";
import { PlainQuestion } from "./plain-question.tsx";
import type { QuestionDrafts } from "./questionAnswers.ts";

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
   * What the person had filled in before, as `onDraftsChange` gave it, or
   * whatever was stored: read once, and what doesn't fit is left out.
   */
  keptDrafts?: unknown;
  /** Hears every change to what is filled in, to keep it for `keptDrafts`. */
  onDraftsChange?: (drafts: QuestionDrafts) => void;
  /**
   * The answers by question id. A question shown as plain words answers under
   * `answer`, unless `onSendWords` is there.
   *
   * Return the promise of saving it. Until it settles, further presses of
   * Send and Skip do nothing; if it rejects, or this throws, the person can
   * press again. Once it is through, the card stays shut until it gets
   * another question, or `disabled` goes on and off. The same goes for
   * `onSendWords` and `onSkip`. Without a promise, returning at all counts as saved.
   */
  onSend: (answers: GeneratedUiAnswers) => void | Promise<void>;
  /** What the person typed under a question shown as plain words: it fits no option on purpose. */
  onSendWords?: (words: string) => void | Promise<void>;
  onSkip: () => void | Promise<void>;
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

/** One press of Send or Skip, from the click until it could be made again. */
interface Press {
  saving: boolean;
  /** `disabled` went off again while this was still being saved. */
  released: boolean;
}

/**
 * Lets one press through at a time. A second click can land before the
 * parent has drawn anything, so this does not wait for `disabled`.
 */
const useOnePress = (disabled: boolean) => {
  const last = useRef<Press | undefined>(undefined);
  useEffect(() => {
    if (disabled || last.current === undefined) {
      return;
    }
    if (last.current.saving) {
      last.current.released = true;
    } else {
      last.current = undefined;
    }
  }, [disabled]);

  return (answer: () => void | Promise<void>) => {
    if (last.current !== undefined) {
      return;
    }
    const press: Press = { saving: true, released: false };
    last.current = press;
    const failed = (error: unknown) => {
      last.current = undefined;
      analyticsException(error);
    };
    const saved = () => {
      press.saving = false;
      if (press.released) {
        last.current = undefined;
      }
    };
    try {
      const saving = answer();
      if (saving === undefined) {
        saved();
      } else {
        saving.then(saved, failed);
      }
    } catch (error) {
      failed(error);
    }
  };
};

function OneQuestion({
  reading,
  disabled = false,
  keptDrafts,
  onDraftsChange,
  onSend,
  onSendWords,
  onSkip,
}: Omit<GeneratedQuestionProps, "questionKey" | "saved"> & { reading: GeneratedUiReading }) {
  const once = useOnePress(disabled);
  const shared = {
    disabled,
    keptDrafts,
    onDraftsChange,
    onSend: (answers: GeneratedUiAnswers) => once(() => onSend(answers)),
    onSkip: () => once(onSkip),
  };
  const sendWords = (answers: GeneratedUiAnswers) => {
    const words = answers[generatedUiShortcutAnswerId];
    return onSendWords === undefined || typeof words !== "string"
      ? onSend(answers)
      : onSendWords(words);
  };
  const plain = (words: GeneratedUiPlainWords, newer: boolean) => (
    <PlainQuestion
      words={words}
      newer={newer}
      {...shared}
      onSend={(answers) => once(() => sendWords(answers))}
    />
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
