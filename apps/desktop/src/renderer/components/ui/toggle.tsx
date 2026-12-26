import { Toggle as TogglePrimitive } from "@ui-sdk/react/toggle";
import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";
import { offTakesPointerClass } from "./off-control.ts";

// ui-sdk's Toggle: a native button with `aria-pressed`, drawn pressed by
// `data-pressed`. Inside a Toolbar it joins the toolbar's arrow keys.
// ui-sdk sets its own data-slot (toggle).

const toggleVariants = cva(
  [
    "inline-flex shrink-0 items-center justify-center gap-1.5 text-detail font-medium",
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
        // A reaction under a message: a 26-pixel pill on a faint grey,
        // its emoji then its count in 12px medium. Pressed (the person's
        // own), a 1px steel outline on a soft steel tint, the count in
        // steel, semibold. The emoji is text, drawn by the system's
        // font. Its focus outline is drawn inside its border so tight row
        // layouts never clip it.
        // Off, it still takes the pointer, so its tooltip shows who reacted,
        // and the pointer changes nothing of its look. Reacting off in a
        // whole list (`data-reacting-blocked` on the list, which the
        // connection sets: no pill renders for it) looks the same, dimmed.
        pill: [
          "rounded-full border border-border bg-card-fill font-medium text-foreground",
          "focus-visible:-outline-offset-2",
          "hover:border-border-strong hover:bg-card-fill hover:text-foreground",
          "data-pressed:border-primary data-pressed:bg-primary-soft data-pressed:font-semibold data-pressed:text-primary",
          "data-pressed:hover:border-primary-hover data-pressed:hover:bg-primary-soft data-pressed:hover:text-primary-hover",
          "data-disabled:pointer-events-auto data-disabled:hover:border-border",
          "data-disabled:data-pressed:hover:border-primary data-disabled:data-pressed:hover:text-primary",
          "in-data-reacting-blocked:opacity-50 in-data-reacting-blocked:hover:border-border",
          "in-data-reacting-blocked:data-pressed:hover:border-primary in-data-reacting-blocked:data-pressed:hover:text-primary",
        ],
        // A quick reaction in the bar over a message: an emoji on a 28-pixel
        // square (with the `icon` size), outlined in steel while the person
        // has reacted with it. Off, it still takes the pointer, so its
        // tooltip can say why, but the pointer changes nothing of its look.
        emoji: [
          "text-heading font-normal",
          "data-pressed:bg-primary-soft data-pressed:inset-ring data-pressed:inset-ring-primary",
          offTakesPointerClass,
          "data-disabled:data-pressed:hover:bg-primary-soft",
        ],
      },
      size: {
        default: "h-8 rounded-sm px-2",
        // A 28-pixel icon toggle, as in the message box's formatting row.
        icon: "size-7 rounded-sm",
        // A reaction's pill: 26 high, 9 pixels each side, 5 between its parts.
        pill: "h-6.5 gap-1.25 px-2.25 text-xs",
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

type PlainToggleProps = Omit<
  ComponentProps<"button">,
  "className" | "type" | "disabled" | "aria-pressed" | "onClick"
> &
  VariantProps<typeof toggleVariants> & {
    className?: string;
    pressed: boolean;
    /** Off: it says so (`aria-disabled`), stays focusable for its tooltip, and a press does nothing. */
    disabled?: boolean;
    onPressedChange: (pressed: boolean) => void;
  };

/**
 * A toggle with no behaviour layer: a native button with `aria-pressed`,
 * drawn as {@link Toggle} is (`data-pressed`, `data-disabled`), for a list
 * that draws hundreds, such as the reaction pills under messages, where
 * UI SDK's parts cost too much per row. It joins no toolbar's arrow keys
 * by itself: its row handles them.
 */
function PlainToggle({
  className,
  variant,
  size,
  pressed,
  disabled = false,
  onPressedChange,
  ...props
}: PlainToggleProps) {
  return (
    <button
      type="button"
      data-slot="toggle"
      data-variant={variant ?? "default"}
      data-size={size ?? "default"}
      aria-pressed={pressed}
      aria-disabled={disabled ? true : undefined}
      data-pressed={pressed ? "" : undefined}
      data-disabled={disabled ? "" : undefined}
      onClick={disabled ? undefined : () => onPressedChange(!pressed)}
      className={cn(toggleVariants({ variant, size }), className)}
      {...props}
    />
  );
}

export { PlainToggle, Toggle, toggleVariants };
