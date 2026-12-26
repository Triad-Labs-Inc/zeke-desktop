import {
  type GeneratedUiAnswers,
  generatedUiLimits,
  type GeneratedUiPlainWords,
  generatedUiShortcutAnswerId,
} from "@zeke/shared/generatedUi";
import { type FormEvent, useState } from "react";
import { Button } from "../../components/ui/button.tsx";
import { Textarea } from "../../components/ui/textarea.tsx";
import { useFormId } from "./formIds.ts";
import { keptText, type QuestionDrafts } from "./questionAnswers.ts";

/**
 * A question that cannot be drawn: its words, and a box to answer in, so
 * the agent waiting for it still gets an answer. Without all of its words
 * there is no box: nobody should answer what they were not shown.
 */
export function PlainQuestion({
  words: { lines, complete },
  newer,
  disabled,
  keptDrafts,
  onDraftsChange,
  onSend,
  onSkip,
}: {
  words: GeneratedUiPlainWords;
  /** Another version of the app saved it. */
  newer: boolean;
  disabled: boolean;
  keptDrafts?: unknown;
  onDraftsChange?: ((drafts: QuestionDrafts) => void) | undefined;
  onSend: (answers: GeneratedUiAnswers) => void;
  onSkip: () => void;
}) {
  const reasonId = `${useFormId()}-reason`;
  const answerable = complete && lines.length > 0;
  const [answer, setAnswer] = useState(() => keptText(keptDrafts, generatedUiShortcutAnswerId));
  const change = (text: string) => {
    setAnswer(text);
    onDraftsChange?.({ [generatedUiShortcutAnswerId]: { picked: [], text } });
  };
  const typed = answer.trim();
  const send = (event: FormEvent) => {
    event.preventDefault();
    if (answerable && !disabled && typed !== "") {
      onSend({ [generatedUiShortcutAnswerId]: typed });
    }
  };
  return (
    <form onSubmit={send} className="flex flex-col gap-3.5 text-foreground">
      <p id={reasonId} className="text-detail text-muted-foreground">
        {newer
          ? "This question needs a newer version of Zeke."
          : "This question can’t be shown as it was laid out."}{" "}
        {answerable
          ? "You can still answer it in your own words."
          : "It can’t be answered here, only skipped."}
      </p>
      {lines.length === 0 ? null : (
        <div className="flex flex-col gap-1 text-sm wrap-anywhere whitespace-pre-line">
          {lines.map((line, index) => (
            // The same words can come twice, and the lines never reorder: the place is the key.
            <p key={index} dir="auto">
              {line}
            </p>
          ))}
        </div>
      )}
      {answerable ? (
        <Textarea
          aria-label="Your answer"
          aria-describedby={reasonId}
          placeholder="Type your answer"
          maxLength={generatedUiLimits.answerLength}
          disabled={disabled}
          value={answer}
          onValueChange={change}
          dir="auto"
          autoResize
          className="max-h-75 min-h-20 rounded-md p-2.75"
        />
      ) : null}
      <div className="flex items-center gap-2.5 pt-1">
        {answerable ? (
          <Button type="submit" disabled={disabled || typed === ""}>
            Send
          </Button>
        ) : null}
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
