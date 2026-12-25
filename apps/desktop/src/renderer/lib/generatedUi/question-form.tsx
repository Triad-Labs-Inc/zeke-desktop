import {
  type GeneratedUiAnswer,
  type GeneratedUiAnswers,
  type GeneratedUiComponentName,
  type GeneratedUiProps,
  generatedUiQuestions,
  type GeneratedUiSpec,
} from "@zeke/shared/generatedUi";
import {
  Component,
  type ComponentType,
  type FormEvent,
  type ReactNode,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button } from "../../components/ui/button.tsx";
import { useCardPictures } from "./cardPictures.ts";
import { catalogAccepts } from "./catalog.ts";
import {
  ActionProvider,
  type ComponentRenderProps,
  Renderer,
  StateProvider,
  VisibilityProvider,
} from "./jsonRender.ts";
import { useFormId } from "./formIds.ts";
import { OrderedListQuestion } from "./ordered-list.tsx";
import {
  ChoiceQuestion,
  CompareQuestion,
  DateQuestion,
  DividerContent,
  HeadingContent,
  LongTextQuestion,
  MultiChoiceQuestion,
  NumberQuestion,
  RowLayout,
  SelectQuestion,
  StackLayout,
  TextContent,
  TextFieldQuestion,
  YesNoQuestion,
} from "./question-components.tsx";
import {
  keptDraft,
  type QuestionDraft,
  type QuestionDrafts,
  readAnswer,
  unfinishedDatePick,
} from "./questionAnswers.ts";
import { QuestionFormContext, type QuestionFormState, useQuestionForm } from "./questionContext.ts";

/**
 * json-render catches what a component throws and draws nothing in its
 * place, so a question would vanish without a word. This hears the error
 * first and hands it to the form, which gives up as a whole.
 */
class ElementGuard extends Component<
  { onBroken: (error: unknown) => void; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: unknown) {
    this.props.onBroken(error);
  }

  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

/** Hands one of our components the props the checks have already typed. */
const drawn = <Name extends GeneratedUiComponentName>(
  Part: ComponentType<{ props: GeneratedUiProps<Name>; children?: ReactNode }>,
) =>
  function GeneratedElement({ element, children }: ComponentRenderProps) {
    const { onBroken } = useQuestionForm();
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the props of the checked element drawn under this name (`registry`)
    const props = element.props as GeneratedUiProps<Name>;
    return (
      <ElementGuard onBroken={onBroken}>
        <Part props={props}>{children}</Part>
      </ElementGuard>
    );
  };

const registry = {
  Stack: drawn<"Stack">(StackLayout),
  Row: drawn<"Row">(RowLayout),
  Heading: drawn<"Heading">(HeadingContent),
  Text: drawn<"Text">(TextContent),
  Divider: drawn<"Divider">(DividerContent),
  Choice: drawn<"Choice">(ChoiceQuestion),
  MultiChoice: drawn<"MultiChoice">(MultiChoiceQuestion),
  Compare: drawn<"Compare">(CompareQuestion),
  Select: drawn<"Select">(SelectQuestion),
  YesNo: drawn<"YesNo">(YesNoQuestion),
  OrderedList: drawn<"OrderedList">(OrderedListQuestion),
  TextField: drawn<"TextField">(TextFieldQuestion),
  LongText: drawn<"LongText">(LongTextQuestion),
  Number: drawn<"Number">(NumberQuestion),
  Date: drawn<"Date">(DateQuestion),
} satisfies Record<GeneratedUiComponentName, ComponentType<ComponentRenderProps>>;

const typedKinds: ReadonlySet<string> = new Set(["TextField", "LongText", "Number", "Date"]);

const sendWords = (types: ReadonlyArray<string>) => {
  if (types.length === 1 && types[0] === "Compare") {
    return "Use this one";
  }
  return types.some((type) => typedKinds.has(type)) ? "Send" : "Continue";
};

/** Moves the focus to the first thing to fix in a question. */
const focusQuestion = (form: HTMLFormElement, controlId: string) => {
  const question = form.querySelector(`[data-question="${controlId}"]`);
  const control =
    question?.querySelector<HTMLElement>('input[aria-label="Your own answer"]') ??
    question?.querySelector<HTMLElement>(`[id="${controlId}"]`) ??
    question?.querySelector<HTMLElement>('[role="radio"], [role="checkbox"], button');
  control?.focus();
};

/**
 * Draws a checked layout, collects its answers and hands them over on
 * Send. json-render only turns the layout into components: it is given no
 * state, no actions and no navigation, and Send and Skip are ours.
 */
export default function QuestionForm({
  spec,
  disabled,
  keptDrafts,
  onDraftsChange,
  onSend,
  onSkip,
}: {
  spec: GeneratedUiSpec;
  disabled: boolean;
  keptDrafts?: unknown;
  onDraftsChange?: ((drafts: QuestionDrafts) => void) | undefined;
  onSend: (answers: GeneratedUiAnswers) => void;
  onSkip: () => void;
}) {
  const formId = useFormId();
  const questions = useMemo(() => generatedUiQuestions(spec), [spec]);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, QuestionDraft>>(
    () =>
      new Map(questions.map((question) => [question.props.id, keptDraft(question, keptDrafts)])),
  );
  // The newest drafts, for two changes within one draw.
  const latestDrafts = useRef(drafts);
  const changeDrafts = (next: ReadonlyMap<string, QuestionDraft>) => {
    latestDrafts.current = next;
    setDrafts(next);
    onDraftsChange?.(Object.fromEntries(next));
  };
  /** The Sends that found something to fix, and what the last one found. */
  const [refused, setRefused] = useState({ times: 0, words: "" });
  const [broken, setBroken] = useState<{ readonly error: unknown } | undefined>(undefined);
  const accepted = useMemo(() => catalogAccepts(spec), [spec]);
  const pictureOf = useCardPictures(spec);
  // Copied field by field: json-render is handed what the checks named, nothing beside it.
  const tree = useMemo(
    () => ({
      root: spec.root,
      elements: Object.fromEntries(
        Object.entries(spec.elements).map(([key, { type, props, children }]) => [
          key,
          { type, props: { ...props }, children: [...children] },
        ]),
      ),
    }),
    [spec],
  );

  if (broken !== undefined) {
    throw broken.error;
  }
  if (!accepted) {
    throw new Error("json-render's catalog refused a checked question.");
  }

  const draftOf = (questionId: string) => drafts.get(questionId) ?? { picked: [], text: "" };
  const controlIdOf = (questionId: string) =>
    `${formId}-q${questions.findIndex(({ props }) => props.id === questionId)}`;
  const state: QuestionFormState = {
    controlIdOf,
    disabled,
    labelIsTitle:
      questions.length === 1 &&
      !Object.values(spec.elements).some((element) => element.type === "Heading"),
    draftOf,
    setDraft: (questionId, draft) =>
      changeDrafts(new Map(latestDrafts.current).set(questionId, draft)),
    problemOf: (questionId) => {
      const question =
        refused.times > 0 ? questions.find(({ props }) => props.id === questionId) : undefined;
      const reading = question && readAnswer(question, draftOf(questionId));
      return reading === undefined || reading.ok ? undefined : reading.problem;
    },
    pictureOf,
    onBroken: (error) => setBroken({ error }),
  };

  const send = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (disabled) {
      return;
    }
    const current = new Map(drafts);
    for (const { type, props } of questions) {
      const field = event.currentTarget.querySelector(`[id="${controlIdOf(props.id)}"]`);
      if (type === "Date" && field instanceof HTMLInputElement) {
        // Read off the field: the browser says nothing when a date is half typed, or cleared again.
        current.set(props.id, {
          picked: field.validity.badInput ? [unfinishedDatePick] : [],
          text: field.value,
        });
      }
    }
    const answers: Array<readonly [string, GeneratedUiAnswer]> = [];
    const problems: Array<{ readonly id: string; readonly words: string }> = [];
    for (const question of questions) {
      const { id, label } = question.props;
      const reading = readAnswer(question, current.get(id) ?? { picked: [], text: "" });
      if (reading.ok) {
        answers.push([id, reading.answer]);
      } else {
        problems.push({ id, words: `${label}: ${reading.problem}` });
      }
    }
    const [first] = problems;
    if (first !== undefined) {
      const more = problems.length === 1 ? "" : ` ${problems.length} answers need a look.`;
      changeDrafts(current);
      setRefused(({ times }) => ({ times: times + 1, words: `${first.words}${more}` }));
      focusQuestion(event.currentTarget, controlIdOf(first.id));
      return;
    }
    onSend(Object.fromEntries(answers));
  };

  return (
    <form noValidate onSubmit={send} className="flex flex-col gap-3.5 text-foreground">
      <QuestionFormContext value={state}>
        <StateProvider>
          <VisibilityProvider>
            <ActionProvider>
              <Renderer spec={tree} registry={registry} />
            </ActionProvider>
          </VisibilityProvider>
        </StateProvider>
      </QuestionFormContext>
      <p role="alert" className="sr-only">
        {/* Made anew for each Send, so the same words are said again. */}
        <span key={refused.times}>{refused.words}</span>
      </p>
      <div className="flex items-center gap-2.5 pt-1">
        <Button type="submit" disabled={disabled}>
          {sendWords(questions.map(({ type }) => type))}
        </Button>
        <Button
          variant="ghost"
          disabled={disabled}
          onClick={() => onSkip()}
          className="text-muted-foreground"
        >
          Skip
        </Button>
      </div>
    </form>
  );
}
