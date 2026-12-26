import { Button as ButtonPrimitive } from "@ui-sdk/react/button";
import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";
import { offTakesPointerClass } from "./off-control.ts";

const buttonVariants = cva(
  [
    "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-sm text-detail font-medium whitespace-nowrap",
    "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
    "data-disabled:pointer-events-none data-disabled:opacity-50 data-pending:cursor-progress data-pending:opacity-60",
    "[&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
  ],
  {
    variants: {
      variant: {
        default:
          "bg-primary text-primary-foreground hover:bg-primary-hover active:bg-primary-pressed",
        // An action that deletes, such as a confirmation's Delete.
        destructive: "bg-destructive text-destructive-foreground hover:bg-destructive/90",
        outline:
          "border border-input bg-quiet-button hover:bg-quiet-button-hover hover:text-accent-foreground",
        // A filled button that is not the main action, such as those of a
        // picture opened large, on its dark surface.
        secondary: "bg-secondary text-secondary-foreground hover:bg-sidebar-accent",
        ghost: "hover:bg-accent hover:text-accent-foreground",
        link: "text-link underline-offset-4 hover:underline",
        // A row that is a button, such as the line under a message with
        // replies: its border is always there, transparent until hover or
        // keyboard focus show it on the surface colour, so it never
        // changes size. Its text is normal weight (a part that should
        // stand out sets its own), and the focus outline is drawn inside
        // its border so tight row layouts never clip it.
        row: [
          "border border-transparent text-left font-normal whitespace-normal",
          "hover:border-border hover:bg-background focus-visible:border-border focus-visible:bg-background",
          "focus-visible:-outline-offset-2",
        ],
        // A few words in a line of text that are a button, such as
        // "(edited)" after a message: no box of its own and the text's own
        // weight, so the line looks the same as with plain text; the
        // caller gives its size and colour. Only the focus outline shows
        // it is a button. Use it with the `inline` size.
        inline: "inline rounded-xs font-normal",
        // A table row's action in words, such as the Members tab's Match:
        // the text colour, underlined on hover, no box of its own. Use it
        // with the `inline` size.
        "row-action": "rounded-xs text-foreground underline-offset-4 hover:underline",
        // Add reaction beside reactions' pills (with the `pill` size): an
        // outline on no background, its icon in the secondary colour, the
        // focus outline inside its border as a pill's. Off, it still takes
        // the pointer, so its tooltip can say why, but the pointer changes
        // nothing of its look.
        reaction: [
          "border border-border text-muted-foreground hover:bg-accent hover:text-accent-foreground",
          "focus-visible:-outline-offset-2",
          offTakesPointerClass,
          "data-disabled:hover:text-muted-foreground",
          // Reacting off in the whole list, as a pill (`toggle.tsx`).
          "in-data-reacting-blocked:opacity-50 in-data-reacting-blocked:hover:bg-transparent",
          "in-data-reacting-blocked:hover:text-muted-foreground",
        ],
        // A small round button on a corner of a tile, such as the cross
        // that takes a file out of the message box's tray: dark, with a
        // ring of the surface colour around it. Use it with the `badge` size.
        badge: [
          "rounded-full border-2 border-card bg-foreground text-background hover:bg-foreground/85",
          "focus-visible:outline-offset-1",
        ],
        // The message box's Send: `default` while it can send; while it
        // cannot, no background and a pale icon, at full opacity (also
        // while pending, which is disabled too) so that colour is the one
        // shown.
        send: [
          "bg-primary text-primary-foreground hover:bg-primary-hover active:bg-primary-pressed",
          "data-disabled:bg-transparent data-disabled:text-border-strong data-disabled:opacity-100 data-pending:opacity-100",
        ],
      },
      size: {
        // The two heights of a button with words in the app: 32 pixels with 14px text,
        // and 28 pixels with 13px text where room is short (a header, a
        // toolbar, a row). A call site adds neither a height nor a text size.
        default: "h-8 px-3 text-sm",
        sm: "h-7 px-2.5 [&_svg]:size-3.5",
        // The one action of an onboarding card, across its width.
        onboarding: "h-10 w-full px-3 text-sm",
        // The same two heights, square, for an icon alone.
        icon: "size-8",
        // An icon button in a 28-pixel row, such as the message box's.
        "icon-row": "h-7 w-8",
        "icon-sm": "size-7",
        // A 24-pixel square, the least a pointer can be asked to hit: a
        // sidebar row's own menu, or a cross inside a field.
        "icon-xs": "size-6 [&_svg]:size-3.5",
        // A round 34-by-26 icon button beside reactions' pills (Add reaction).
        pill: "h-6.5 w-8.5 rounded-full [&_svg]:size-[15px]",
        // A 36-pixel round icon button, such as the arrows of a picture's large view.
        "icon-round": "size-9 rounded-full",
        // A `row` with 4 pixels inside its border.
        row: "rounded-md p-1",
        // An 18-pixel circle with an 8-pixel icon, for `badge`; it answers
        // the pointer 5 pixels past its edge, a 28-pixel target.
        badge:
          "size-[18px] after:absolute after:-inset-[7px] after:rounded-full after:content-[''] [&_svg]:size-2",
        // No padding: `inline` takes the room of its text only.
        inline: "",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

type ButtonProps = Omit<ComponentProps<typeof ButtonPrimitive>, "className"> &
  VariantProps<typeof buttonVariants> & {
    className?: string;
  };

/**
 * ui-sdk's Button with our look. It keeps ui-sdk's behaviour: an `onClick`
 * that returns a Promise keeps the button pending (`data-pending`) until it
 * settles.
 */
function Button({ className, variant, size, ...props }: ButtonProps) {
  return (
    <ButtonPrimitive
      data-variant={variant ?? "default"}
      data-size={size ?? "default"}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
}

type PlainButtonProps = Omit<ComponentProps<"button">, "type" | "disabled"> &
  VariantProps<typeof buttonVariants> & {
    /** Does nothing, and says so, but keeps the focus (as ui-sdk's Button does). */
    disabled?: boolean;
  };

/**
 * {@link Button}'s look on a plain `<button>`, with no ui-sdk part behind
 * it: for a button a list mounts many times over, such as a message's
 * picture or file card, where mounting a ui-sdk Button each time was most
 * of the cost of opening a channel of them (`test/messageListBenchmark.test.tsx`).
 * It has no pending state; `disabled` keeps the button focusable
 * (`aria-disabled`), so a press that disables it never drops the focus.
 */
function PlainButton({
  className,
  variant,
  size,
  disabled = false,
  onClick,
  ...props
}: PlainButtonProps) {
  return (
    <button
      type="button"
      data-variant={variant ?? "default"}
      data-size={size ?? "default"}
      aria-disabled={disabled ? true : undefined}
      data-disabled={disabled ? "" : undefined}
      className={cn(buttonVariants({ variant, size }), className)}
      onClick={disabled ? undefined : onClick}
      {...props}
    />
  );
}

export { Button, buttonVariants, PlainButton };
