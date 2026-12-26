import {
  Select as SelectPrimitive,
  SelectContent as SelectContentPrimitive,
  SelectItem as SelectItemPrimitive,
  SelectItemIndicator as SelectItemIndicatorPrimitive,
  SelectTrigger as SelectTriggerPrimitive,
  SelectValue as SelectValuePrimitive,
} from "@ui-sdk/react/select";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { noCaptureClass } from "../../lib/noCapture.ts";
import { cn } from "../../lib/utils.ts";

// ui-sdk's parts set their own data-slot (select-trigger, select-content,
// select-item, ...). The trigger is a combobox and the list a listbox; the
// list opens in the browser's top layer, so no portal is needed.

/** ui-sdk's Select for one string value. Control it with `value` and `onValueChange`. */
function Select(props: ComponentProps<typeof SelectPrimitive<string, false>>) {
  return <SelectPrimitive {...props} />;
}

type SelectTriggerProps = Omit<
  ComponentProps<typeof SelectTriggerPrimitive>,
  "className" | "children"
> & {
  className?: string;
  children?: ReactNode;
  size?: "sm" | "default";
};

/** The button that opens the list. Name it with a label or `aria-label`. */
function SelectTrigger({ className, size = "default", children, ...props }: SelectTriggerProps) {
  return (
    <SelectTriggerPrimitive
      data-size={size}
      className={cn(
        "flex w-fit items-center justify-between gap-1.5 rounded-sm border border-input bg-transparent px-2.5 text-detail whitespace-nowrap text-foreground dark:bg-quiet-button",
        "hover:bg-accent dark:hover:bg-quiet-button-hover focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none",
        "data-disabled:pointer-events-none data-disabled:opacity-50 data-placeholder:text-muted-foreground",
        "[&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
        "data-[size=default]:h-8 data-[size=sm]:h-7",
        className,
      )}
      {...props}
    >
      {children}
      <ChevronDownIcon aria-hidden="true" />
    </SelectTriggerPrimitive>
  );
}

function SelectValue(props: ComponentProps<typeof SelectValuePrimitive>) {
  return <SelectValuePrimitive {...props} />;
}

type SelectContentProps = Omit<ComponentProps<typeof SelectContentPrimitive>, "className"> & {
  className?: string;
};

/**
 * The list. ui-sdk resets a top-layer element's inset, size, border and
 * background, so these classes set them again.
 */
function SelectContent({
  className,
  sideOffset = 4,
  align = "start",
  ...props
}: SelectContentProps) {
  return (
    <SelectContentPrimitive
      sideOffset={sideOffset}
      align={align}
      className={cn(
        noCaptureClass,
        "window-no-drag z-50 min-w-(--anchor-width) overflow-y-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-md outline-hidden",
        "max-h-(--available-height)",
        className,
      )}
      {...props}
    />
  );
}

type SelectItemProps = Omit<
  ComponentProps<typeof SelectItemPrimitive<string>>,
  "className" | "children"
> & {
  className?: string;
  children?: ReactNode;
};

/** One choice, with a check while it is the selected one. */
function SelectItem({ className, children, ...props }: SelectItemProps) {
  return (
    <SelectItemPrimitive
      className={cn(
        "relative flex cursor-default min-h-8 items-center gap-2 rounded-sm py-1.5 pr-8 pl-2 text-sm outline-none select-none",
        "data-disabled:pointer-events-none data-disabled:opacity-50 data-highlighted:bg-accent data-highlighted:text-accent-foreground",
        className,
      )}
      {...props}
    >
      {children}
      <SelectItemIndicatorPrimitive className="absolute right-2 flex size-4 items-center justify-center">
        <CheckIcon aria-hidden="true" className="size-4" />
      </SelectItemIndicatorPrimitive>
    </SelectItemPrimitive>
  );
}

export { Select, SelectContent, SelectItem, SelectTrigger, SelectValue };
