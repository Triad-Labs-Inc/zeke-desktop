import {
  Switch as SwitchPrimitive,
  SwitchThumb as SwitchThumbPrimitive,
} from "@ui-sdk/react/switch";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

// ui-sdk's parts set their own data-slot (switch, switch-thumb). Its Switch
// renders a button with the switch role and a hidden native input; state is
// `data-checked`, `data-unchecked` and `data-disabled`, on the thumb too.

type SwitchProps = Omit<ComponentProps<typeof SwitchPrimitive>, "className" | "children"> & {
  className?: string;
  /**
   * Off-limits without `disabled`: it says so (`aria-disabled`), stays
   * focusable (for a description, or the focus a dialog gave back to it),
   * and a press changes nothing. Use it with `checked`.
   */
  unavailable?: boolean;
};

/**
 * One switch with its thumb, in shadcn's shape. Name it after its row with
 * `aria-labelledby`, or put it in a `<label>` with its text.
 */
function Switch({ className, unavailable = false, onCheckedChange, ...props }: SwitchProps) {
  return (
    <SwitchPrimitive
      className={cn(
        "inline-flex h-[18px] w-8 shrink-0 items-center rounded-full border border-transparent transition-colors",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        "data-checked:bg-primary data-unchecked:bg-control-border",
        "data-disabled:cursor-not-allowed data-disabled:opacity-50",
        "aria-disabled:cursor-not-allowed aria-disabled:opacity-50",
        className,
      )}
      aria-disabled={unavailable ? true : undefined}
      {...(unavailable
        ? { onCheckedChange: () => {} }
        : onCheckedChange === undefined
          ? {}
          : { onCheckedChange })}
      {...props}
    >
      <SwitchThumbPrimitive
        className={cn(
          "pointer-events-none block size-4 rounded-full bg-background transition-transform motion-reduce:transition-none",
          "data-checked:translate-x-[14px] data-unchecked:translate-x-0",
        )}
      />
    </SwitchPrimitive>
  );
}

export { Switch };
