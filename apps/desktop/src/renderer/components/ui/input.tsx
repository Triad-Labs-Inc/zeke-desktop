import { Input as InputPrimitive } from "@ui-sdk/react/input";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

type InputProps = Omit<ComponentProps<typeof InputPrimitive>, "className"> & {
  className?: string;
};

/**
 * ui-sdk's Input, a native `<input>`, with shadcn's look in our tokens. It
 * keeps ui-sdk's behaviour, such as `onValueChange` and its data attributes
 * (`data-filled`, `data-disabled`).
 */
function Input({ className, ...props }: InputProps) {
  return (
    <InputPrimitive
      className={cn(
        "h-8 w-full min-w-0 rounded-sm border border-input bg-transparent px-2.5 py-1 text-[13px]/4 text-foreground outline-none dark:bg-input/30",
        "placeholder:text-muted-foreground selection:bg-primary selection:text-primary-foreground",
        "focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50",
        "aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40",
        "data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

export { Input };
