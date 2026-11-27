import { Textarea as TextareaPrimitive } from "@ui-sdk/react/textarea";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

type TextareaProps = Omit<ComponentProps<typeof TextareaPrimitive>, "className"> & {
  className?: string;
};

/**
 * ui-sdk's Textarea, a native `<textarea>`, with shadcn's look in our
 * tokens. It keeps ui-sdk's behaviour, such as `onValueChange`, `autoResize`
 * (bounded by the `min-h-*` and `max-h-*` classes; ui-sdk sizes it with
 * `field-sizing: content`, an inline style the Content Security Policy
 * allows) and its data attributes (`data-filled`, `data-readonly`).
 */
function Textarea({ className, ...props }: TextareaProps) {
  return (
    <TextareaPrimitive
      className={cn(
        "w-full min-w-0 resize-none rounded-sm border border-input bg-transparent px-2.5 py-1.5 text-[14px]/[22px] text-foreground outline-none dark:bg-input/30",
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

export { Textarea };
