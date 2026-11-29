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
// toolbar-group, toolbar-separator, toolbar-button).

type ToolbarProps = Omit<ComponentProps<typeof ToolbarPrimitive>, "className"> & {
  className?: string;
};

/** A row of controls. Name it with `aria-label`. */
function Toolbar({ className, ...props }: ToolbarProps) {
  return <ToolbarPrimitive className={cn("flex items-center gap-0.5", className)} {...props} />;
}

/**
 * A plain button in the row, joining its arrow keys. It has no look of
 * its own: render our `Button` through it (`render={<Button … />}`), and a
 * menu trigger the same way, as UI SDK asks for a menu in a toolbar.
 */
function ToolbarButton(props: ComponentProps<typeof ToolbarButtonPrimitive>) {
  return <ToolbarButtonPrimitive {...props} />;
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

type ToolbarSeparatorProps = Omit<ComponentProps<typeof ToolbarSeparatorPrimitive>, "className"> & {
  className?: string;
};

/** A line between groups: 1 by 18 pixels, in the border colour. */
function ToolbarSeparator({ className, ...props }: ToolbarSeparatorProps) {
  return (
    <ToolbarSeparatorPrimitive
      className={cn("mx-1 h-4.5 w-px shrink-0 bg-border", className)}
      {...props}
    />
  );
}

export { Toolbar, ToolbarButton, ToolbarGroup, ToolbarSeparator };
