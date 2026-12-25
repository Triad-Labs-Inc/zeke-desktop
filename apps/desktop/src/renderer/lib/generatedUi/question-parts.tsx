import type { GeneratedUiOption } from "@zeke/shared/generatedUi";
import { generatedUiLimits } from "@zeke/shared/generatedUi";
import { type ReactNode, useState } from "react";
import { Button } from "../../components/ui/button.tsx";
import { Checkbox } from "../../components/ui/checkbox.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Label } from "../../components/ui/label.tsx";
import { RadioGroupItem } from "../../components/ui/radio-group.tsx";
import { cn } from "../utils.ts";
import { otherPick } from "./questionAnswers.ts";
import type { useQuestion } from "./questionContext.ts";

type Question = ReturnType<typeof useQuestion>;

export const titleClass = "text-heading font-semibold text-foreground";
const fieldLabelClass = "text-detail font-normal text-muted-foreground";

/** A question's label, its control, and what is wrong with the answer. */
export function QuestionFrame({
  question,
  label,
  labels,
  clearable = false,
  children,
}: {
  question: Question;
  label: string;
  /** A single control takes a `<label>`; a group is named by its `aria-labelledby`. */
  labels: "control" | "group";
  /** An optional choice, which cannot be unpicked by picking it again. */
  clearable?: boolean;
  children: ReactNode;
}) {
  const { labelIsTitle, labelId, controlId, problem, problemId, draft, disabled } = question;
  const labelClass = labelIsTitle ? titleClass : fieldLabelClass;
  return (
    <div
      data-question={controlId}
      className={cn("flex min-w-0 flex-col", labelIsTitle ? "gap-3.5" : "gap-1.5")}
    >
      {labels === "control" ? (
        <Label id={labelId} htmlFor={controlId} className={cn(labelClass, "wrap-anywhere")}>
          {label}
        </Label>
      ) : (
        <div id={labelId} className={cn(labelClass, "wrap-anywhere")}>
          {label}
        </div>
      )}
      {children}
      {clearable && draft.picked.length > 0 ? (
        <Button
          variant="inline"
          size="inline"
          disabled={disabled}
          aria-describedby={labelId}
          onClick={(event) => {
            // This button goes with the choice: the focus stays in the question.
            event.currentTarget
              .closest("[data-question]")
              ?.querySelector<HTMLElement>('[role="radio"], [role="combobox"]')
              ?.focus();
            question.setDraft({ picked: [], text: "" });
          }}
          className="self-start text-detail text-muted-foreground underline underline-offset-4 hover:text-foreground"
        >
          Clear choice
        </Button>
      ) : null}
      {problem === undefined ? null : (
        <p id={problemId} className="text-detail text-destructive">
          {problem}
        </p>
      )}
    </div>
  );
}

/** The box "Something else…" opens. */
export function OtherAnswer({
  question,
  autoFocus = false,
  className,
}: {
  question: Question;
  autoFocus?: boolean;
  className?: string;
}) {
  const { draft, setDraft, disabled, problem, describedBy } = question;
  return (
    <Input
      aria-label="Your own answer"
      aria-invalid={problem !== undefined}
      aria-describedby={describedBy}
      autoFocus={autoFocus}
      dir="auto"
      placeholder="Type your own answer"
      maxLength={generatedUiLimits.answerLength}
      disabled={disabled}
      value={draft.text}
      onValueChange={(text) => setDraft({ ...draft, text })}
      className={cn("h-9 text-sm", className)}
    />
  );
}

/** One row of a list of choices: its control, label and note. */
export function OptionRow({
  control,
  value,
  option,
  question,
  checked,
  onCheckedChange,
}: {
  control: "radio" | "checkbox";
  value: string;
  option: GeneratedUiOption;
  question: Question;
  checked: boolean;
  /** For a checkbox; a radio's group hears its change. */
  onCheckedChange?: (checked: boolean) => void;
}) {
  const labelId = `${question.controlId}-option-${value}-label`;
  const noteId = `${question.controlId}-option-${value}-note`;
  const described = {
    "aria-labelledby": labelId,
    "aria-describedby": option.note === undefined ? undefined : noteId,
    className: "mt-0.5",
  };
  return (
    <label className="flex items-start gap-2.75">
      {control === "radio" ? (
        <RadioGroupItem value={value} {...described} />
      ) : (
        <Checkbox
          checked={checked}
          disabled={question.disabled}
          onCheckedChange={(next) => onCheckedChange?.(next === true)}
          {...described}
        />
      )}
      <span className="flex min-w-0 flex-col gap-px wrap-anywhere">
        <span id={labelId} className="text-sm">
          <bdi>{option.label}</bdi>
        </span>
        {option.note === undefined ? null : (
          <span id={noteId} className="text-detail text-muted-foreground">
            <bdi>{option.note}</bdi>
          </span>
        )}
      </span>
    </label>
  );
}

/** "Something else…" as the last row of a list of choices, with its box while it is picked. */
export function OtherRow({
  control,
  question,
  onCheckedChange,
}: {
  control: "radio" | "checkbox";
  question: Question;
  onCheckedChange?: (checked: boolean) => void;
}) {
  // The arrow keys pass through a radio, so only a click moves on to the box.
  const [byPointer, setByPointer] = useState(false);
  const checked = question.draft.picked.includes(otherPick);
  return (
    <div
      className="flex flex-col gap-2"
      onPointerDown={() => setByPointer(true)}
      onKeyDown={() => setByPointer(false)}
    >
      <OptionRow
        control={control}
        value={otherPick}
        option={
          checked || control === "checkbox"
            ? { label: "Something else…" }
            : { label: "Something else…", note: "Type your own answer" }
        }
        question={question}
        checked={checked}
        {...(onCheckedChange === undefined ? {} : { onCheckedChange })}
      />
      {checked ? (
        // As far in as the words above it: a 16px control and its gap.
        <div className="ps-6.75">
          <OtherAnswer question={question} autoFocus={byPointer} />
        </div>
      ) : null}
    </div>
  );
}
