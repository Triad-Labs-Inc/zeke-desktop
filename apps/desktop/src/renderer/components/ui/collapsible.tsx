import {
  Collapsible as CollapsiblePrimitive,
  CollapsiblePanel as CollapsiblePanelPrimitive,
  CollapsibleTrigger as CollapsibleTriggerPrimitive,
} from "@ui-sdk/react/collapsible";
import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

// ui-sdk's parts set their own data-slot (collapsible, collapsible-trigger,
// collapsible-panel). The trigger is a native button with `aria-expanded`
// and `aria-controls`; the panel unmounts while closed unless it is
// `keepMounted`. Open state shows as `data-open` and `data-closed`.

type CollapsibleProps = Omit<ComponentProps<typeof CollapsiblePrimitive>, "className"> & {
  className?: string;
};

/** A panel a button shows and hides. Put its trigger and panel inside. */
function Collapsible({ className, ...props }: CollapsibleProps) {
  return <CollapsiblePrimitive className={cn("flex flex-col gap-2", className)} {...props} />;
}

const collapsibleTriggerVariants = cva("", {
  variants: {
    variant: {
      // No look of its own: style it with `render` or classes.
      plain: "",
      // A small muted line of words, such as "Have a code?": put a
      // `ChevronRightIcon` first, which turns down while open.
      disclosure: [
        "group/disclosure inline-flex items-center gap-1 self-start rounded-xs text-[13px]/[18px] font-medium text-muted-foreground hover:text-foreground",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        "[&>svg]:size-3.5 [&>svg]:transition-transform data-open:[&>svg]:rotate-90",
      ],
    },
  },
  defaultVariants: { variant: "plain" },
});

type CollapsibleTriggerProps = Omit<
  ComponentProps<typeof CollapsibleTriggerPrimitive>,
  "className"
> &
  VariantProps<typeof collapsibleTriggerVariants> & {
    className?: string;
  };

/** The button that shows and hides the panel. */
function CollapsibleTrigger({ className, variant, ...props }: CollapsibleTriggerProps) {
  return (
    <CollapsibleTriggerPrimitive
      className={cn(collapsibleTriggerVariants({ variant }), className)}
      {...props}
    />
  );
}

type CollapsiblePanelProps = Omit<ComponentProps<typeof CollapsiblePanelPrimitive>, "className"> & {
  className?: string;
};

/** What the trigger shows and hides. */
function CollapsiblePanel({ className, ...props }: CollapsiblePanelProps) {
  return <CollapsiblePanelPrimitive className={cn(className)} {...props} />;
}

export { Collapsible, CollapsiblePanel, CollapsibleTrigger };
