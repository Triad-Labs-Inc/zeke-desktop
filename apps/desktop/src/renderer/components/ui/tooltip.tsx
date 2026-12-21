import {
  createTooltipController,
  Tooltip as TooltipPrimitive,
  TooltipContent as TooltipContentPrimitive,
  TooltipTrigger as TooltipTriggerPrimitive,
} from "@ui-sdk/react/tooltip";
import type { ComponentProps } from "react";
import { noCaptureClass } from "../../lib/noCapture.ts";
import { cn } from "../../lib/utils.ts";

// ui-sdk groups tooltips without a provider, so there is no TooltipProvider.
// Its parts set their own data-slot (tooltip-trigger, tooltip-content).

function Tooltip(props: ComponentProps<typeof TooltipPrimitive>) {
  return <TooltipPrimitive {...props} />;
}

function TooltipTrigger(props: ComponentProps<typeof TooltipTriggerPrimitive>) {
  return <TooltipTriggerPrimitive {...props} />;
}

/**
 * The content. Its `children` can be a function of its state, which
 * carries the `payload` of the trigger that opened it, for one tooltip
 * shared by many triggers through `createTooltipController()`.
 */
function TooltipContent<Payload = unknown>({
  className,
  sideOffset = 6,
  ...props
}: Omit<ComponentProps<typeof TooltipContentPrimitive<Payload>>, "className"> & {
  className?: string;
}) {
  return (
    <TooltipContentPrimitive<Payload>
      sideOffset={sideOffset}
      className={cn(
        noCaptureClass,
        "window-no-drag z-50 w-fit rounded-sm bg-foreground px-2 py-1 text-xs/4 text-background",
        className,
      )}
      {...props}
    />
  );
}

export { createTooltipController, Tooltip, TooltipContent, TooltipTrigger };
