import { Label as LabelPrimitive } from "@ui-sdk/react/label";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

type LabelProps = Omit<ComponentProps<typeof LabelPrimitive>, "className"> & {
  className?: string;
};

/** ui-sdk's Label, a native `<label>`, with shadcn's look in our tokens. */
function Label({ className, ...props }: LabelProps) {
  return (
    <LabelPrimitive
      className={cn(
        "flex items-center gap-2 text-[13px]/4 font-medium select-none peer-disabled:cursor-not-allowed peer-disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

export { Label };
