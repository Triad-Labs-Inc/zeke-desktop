import { XIcon } from "lucide-react";
import { useRef } from "react";
import { addChips, type EmailChip, hasSeparator, isChipKey } from "../lib/inviteEmailsInput.ts";
import { cn } from "../lib/utils.ts";

/**
 * The email invite form's addresses: a chip for each, then a text field.
 * Enter, a comma or a space turns what is typed into a chip, and so does
 * pasting a list; Backspace in the empty field takes the last chip back,
 * and each chip's × removes it. A chip that is not an address is drawn in
 * the destructive colour until it is removed. The form commits what is
 * still typed when it submits (`addChips`), so Enter is never needed.
 */
export function EmailInviteChips({
  id,
  chips,
  draft,
  disabled,
  invalid,
  describedBy,
  onChipsChange,
  onDraftChange,
}: {
  /** The text field's id, which the label names. */
  id: string;
  chips: ReadonlyArray<EmailChip>;
  draft: string;
  disabled: boolean;
  invalid: boolean;
  describedBy?: string;
  onChipsChange: (chips: ReadonlyArray<EmailChip>) => void;
  onDraftChange: (draft: string) => void;
}) {
  const field = useRef<HTMLInputElement>(null);
  const commit = (text: string) => {
    onChipsChange(addChips(chips, text));
    onDraftChange("");
  };
  return (
    <div
      data-invalid={invalid ? "" : undefined}
      className={cn(
        "flex min-h-20 flex-wrap content-start items-center gap-1.5 rounded-md border border-input bg-background px-2 py-1.5",
        "has-[input:focus]:outline-2 has-[input:focus]:-outline-offset-1 has-[input:focus]:outline-ring",
        "data-invalid:border-destructive",
        disabled && "opacity-50",
      )}
    >
      {chips.length === 0 ? null : (
        <ul aria-label="Recipients" className="contents">
          {chips.map((chip) => (
            <li
              key={chip.value}
              data-invalid={chip.valid ? undefined : ""}
              className={cn(
                "inline-flex h-7 max-w-full items-center gap-1 rounded-full border pr-px pl-2.5 text-xs",
                chip.valid
                  ? "border-border bg-sidebar text-foreground"
                  : "border-destructive/50 bg-destructive/10 text-destructive",
              )}
            >
              <span className="truncate">{chip.value}</span>
              {chip.valid ? null : <span className="sr-only">, not an email address</span>}
              <button
                type="button"
                disabled={disabled}
                aria-label={`Remove ${chip.value}`}
                onClick={() => {
                  onChipsChange(chips.filter((other) => other.value !== chip.value));
                  field.current?.focus();
                }}
                className="flex size-6 shrink-0 items-center justify-center rounded-full hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
              >
                <XIcon aria-hidden="true" className="size-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <input
        ref={field}
        id={id}
        type="text"
        value={draft}
        disabled={disabled}
        aria-invalid={invalid}
        aria-describedby={describedBy}
        autoComplete="off"
        spellCheck={false}
        placeholder={chips.length === 0 ? "name@example.com, other@example.com" : undefined}
        onChange={(event) => onDraftChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          // An empty field's Enter sends the form, as a text field's does.
          if (event.nativeEvent.isComposing) return;
          if (isChipKey(event.key) && draft.trim() !== "") {
            event.preventDefault();
            commit(draft);
          } else if (event.key === " " || event.key === ",") {
            event.preventDefault();
          } else if (event.key === "Backspace" && draft === "" && chips.length > 0) {
            event.preventDefault();
            onChipsChange(chips.slice(0, -1));
          }
        }}
        onPaste={(event) => {
          const pasted = event.clipboardData.getData("text");
          if (hasSeparator(pasted)) {
            event.preventDefault();
            // In place of the selection (or at the caret), as a paste would put it.
            const { selectionStart, selectionEnd } = event.currentTarget;
            const start = selectionStart ?? draft.length;
            const end = selectionEnd ?? start;
            commit(`${draft.slice(0, start)}${pasted}${draft.slice(end)}`);
          }
        }}
        onBlur={() => {
          if (draft.trim() !== "") commit(draft);
        }}
        className="h-6 min-w-40 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed"
      />
    </div>
  );
}
