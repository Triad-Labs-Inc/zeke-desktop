import {
  Toolbar as ToolbarPrimitive,
  ToolbarButton as ToolbarButtonPrimitive,
  ToolbarGroup as ToolbarGroupPrimitive,
  ToolbarSeparator as ToolbarSeparatorPrimitive,
} from "@ui-sdk/react/toolbar";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

// ui-sdk's Toolbar: one tab stop, and the arrow keys move between its
// buttons, toggles and fields (roving focus). Toggles inside join it on
// their own. ui-sdk's parts set their own data-slot (toolbar,
// toolbar-button, toolbar-group, toolbar-separator).

type ToolbarProps = Omit<ComponentProps<typeof ToolbarPrimitive>, "className"> & {
  className?: string;
};

/** A row of controls. Name it with `aria-label`. */
function Toolbar({ className, ...props }: ToolbarProps) {
  return <ToolbarPrimitive className={cn("flex items-center gap-0.5", className)} {...props} />;
}

type ToolbarGroupProps = Omit<ComponentProps<typeof ToolbarGroupPrimitive>, "className"> & {
  className?: string;
};

/** Related controls; name the group with `aria-label`. */
function ToolbarGroup({ className, ...props }: ToolbarGroupProps) {
  return (
    <ToolbarGroupPrimitive className={cn("flex items-center gap-0.5", className)} {...props} />
  );
}

type ToolbarButtonProps = Omit<ComponentProps<typeof ToolbarButtonPrimitive>, "className"> & {
  className?: string;
};

/**
 * A 28-pixel icon button with 6 pixels of radius and a 16-pixel icon.
 * Give it an `aria-label`.
 */
function ToolbarButton({ className, ...props }: ToolbarButtonProps) {
  return (
    <ToolbarButtonPrimitive
      className={cn(
        "inline-flex size-7 shrink-0 items-center justify-center rounded-[6px] text-muted-foreground",
        "hover:bg-accent hover:text-accent-foreground",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        "data-disabled:pointer-events-none data-disabled:opacity-50",
        "[&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
        className,
      )}
      {...props}
    />
  );
}

type ToolbarSeparatorProps = Omit<ComponentProps<typeof ToolbarSeparatorPrimitive>, "className"> & {
  className?: string;
};

/** A line between groups: 1 by 18 pixels, in the border colour. */
function ToolbarSeparator({ className, ...props }: ToolbarSeparatorProps) {
  return (
    <ToolbarSeparatorPrimitive
      className={cn("mx-1 h-[18px] w-px shrink-0 bg-border", className)}
      {...props}
    />
  );
}

export { Toolbar, ToolbarButton, ToolbarGroup, ToolbarSeparator };
