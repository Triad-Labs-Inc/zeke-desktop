import {
  generatedUiLimits,
  type GeneratedUiPreview,
  type GeneratedUiProps,
} from "@zeke/shared/generatedUi";
import { type KeyboardEvent, type ReactNode, useState } from "react";
import { Input } from "../../components/ui/input.tsx";
import { RadioGroup, RadioGroupTile } from "../../components/ui/radio-group.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select.tsx";
import { Separator } from "../../components/ui/separator.tsx";
import { Textarea } from "../../components/ui/textarea.tsx";
import { cn } from "../utils.ts";
import { otherPick, stepNumber, typedNumber } from "./questionAnswers.ts";
import { useQuestion, useQuestionForm } from "./questionContext.ts";
import { OptionRow, OtherAnswer, OtherRow, QuestionFrame, titleClass } from "./question-parts.tsx";

// The approved components, one per name in `@zeke/shared/generatedUi`.
// Every text an agent wrote is drawn as text, never as markup.

export function StackLayout({ children }: { children?: ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-3.5">{children}</div>;
}

export function RowLayout({ children }: { children?: ReactNode }) {
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] items-start gap-3">
      {children}
    </div>
  );
}

export function HeadingContent({ props }: { props: GeneratedUiProps<"Heading"> }) {
  return <h3 className={cn(titleClass, "wrap-anywhere")}>{props.text}</h3>;
}

export function TextContent({ props }: { props: GeneratedUiProps<"Text"> }) {
  return <p className="text-sm wrap-anywhere whitespace-pre-line">{props.text}</p>;
}

export function DividerContent() {
  return <Separator />;
}

/** What every pick-one question's group needs. */
const pickOneProps = (question: ReturnType<typeof useQuestion>) => ({
  name: question.controlId,
  "aria-labelledby": question.labelId,
  "aria-describedby": question.describedBy,
  "aria-invalid": question.problem !== undefined,
  disabled: question.disabled,
  value: question.draft.picked[0] ?? null,
  onValueChange: (value: string | null) =>
    question.setDraft({ ...question.draft, picked: value === null ? [] : [value] }),
});

export function ChoiceQuestion({ props }: { props: GeneratedUiProps<"Choice"> }) {
  const question = useQuestion(props);
  return (
    <QuestionFrame
      question={question}
      label={props.label}
      labels="group"
      clearable={props.optional}
    >
      <RadioGroup {...pickOneProps(question)} className="gap-3.5">
        {props.options.map((option, index) => (
          <OptionRow
            key={option.label}
            control="radio"
            value={String(index)}
            option={option}
            question={question}
            checked={question.draft.picked.includes(String(index))}
          />
        ))}
        {props.other ? <OtherRow control="radio" question={question} /> : null}
      </RadioGroup>
    </QuestionFrame>
  );
}

export function MultiChoiceQuestion({ props }: { props: GeneratedUiProps<"MultiChoice"> }) {
  const question = useQuestion(props);
  const { draft, setDraft, labelId, describedBy } = question;
  const toggle = (value: string) => (checked: boolean) =>
    setDraft({
      ...draft,
      picked: checked ? [...draft.picked, value] : draft.picked.filter((pick) => pick !== value),
    });
  return (
    <QuestionFrame question={question} label={props.label} labels="group">
      <div
        role="group"
        aria-labelledby={labelId}
        aria-describedby={describedBy}
        className="flex flex-col gap-3.5"
      >
        {props.options.map((option, index) => (
          <OptionRow
            key={option.label}
            control="checkbox"
            value={String(index)}
            option={option}
            question={question}
            checked={draft.picked.includes(String(index))}
            onCheckedChange={toggle(String(index))}
          />
        ))}
        {props.other ? (
          <OtherRow control="checkbox" question={question} onCheckedChange={toggle(otherPick)} />
        ) : null}
      </div>
    </QuestionFrame>
  );
}

function OptionPreview({ preview }: { preview: GeneratedUiPreview }) {
  if (preview.kind === "text") {
    return <span className="block text-detail whitespace-pre-line">{preview.text}</span>;
  }
  if (preview.kind === "code") {
    return <code className="block font-mono text-xs whitespace-pre-wrap">{preview.code}</code>;
  }
  return <PicturePreview preview={preview} />;
}

/** One size, whether the picture is on its way, there or not to be had: the card never jumps. */
function PicturePreview({ preview }: { preview: Extract<GeneratedUiPreview, { kind: "image" }> }) {
  const picture = useQuestionForm().pictureOf(preview);
  // Bytes that begin as a picture and turn out not to be one.
  const [broken, setBroken] = useState<string | undefined>(undefined);
  return (
    <span className="flex h-24 w-full items-center justify-center text-detail text-muted-foreground">
      {picture.status === "shown" && picture.address !== broken ? (
        <img
          src={picture.address}
          alt={preview.alt ?? ""}
          draggable={false}
          onError={() => setBroken(picture.address)}
          className="max-h-full max-w-full object-contain"
        />
      ) : picture.status === "loading" ? (
        "Loading image…"
      ) : (
        "Image not available"
      )}
    </span>
  );
}

export function CompareQuestion({ props }: { props: GeneratedUiProps<"Compare"> }) {
  const question = useQuestion(props);
  return (
    <QuestionFrame
      question={question}
      label={props.label}
      labels="group"
      clearable={props.optional}
    >
      <RadioGroup {...pickOneProps(question)} className="gap-3.5">
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-3">
          {props.options.map((option, index) => {
            const id = `${question.controlId}-option-${index}`;
            return (
              // Its two rows are the list's own, so tiles in a line end together
              // whichever of them has a note.
              <div key={option.label} className="row-span-2 grid min-w-0 grid-rows-subgrid gap-2">
                <RadioGroupTile
                  value={String(index)}
                  aria-labelledby={`${id}-label`}
                  aria-describedby={
                    option.note === undefined ? `${id}-preview` : `${id}-note ${id}-preview`
                  }
                  className="flex min-h-28 flex-col justify-center overflow-hidden p-2.5 wrap-anywhere"
                >
                  <span id={`${id}-preview`} className="block w-full">
                    <OptionPreview preview={option.preview} />
                  </span>
                </RadioGroupTile>
                <div className="flex flex-col gap-px wrap-anywhere">
                  <span id={`${id}-label`} className="text-sm">
                    {option.label}
                  </span>
                  {option.note === undefined ? null : (
                    <span id={`${id}-note`} className="text-detail text-muted-foreground">
                      {option.note}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        {props.other ? <OtherRow control="radio" question={question} /> : null}
      </RadioGroup>
    </QuestionFrame>
  );
}

export function YesNoQuestion({ props }: { props: GeneratedUiProps<"YesNo"> }) {
  const question = useQuestion(props);
  return (
    <QuestionFrame
      question={question}
      label={props.label}
      labels="group"
      clearable={props.optional}
    >
      <RadioGroup {...pickOneProps(question)} className="gap-3.5">
        <div className="flex gap-6">
          {(["yes", "no"] as const).map((value) => (
            <OptionRow
              key={value}
              control="radio"
              value={value}
              option={{ label: value === "yes" ? "Yes" : "No" }}
              question={question}
              checked={question.draft.picked.includes(value)}
            />
          ))}
        </div>
        {props.other ? <OtherRow control="radio" question={question} /> : null}
      </RadioGroup>
    </QuestionFrame>
  );
}

export function SelectQuestion({ props }: { props: GeneratedUiProps<"Select"> }) {
  const question = useQuestion(props);
  const { disabled, value, onValueChange } = pickOneProps(question);
  return (
    <QuestionFrame
      question={question}
      label={props.label}
      labels="group"
      clearable={props.optional}
    >
      <Select
        disabled={disabled}
        value={value}
        onValueChange={onValueChange}
        placeholder="Pick one"
      >
        <SelectTrigger
          id={question.controlId}
          aria-labelledby={`${question.labelId} ${question.controlId}`}
          aria-describedby={question.describedBy}
          aria-invalid={question.problem !== undefined}
          className="h-9 w-full rounded-md text-sm aria-invalid:border-destructive data-[size=default]:h-9"
        >
          <SelectValue className="min-w-0 truncate" />
        </SelectTrigger>
        <SelectContent>
          {props.options.map((option, index) => (
            <SelectItem key={option.label} value={String(index)}>
              {option.label}
            </SelectItem>
          ))}
          {props.other ? <SelectItem value={otherPick}>Something else…</SelectItem> : null}
        </SelectContent>
      </Select>
      {value === otherPick ? <OtherAnswer question={question} /> : null}
      <ChosenNote note={value === null ? undefined : props.options[Number(value)]?.note} />
    </QuestionFrame>
  );
}

function ChosenNote({ note }: { note: string | undefined }) {
  return note === undefined ? null : (
    <p className="text-detail wrap-anywhere text-muted-foreground">{note}</p>
  );
}

const fieldClass = "h-9 rounded-md text-sm";

/** What every typed question's control needs. */
const typedProps = (question: ReturnType<typeof useQuestion>) => ({
  id: question.controlId,
  "aria-describedby": question.describedBy,
  "aria-invalid": question.problem !== undefined,
  disabled: question.disabled,
  value: question.draft.text,
  onValueChange: (text: string) => question.setDraft({ picked: [], text }),
});

export function TextFieldQuestion({ props }: { props: GeneratedUiProps<"TextField"> }) {
  const question = useQuestion(props);
  return (
    <QuestionFrame question={question} label={props.label} labels="control">
      <Input
        {...typedProps(question)}
        dir="auto"
        placeholder={props.placeholder}
        maxLength={generatedUiLimits.answerLength}
        className={fieldClass}
      />
    </QuestionFrame>
  );
}

export function LongTextQuestion({ props }: { props: GeneratedUiProps<"LongText"> }) {
  const question = useQuestion(props);
  return (
    <QuestionFrame question={question} label={props.label} labels="control">
      <Textarea
        {...typedProps(question)}
        dir="auto"
        placeholder={props.placeholder}
        maxLength={generatedUiLimits.answerLength}
        autoResize
        className="max-h-75 min-h-29.5 rounded-md p-2.75"
      />
    </QuestionFrame>
  );
}

/**
 * Not `type="number"`, which reports "12a" as empty: an optional question
 * would then send nothing without a word about it. The arrow keys step as
 * they do there.
 */
export function NumberQuestion({ props }: { props: GeneratedUiProps<"Number"> }) {
  const question = useQuestion(props);
  const { draft, setDraft, disabled } = question;
  const onKeyDown = (event: KeyboardEvent) => {
    const step = event.key === "ArrowUp" ? 1 : event.key === "ArrowDown" ? -1 : 0;
    if (step !== 0 && !disabled) {
      event.preventDefault();
      setDraft({ picked: [], text: stepNumber(draft.text, step, props) });
    }
  };
  return (
    <QuestionFrame question={question} label={props.label} labels="control">
      <Input
        {...typedProps(question)}
        role="spinbutton"
        inputMode="decimal"
        aria-valuenow={typedNumber(draft.text)}
        aria-valuemin={props.min}
        aria-valuemax={props.max}
        placeholder={props.placeholder}
        maxLength={40}
        onKeyDown={onKeyDown}
        className={cn(fieldClass, "tabular-nums")}
      />
    </QuestionFrame>
  );
}

export function DateQuestion({ props }: { props: GeneratedUiProps<"Date"> }) {
  const question = useQuestion(props);
  return (
    <QuestionFrame question={question} label={props.label} labels="control">
      <Input
        {...typedProps(question)}
        type="date"
        // Keeps the year to four digits.
        max="9999-12-31"
        className={fieldClass}
      />
    </QuestionFrame>
  );
}
