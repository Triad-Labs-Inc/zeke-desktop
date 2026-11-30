import {
  Menu as MenuPrimitive,
  MenuContent as MenuContentPrimitive,
  MenuGroupLabel as MenuGroupLabelPrimitive,
  MenuItem as MenuItemPrimitive,
  MenuItemIndicator as MenuItemIndicatorPrimitive,
  MenuRadioGroup as MenuRadioGroupPrimitive,
  MenuRadioItem as MenuRadioItemPrimitive,
  MenuSeparator as MenuSeparatorPrimitive,
  MenuTrigger as MenuTriggerPrimitive,
} from "@ui-sdk/react/menu";
import { CheckIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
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
  /**
   * `sm`: the small menu of the bar over a message, with items 30 high
   * and its own lighter shadow (`--shadow-menu-sm` in `styles.css`).
   */
  size?: "default" | "sm";
};

/**
 * The list. ui-sdk resets a top-layer element's inset, size, border and
 * background, so these classes set them again. Its items read its `size`
 * (`data-size`, through the `menu` group).
 */
function DropdownMenuContent({
  className,
  align = "end",
  sideOffset = 4,
  size = "default",
  ...props
}: DropdownMenuContentProps) {
  return (
    <MenuContentPrimitive
      align={align}
      sideOffset={sideOffset}
      data-size={size}
      className={cn(
        "group/menu window-no-drag z-50 max-h-(--available-height) min-w-36 overflow-y-auto rounded-md border bg-popover p-1 text-popover-foreground outline-hidden",
        // Apart, never merged: `cn` cannot tell a custom shadow from a colour.
        size === "sm" ? "shadow-menu-sm" : "shadow-md",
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
 * `data-highlighted`, and a destructive one with `data-destructive`. In a
 * `size="sm"` content it is 30 high.
 */
function DropdownMenuItem({ className, variant = "default", ...props }: DropdownMenuItemProps) {
  return (
    <MenuItemPrimitive
      destructive={variant === "destructive"}
      className={cn(
        "relative flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-[13px]/4 outline-hidden select-none",
        "group-data-[size=sm]/menu:h-7.5 group-data-[size=sm]/menu:py-0 group-data-[size=sm]/menu:text-[13px]/[18px]",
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

/**
 * Radio items that share one value, shadcn's `DropdownMenuRadioGroup`.
 * Name it with a {@link DropdownMenuLabel} inside. ui-sdk keeps the menu
 * open when one is chosen, unless an item says `closeOnSelect`.
 */
function DropdownMenuRadioGroup<T extends string = string>(
  props: ComponentProps<typeof MenuRadioGroupPrimitive<T>>,
) {
  return <MenuRadioGroupPrimitive<T> {...props} />;
}

type DropdownMenuRadioItemProps = Omit<
  ComponentProps<typeof MenuRadioItemPrimitive>,
  "className" | "children"
> & {
  className?: string;
  children?: ReactNode;
};

/**
 * One choice of a radio group, with a check at its left while it is the
 * one chosen (`data-checked`), and the room for it kept while not.
 */
function DropdownMenuRadioItem({ className, children, ...props }: DropdownMenuRadioItemProps) {
  return (
    <MenuRadioItemPrimitive
      className={cn(
        "relative flex cursor-default items-center gap-2 rounded-sm py-1.5 pr-2 pl-7 text-[13px]/4 outline-hidden select-none",
        "data-highlighted:bg-accent data-highlighted:text-accent-foreground",
        "data-disabled:pointer-events-none data-disabled:opacity-50",
        className,
      )}
      {...props}
    >
      <MenuItemIndicatorPrimitive className="absolute left-2 flex size-3.5 items-center justify-center [&_svg]:size-3.5">
        <CheckIcon aria-hidden="true" />
      </MenuItemIndicatorPrimitive>
      {children}
    </MenuRadioItemPrimitive>
  );
}

type DropdownMenuLabelProps = Omit<ComponentProps<typeof MenuGroupLabelPrimitive>, "className"> & {
  className?: string;
};

/** A group's heading, which names the group: small, muted and in capitals by its style. */
function DropdownMenuLabel({ className, ...props }: DropdownMenuLabelProps) {
  return (
    <MenuGroupLabelPrimitive
      className={cn(
        "px-2 pt-1.5 pb-1 text-[11px]/4 font-medium tracking-[0.06em] text-muted-foreground uppercase",
        className,
      )}
      {...props}
    />
  );
}

/**
 * A hint of an item's key, at the item's right in the secondary colour,
 * shadcn's `DropdownMenuShortcut`: `<DropdownMenuItem>Edit
 * <DropdownMenuShortcut>E</DropdownMenuShortcut></DropdownMenuItem>`. Only
 * a hint: the key itself is the screen's to handle, and the item says it
 * with `aria-keyshortcuts`. Hidden from screen readers unless it says
 * more than the key (`aria-hidden={false}`).
 */
function DropdownMenuShortcut({ className, ...props }: ComponentProps<"span">) {
  return (
    <span
      data-slot="dropdown-menu-shortcut"
      aria-hidden="true"
      className={cn("ml-auto pl-4 text-xs/[18px] text-muted-foreground", className)}
      {...props}
    />
  );
}

type DropdownMenuSeparatorProps = Omit<
  ComponentProps<typeof MenuSeparatorPrimitive>,
  "className"
> & {
  className?: string;
};

/** A line between groups; not a focus stop. */
function DropdownMenuSeparator({ className, ...props }: DropdownMenuSeparatorProps) {
  return (
    <MenuSeparatorPrimitive className={cn("-mx-1 my-1 h-px bg-border", className)} {...props} />
  );
}

export {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
};
