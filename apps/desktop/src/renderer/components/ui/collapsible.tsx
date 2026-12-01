import {
  Collapsible as CollapsiblePrimitive,
  CollapsiblePanel as CollapsiblePanelPrimitive,
  CollapsibleTrigger as CollapsibleTriggerPrimitive,
} from "@ui-sdk/react/collapsible";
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

type CollapsibleTriggerProps = Omit<
  ComponentProps<typeof CollapsibleTriggerPrimitive>,
  "className"
> & {
  className?: string;
};

/** The button that shows and hides the panel. Style it with `render` or classes. */
function CollapsibleTrigger({ className, ...props }: CollapsibleTriggerProps) {
  return <CollapsibleTriggerPrimitive className={cn(className)} {...props} />;
}

type CollapsiblePanelProps = Omit<ComponentProps<typeof CollapsiblePanelPrimitive>, "className"> & {
  className?: string;
};

/** What the trigger shows and hides. */
function CollapsiblePanel({ className, ...props }: CollapsiblePanelProps) {
  return <CollapsiblePanelPrimitive className={cn(className)} {...props} />;
}

export { Collapsible, CollapsiblePanel, CollapsibleTrigger };
