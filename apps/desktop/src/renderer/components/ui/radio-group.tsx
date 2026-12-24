import {
  Radio as RadioPrimitive,
  RadioGroup as RadioGroupPrimitive,
  RadioIndicator as RadioIndicatorPrimitive,
} from "@ui-sdk/react/radio";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

// ui-sdk's parts set their own data-slot (radio-group, radio, radio-indicator).
// Its Radio renders a button with the radio role and a hidden native radio,
// so the group keeps one tab stop and arrow keys move the choice.

type RadioGroupProps = Omit<ComponentProps<typeof RadioGroupPrimitive>, "className"> & {
  className?: string;
};

/** ui-sdk's RadioGroup. Name it with `aria-label` or `aria-labelledby`. */
function RadioGroup({ className, ...props }: RadioGroupProps) {
  return <RadioGroupPrimitive className={cn("grid gap-2", className)} {...props} />;
}

type RadioGroupItemProps = Omit<ComponentProps<typeof RadioPrimitive>, "className" | "children"> & {
  className?: string;
};

/**
 * One radio with its dot, in shadcn's shape. Put it in a `<label>` with
 * its text, so the text names it and clicking the text chooses it.
 */
function RadioGroupItem({ className, ...props }: RadioGroupItemProps) {
  return (
    <RadioPrimitive
      className={cn(
        "flex size-4 shrink-0 items-center justify-center rounded-full border border-control-border bg-background",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        "data-checked:border-primary data-disabled:cursor-not-allowed data-disabled:opacity-50",
        className,
      )}
      {...props}
    >
      <RadioIndicatorPrimitive className="size-2 rounded-full bg-primary" />
    </RadioPrimitive>
  );
}

export { RadioGroup, RadioGroupItem };
