import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

// UI SDK has no badge part: a badge has no behaviour, so this is a plain
// span in shadcn's shape (its name, `data-slot`, `cva` variants).

/** The pill every variant with words shares. */
const pill = "rounded-full px-2 py-0.5 text-xs font-medium";

const badgeVariants = cva("inline-flex shrink-0 items-center whitespace-nowrap", {
  variants: {
    variant: {
      default: `${pill} bg-count text-count-foreground`,
      // An update to install: something to press, so a soft steel.
      update: `${pill} bg-primary-soft text-foreground`,
      muted: `${pill} bg-muted text-muted-foreground`,
      // Status pills, each a tint of its hue with deeper ink (styles.css,
      // `--pill-*`), with room for a `StatusDot` before the word: a link
      // that works ("Connected"), and one that does not ("Needs attention").
      connected: `${pill} gap-1.5 bg-pill-connected text-pill-connected-foreground`,
      danger: `${pill} gap-1.5 bg-pill-danger text-pill-danger-foreground`,
      // "EXT" beside a Slack channel shared with another company: a compact
      // 16px grey chip. Say "Shared with another
      // company" in words to screen readers; the three letters are for the eye.
      external:
        "h-4 rounded-[4px] bg-pill-external px-[5px] text-2xs leading-none font-semibold tracking-[0.04em] text-pill-external-foreground",
      // The same in Home's sidebar, smaller: there only what is new stands out.
      "external-sm":
        "h-3.5 rounded-[3px] bg-pill-external px-1 text-3xs leading-none font-semibold tracking-[0.04em] text-pill-external-foreground",
      // A small tag beside a name, such as "Slack app" in Settings › Slack
      // › People: a round pill 20 pixels high.
      tag: "h-5 rounded-full bg-muted px-[7px] text-xs font-medium text-muted-foreground",
      // The pill of what needs the person, in ink: mentions, the Inbox,
      // approvals. 18 pixels high and at least as wide, 11/14 semibold: a
      // count may be under 12px (`--text-2xs`). Its number is decoration:
      // say the count in words to screen readers next to it
      // (`unreadCountLabel` writes "99+" past 99).
      count:
        "h-[18px] min-w-[18px] justify-center rounded-full bg-count px-[5px] font-sans text-2xs font-semibold tabular-nums text-count-foreground",
      // The same a step quieter, for the unread messages of a direct message.
      "count-quiet":
        "h-[18px] min-w-[18px] justify-center rounded-full bg-count-quiet px-[5px] font-sans text-2xs font-semibold tabular-nums text-count-quiet-foreground",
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
