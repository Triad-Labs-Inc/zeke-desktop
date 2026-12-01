import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

// UI SDK has no badge part: a badge has no behaviour, so this is a plain
// span in shadcn's shape (its name, `data-slot`, `cva` variants).

/** The pill every variant but `count` shares. */
const pill = "rounded-full px-2 py-0.5 text-xs/4 font-medium";

const badgeVariants = cva("inline-flex shrink-0 items-center whitespace-nowrap", {
  variants: {
    variant: {
      default: `${pill} bg-primary text-primary-foreground`,
      // An update to install, in the update's clay as a tint: white or
      // clay text on full clay would read below 4.5:1 at this size.
      update: `${pill} bg-clay/15 text-foreground`,
      muted: `${pill} bg-muted text-muted-foreground`,
      // A small tag beside a name, such as "Slack app" in Settings › Slack
      // › People: a round pill 20 pixels high, 11/14 text.
      tag: "h-5 rounded-full bg-muted px-[7px] text-[11px]/[14px] font-medium text-muted-foreground",
      // The clay pill of unread messages beside a direct message in the
      // sidebar, 18 pixels high and at least as wide, white Geist 11/14
      // semibold. Its number is decoration: say the count in words to
      // screen readers next to it (`unreadCountLabel` writes "99+" past 99).
      count:
        "h-[18px] min-w-[18px] justify-center rounded-full bg-clay px-[5px] font-sans text-[11px]/[14px] font-semibold text-clay-foreground",
    },
  },
  defaultVariants: {
    variant: "default",
  },
});

type BadgeProps = Omit<ComponentProps<"span">, "className"> &
  VariantProps<typeof badgeVariants> & {
    className?: string;
  };

/** A small pill of text beside a title, such as "Installed", or an unread count. */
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
