import {
  Menu as MenuPrimitive,
  MenuContent as MenuContentPrimitive,
  MenuItem as MenuItemPrimitive,
  MenuTrigger as MenuTriggerPrimitive,
} from "@ui-sdk/react/menu";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

// shadcn's dropdown menu over ui-sdk's Menu. ui-sdk's parts set their own
// data-slot (menu-trigger, menu-content, menu-item, ...). The content has
// the menu role and shows in the browser's top layer without a portal; the
// arrow keys move between items, Enter or Space runs one, and Escape, a
// press outside or a chosen item closes it and gives focus back to the
// trigger. A dialog an item opens is rendered outside the content (which
// unmounts when the menu closes) and opened through its `open` prop.

function DropdownMenu(props: ComponentProps<typeof MenuPrimitive>) {
  return <MenuPrimitive {...props} />;
}

function DropdownMenuTrigger(props: ComponentProps<typeof MenuTriggerPrimitive>) {
  return <MenuTriggerPrimitive {...props} />;
}

type DropdownMenuContentProps = Omit<ComponentProps<typeof MenuContentPrimitive>, "className"> & {
  className?: string;
};

/**
 * The list. ui-sdk resets a top-layer element's inset, size, border and
 * background, so these classes set them again.
 */
function DropdownMenuContent({
  className,
  align = "end",
  sideOffset = 4,
  ...props
}: DropdownMenuContentProps) {
  return (
    <MenuContentPrimitive
      align={align}
      sideOffset={sideOffset}
      className={cn(
        "window-no-drag z-50 max-h-(--available-height) min-w-36 overflow-y-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-md outline-hidden",
        className,
      )}
      {...props}
    />
  );
}

type DropdownMenuItemProps = Omit<ComponentProps<typeof MenuItemPrimitive>, "className"> & {
  className?: string;
  /** `destructive` is ui-sdk's own `destructive` prop, shown in shadcn's way. */
  variant?: "default" | "destructive";
};

/**
 * One action. ui-sdk marks the item under the pointer or the keyboard with
 * `data-highlighted`, and a destructive one with `data-destructive`.
 */
function DropdownMenuItem({ className, variant = "default", ...props }: DropdownMenuItemProps) {
  return (
    <MenuItemPrimitive
      destructive={variant === "destructive"}
      className={cn(
        "relative flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-[13px]/4 outline-hidden select-none",
        "data-highlighted:bg-accent data-highlighted:text-accent-foreground",
        "data-destructive:text-destructive data-destructive:data-highlighted:bg-destructive/10 data-destructive:data-highlighted:text-destructive",
        "data-disabled:pointer-events-none data-disabled:opacity-50",
        "[&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
        className,
      )}
      {...props}
    />
  );
}

export { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger };
