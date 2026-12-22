import {
  createPopoverController,
  Popover as PopoverPrimitive,
  PopoverContent as PopoverContentPrimitive,
  PopoverTrigger as PopoverTriggerPrimitive,
} from "@ui-sdk/react/popover";
import type { ComponentProps } from "react";
import { noCaptureClass } from "../../lib/noCapture.ts";
import { cn } from "../../lib/utils.ts";

// ui-sdk's parts set their own data-slot (popover-trigger, popover-content).
// The content has the dialog role and shows in the browser's top layer
// without a portal; Escape, a press outside or focus leaving closes it, and
// focus returns to the trigger. Triggers outside the popover connect
// through a controller (`createPopoverController()`), each with its
// `payload`, which the content reads from its state: one popover serves a
// whole list.

function Popover(props: ComponentProps<typeof PopoverPrimitive>) {
  return <PopoverPrimitive {...props} />;
}

function PopoverTrigger(props: ComponentProps<typeof PopoverTriggerPrimitive>) {
  return <PopoverTriggerPrimitive {...props} />;
}

type PopoverContentProps<Payload = unknown> = Omit<
  ComponentProps<typeof PopoverContentPrimitive<Payload>>,
  "className"
> & {
  className?: string;
};

/**
 * The panel. ui-sdk resets a top-layer element's inset, size, border and
 * background, so these classes set them again. Name it with `aria-label`
 * or a title.
 */
function PopoverContent<Payload = unknown>({
  className,
  sideOffset = 6,
  ...props
}: PopoverContentProps<Payload>) {
  return (
    <PopoverContentPrimitive<Payload>
      sideOffset={sideOffset}
      className={cn(
        noCaptureClass,
        "window-no-drag z-50 w-72 rounded-md border bg-popover p-4 text-popover-foreground shadow-md outline-hidden",
        className,
      )}
      {...props}
    />
  );
}

export { createPopoverController, Popover, PopoverContent, PopoverTrigger };
