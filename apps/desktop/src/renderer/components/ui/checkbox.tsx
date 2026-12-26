import {
  Checkbox as CheckboxPrimitive,
  CheckboxIndicator as CheckboxIndicatorPrimitive,
} from "@ui-sdk/react/checkbox";
import { CheckIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

// ui-sdk's parts set their own data-slot (checkbox, checkbox-indicator). Its
// Checkbox renders a button with the checkbox role and a hidden native
// input; state is `data-checked`, `data-unchecked` and `data-disabled`.

type CheckboxProps = Omit<ComponentProps<typeof CheckboxPrimitive>, "className" | "children"> & {
  className?: string;
};

/**
 * One checkbox with its check, in shadcn's shape. Put it in a `<label>`
 * with its text, so the text names it and clicking the text toggles it.
 */
function Checkbox({ className, ...props }: CheckboxProps) {
  return (
    <CheckboxPrimitive
      className={cn(
        "flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-control-border bg-background",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        "data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground",
        "data-disabled:cursor-not-allowed data-disabled:opacity-50",
        className,
      )}
      {...props}
    >
      <CheckboxIndicatorPrimitive className="flex items-center justify-center">
        <CheckIcon aria-hidden="true" className="size-3" strokeWidth={3} />
      </CheckboxIndicatorPrimitive>
    </CheckboxPrimitive>
  );
}

export { Checkbox };
