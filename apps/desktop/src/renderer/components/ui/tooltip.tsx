import {
  Tooltip as TooltipPrimitive,
  TooltipContent as TooltipContentPrimitive,
  TooltipTrigger as TooltipTriggerPrimitive,
} from "@ui-sdk/react/tooltip";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

// ui-sdk groups tooltips without a provider, so there is no TooltipProvider.
// Its parts set their own data-slot (tooltip-trigger, tooltip-content).

function Tooltip(props: ComponentProps<typeof TooltipPrimitive>) {
  return <TooltipPrimitive {...props} />;
}

function TooltipTrigger(props: ComponentProps<typeof TooltipTriggerPrimitive>) {
  return <TooltipTriggerPrimitive {...props} />;
}

function TooltipContent({
  className,
  sideOffset = 6,
  ...props
}: Omit<ComponentProps<typeof TooltipContentPrimitive>, "className"> & { className?: string }) {
  return (
    <TooltipContentPrimitive
      sideOffset={sideOffset}
      className={cn(
        "window-no-drag z-50 w-fit rounded-sm bg-foreground px-2 py-1 text-xs/4 text-background",
        className,
      )}
      {...props}
    />
  );
}

export { Tooltip, TooltipContent, TooltipTrigger };
