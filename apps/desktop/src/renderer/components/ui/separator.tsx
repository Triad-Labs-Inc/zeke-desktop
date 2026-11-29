import { Separator as SeparatorPrimitive } from "@ui-sdk/react/separator";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

// ui-sdk's part sets its own data-slot (separator). As in shadcn, a
// separator is decorative by default (`role="none"`): pass
// `decorative={false}` for one a screen reader should announce.

type SeparatorProps = Omit<ComponentProps<typeof SeparatorPrimitive>, "className"> & {
  className?: string;
};

/** A 1px line in the border colour, across (`horizontal`) or down (`vertical`). */
function Separator({
  className,
  orientation = "horizontal",
  decorative = true,
  ...props
}: SeparatorProps) {
  return (
    <SeparatorPrimitive
      orientation={orientation}
      decorative={decorative}
      className={cn(
        "shrink-0 bg-border",
        orientation === "horizontal" ? "h-px w-full" : "h-full w-px",
        className,
      )}
      {...props}
    />
  );
}

export { Separator };
