import { type ConnectionAccessRule, connectionAccessRules } from "@zeke/shared/connectionRules";
import { type KeyboardEvent, memo, useId } from "react";
import { ruleWords } from "../../lib/connectionWords.ts";

/**
 * Allow, Ask or Block. It looks like `SegmentedControl` but is made of the
 * browser's own radios: one app can have 500 tools, each with its picker, and
 * these cost next to nothing to mount.
 *
 * The arrows stop at the ends rather than going round, so no key press leads
 * from Block straight to Allow.
 */
export const AccessPicker = memo(function AccessPicker({
  label,
  value,
  onChoose,
  describedBy,
}: {
  /** What it is for: a tool or a group of them. */
  label: string;
  /** `null` while its tools were set one by one, to different rules. */
  value: ConnectionAccessRule | null;
  /** Also called for the rule already chosen, when the person presses it: that is an answer too. */
  onChoose: (rule: ConnectionAccessRule) => void;
  describedBy?: string;
}) {
  const name = useId();
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>, rule: ConnectionAccessRule) => {
    const back = event.key === "ArrowLeft" || event.key === "ArrowUp";
    const on = event.key === "ArrowRight" || event.key === "ArrowDown";
    if ((back && rule === "allow") || (on && rule === "block")) {
      event.preventDefault();
    } else if (event.key === "Enter" || event.key === " ") {
      // The browser does nothing for Space on the radio already chosen.
      event.preventDefault();
      if (!event.repeat) {
        onChoose(rule);
      }
    }
  };
  return (
    <div
      role="radiogroup"
      aria-label={label}
      aria-describedby={describedBy}
      className="flex h-8 shrink-0 rounded-md bg-inset p-0.5"
    >
      {connectionAccessRules.map((rule) => (
        <label
          key={rule}
          className="relative flex h-7 w-15 items-center justify-center rounded-sm text-detail text-muted-foreground hover:text-foreground has-checked:bg-inset-chosen has-checked:font-semibold has-checked:text-foreground has-checked:shadow-xs has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring"
        >
          <input
            type="radio"
            name={name}
            checked={value === rule}
            onChange={() => onChoose(rule)}
            onClick={value === rule ? () => onChoose(rule) : undefined}
            onKeyDown={(event) => onKeyDown(event, rule)}
            className="absolute inset-0 appearance-none outline-hidden"
          />
          {ruleWords[rule]}
        </label>
      ))}
    </div>
  );
});
