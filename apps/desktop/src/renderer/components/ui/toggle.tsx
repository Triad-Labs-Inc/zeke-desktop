import { Toggle as TogglePrimitive } from "@ui-sdk/react/toggle";
import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

// ui-sdk's Toggle: a native button with `aria-pressed`, drawn pressed by
// `data-pressed`. Inside a Toolbar it joins the toolbar's arrow keys.
// ui-sdk sets its own data-slot (toggle).

const toggleVariants = cva(
  [
    "inline-flex shrink-0 items-center justify-center gap-1.5 text-[13px]/4 font-medium",
    "hover:bg-accent hover:text-accent-foreground",
    "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
    "data-pressed:bg-accent data-pressed:text-accent-foreground",
    "data-disabled:pointer-events-none data-disabled:opacity-50",
    "[&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
  ],
  {
    variants: {
      size: {
        default: "h-8 rounded-sm px-2",
        // A 28-pixel icon toggle with 6 pixels of radius, as in the message box's formatting row.
        icon: "size-7 rounded-[6px]",
      },
    },
    defaultVariants: { size: "default" },
  },
);

type ToggleProps = Omit<ComponentProps<typeof TogglePrimitive>, "className"> &
  VariantProps<typeof toggleVariants> & {
    className?: string;
  };

/** A button that stays pressed. One with only an icon needs an `aria-label`. */
function Toggle({ className, size, ...props }: ToggleProps) {
  return (
    <TogglePrimitive
      data-size={size ?? "default"}
      className={cn(toggleVariants({ size }), className)}
      {...props}
    />
  );
}

export { Toggle, toggleVariants };
