import {
  SegmentedControl as SegmentedControlPrimitive,
  SegmentedControlItem as SegmentedControlItemPrimitive,
} from "@ui-sdk/react/segmented-control";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

// ui-sdk's parts set their own data-slot (segmented-control,
// segmented-control-item). It is a radio group drawn as buttons: the root
// has the radiogroup role, each item renders a button with the radio role
// and a hidden native radio, so the control keeps one tab stop and arrow
// keys move the choice. The checked item is drawn by `data-checked`, so
// no sliding indicator is measured.

type SegmentedControlProps<T extends string> = Omit<
  ComponentProps<typeof SegmentedControlPrimitive<T>>,
  "className"
> & {
  className?: string;
  /**
   * What it sits on. `page` lifts the track in dark, where the inset one is
   * all but the page's own colour; elsewhere the track is cut into the
   * surface.
   */
  on?: "surface" | "page";
};

/** ui-sdk's SegmentedControl. Name it with `aria-label` or `aria-labelledby`. */
function SegmentedControl<T extends string = string>({
  className,
  on = "surface",
  ...props
}: SegmentedControlProps<T>) {
  return (
    <SegmentedControlPrimitive<T>
      className={cn(
        "grid auto-cols-fr grid-flow-col gap-0.5 rounded-lg bg-inset p-[3px]",
        on === "page" && "dark:bg-muted",
        className,
      )}
      {...props}
    />
  );
}

type SegmentedControlItemProps = Omit<
  ComponentProps<typeof SegmentedControlItemPrimitive>,
  "className"
> & {
  className?: string;
};

/** One option: its text names it, with an icon beside it if any. */
function SegmentedControlItem({ className, ...props }: SegmentedControlItemProps) {
  return (
    <SegmentedControlItemPrimitive
      className={cn(
        "inline-flex h-7 items-center justify-center gap-1.5 rounded-md px-2 text-detail font-medium whitespace-nowrap text-muted-foreground",
        "[&_svg]:pointer-events-none [&_svg]:size-[13px] [&_svg]:shrink-0",
        "hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        "data-checked:bg-inset-chosen data-checked:text-foreground data-checked:shadow-xs",
        "data-disabled:cursor-not-allowed data-disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

export { SegmentedControl, SegmentedControlItem };
