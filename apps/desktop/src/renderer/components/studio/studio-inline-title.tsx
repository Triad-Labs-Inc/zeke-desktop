import { type KeyboardEvent, useRef, useState } from "react";
import { cn } from "../../lib/utils.ts";

/**
 * A title being renamed in place: Enter or leaving the field saves, Escape
 * keeps the old title. An empty or unchanged title saves nothing.
 */
export function StudioInlineTitleInput({
  initial,
  label,
  maxLength = 200,
  onCommit,
  onDone,
  className,
}: {
  readonly initial: string;
  /** Names the field for screen readers ("Rename Daily brief"). */
  readonly label: string;
  readonly maxLength?: number;
  readonly onCommit: (title: string) => void | Promise<unknown>;
  /** Called once editing ends, saved or not. */
  readonly onDone: () => void;
  readonly className?: string;
}) {
  const [value, setValue] = useState(initial);
  const finished = useRef(false);

  const finish = (save: boolean) => {
    if (finished.current) {
      return;
    }
    finished.current = true;
    const next = value.trim();
    if (save && next.length > 0 && next !== initial.trim()) {
      void onCommit(next);
    }
    onDone();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      finish(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      finish(false);
    }
  };

  return (
    <input
      autoFocus
      aria-label={label}
      value={value}
      maxLength={maxLength}
      onChange={(event) => setValue(event.target.value)}
      onFocus={(event) => event.target.select()}
      onKeyDown={onKeyDown}
      onBlur={() => finish(true)}
      className={cn(
        "h-7 w-full min-w-0 rounded-sm border border-input bg-background px-2 text-[13px]/4 text-foreground outline-none",
        "focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50",
        className,
      )}
    />
  );
}
