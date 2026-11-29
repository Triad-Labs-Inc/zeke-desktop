import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

// UI SDK has no badge part: a badge has no behaviour, so this is a plain
// span in shadcn's shape (its name, `data-slot`, `cva` variants).

const badgeVariants = cva(
  "inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs/4 font-medium whitespace-nowrap",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground",
        // An update to install, in the update's clay as a tint: white or
        // clay text on full clay would read below 4.5:1 at this size.
        update: "bg-clay/15 text-foreground",
        muted: "bg-muted text-muted-foreground",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

type BadgeProps = Omit<ComponentProps<"span">, "className"> &
  VariantProps<typeof badgeVariants> & {
    className?: string;
  };

/** A small pill of text beside a title, such as "Installed". */
function Badge({ className, variant, ...props }: BadgeProps) {
  return (
    <span
      data-slot="badge"
      data-variant={variant ?? "default"}
      className={cn(badgeVariants({ variant }), className)}
      {...props}
    />
  );
}

export { Badge, badgeVariants };
