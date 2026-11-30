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
      variant: {
        default: "",
        // A reaction under a message: a 26-pixel pill on the muted colour,
        // its emoji then its count in 12px medium. Pressed (the person's
        // own), a 1px clay outline on a light clay tint, the count in the
        // mention ink, semibold. The emoji is text, drawn by the system's
        // font. Its focus outline is drawn inside its border, so a row that
        // clips what is drawn outside it (`content-visibility`) shows all of it.
        // Off, it still takes the pointer, so its tooltip shows who reacted.
        pill: [
          "rounded-full border border-muted bg-muted font-medium text-foreground",
          "focus-visible:-outline-offset-2",
          "hover:border-border hover:bg-muted hover:text-foreground",
          "data-pressed:border-clay data-pressed:bg-clay/10 data-pressed:font-semibold data-pressed:text-mention",
          "data-pressed:hover:bg-clay/15 data-pressed:hover:text-mention",
          "data-disabled:pointer-events-auto",
        ],
        // A quick reaction in the bar over a message: an emoji on a 28-pixel
        // square (with the `icon` size), outlined in clay while the person
        // has reacted with it. Off, it still takes the pointer, so its
        // tooltip can say why, but the pointer changes nothing of its look.
        emoji: [
          "text-[15px]/[18px] font-normal",
          "data-pressed:bg-clay/10 data-pressed:inset-ring data-pressed:inset-ring-clay",
          "data-disabled:pointer-events-auto",
          "data-disabled:hover:bg-transparent data-disabled:data-pressed:hover:bg-clay/10",
        ],
      },
      size: {
        default: "h-8 rounded-sm px-2",
        // A 28-pixel icon toggle, as in the message box's formatting row.
        icon: "size-7 rounded-sm",
        // A reaction's pill: 26 high, 9 pixels each side, 5 between its parts.
        pill: "h-6.5 gap-1.25 px-2.25 text-xs/4",
      },
    },
    defaultVariants: { variant: "default", size: "default" },
  },
);

type ToggleProps = Omit<ComponentProps<typeof TogglePrimitive>, "className"> &
  VariantProps<typeof toggleVariants> & {
    className?: string;
  };

/** A button that stays pressed. One with only an icon needs an `aria-label`. */
function Toggle({ className, variant, size, ...props }: ToggleProps) {
  return (
    <TogglePrimitive
      data-variant={variant ?? "default"}
      data-size={size ?? "default"}
      className={cn(toggleVariants({ variant, size }), className)}
      {...props}
    />
  );
}

export { Toggle, toggleVariants };
