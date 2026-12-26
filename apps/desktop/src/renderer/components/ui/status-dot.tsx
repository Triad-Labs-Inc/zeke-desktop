import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

// UI SDK has no status dot: a dot has no behaviour, so this is a plain span
// in shadcn's shape (its name, `data-slot`, `cva` variants), like the badge.

const statusDotVariants = cva("inline-block size-[7px] shrink-0 rounded-full", {
  variants: {
    variant: {
      // A link that works, such as Slack's "Connected".
      connected: "bg-connected",
      // Something on its way: connecting, copying a history.
      working: "bg-working",
      // Something to install.
      update: "bg-primary",
      // Something to put right, when it is not broken: a warning has no colour.
      notice: "bg-foreground",
      // Something that needs the person: a connection to make again.
      attention: "bg-destructive",
      // Nothing known yet, such as updates not checked.
      quiet: "bg-border-strong",
    },
  },
  defaultVariants: {
    variant: "connected",
  },
});

type StatusDotProps = Omit<ComponentProps<"span">, "className" | "children"> &
  VariantProps<typeof statusDotVariants> & {
    className?: string;
  };

/**
 * The 7-pixel dot before a status's word. Only for the eye: the word beside
 * it says the status, so the dot is hidden from screen readers.
 */
function StatusDot({ className, variant, ...props }: StatusDotProps) {
  return (
    <span
      aria-hidden="true"
      data-slot="status-dot"
      data-variant={variant ?? "connected"}
      className={cn(statusDotVariants({ variant }), className)}
      {...props}
    />
  );
}

export { StatusDot, statusDotVariants };
