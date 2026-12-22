import {
  Menu as MenuPrimitive,
  MenuCheckboxItem as MenuCheckboxItemPrimitive,
  MenuContent as MenuContentPrimitive,
  MenuGroup as MenuGroupPrimitive,
  MenuGroupLabel as MenuGroupLabelPrimitive,
  MenuItem as MenuItemPrimitive,
  MenuItemIndicator as MenuItemIndicatorPrimitive,
  MenuRadioGroup as MenuRadioGroupPrimitive,
  MenuRadioItem as MenuRadioItemPrimitive,
  MenuSeparator as MenuSeparatorPrimitive,
  MenuSub as MenuSubPrimitive,
  MenuSubContent as MenuSubContentPrimitive,
  MenuSubTrigger as MenuSubTriggerPrimitive,
  MenuTrigger as MenuTriggerPrimitive,
} from "@ui-sdk/react/menu";
import { CheckIcon, ChevronRightIcon } from "lucide-react";
import { type ComponentProps, type ReactNode, useId } from "react";
import { noCaptureClass } from "../../lib/noCapture.ts";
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
   * `sm`: the small menu of the bar over a message, with items 32 high in 14 on 20
   * and its own lighter shadow (`--shadow-menu-sm` in `styles.css`).
   */
  size?: "default" | "sm";
};

/**
 * The list. ui-sdk resets a top-layer element's inset, size, border and
 * background, so these classes set them again. Its items read its `size`
 * (`data-size`, through the `menu` group).
 *
 * ui-sdk flips the list to the other side of its trigger and shifts it
 * along to stay on screen, `collisionPadding` from the window's edges, and
 * says the room it has (`--available-width`, `--available-height`): the
 * list never grows past either, and an item's description wraps inside.
 */
function DropdownMenuContent({
  className,
  align = "end",
  sideOffset = 4,
  collisionPadding = 8,
  size = "default",
  ...props
}: DropdownMenuContentProps) {
  return (
    <MenuContentPrimitive
      align={align}
      sideOffset={sideOffset}
      collisionPadding={collisionPadding}
      data-size={size}
      className={cn(
        noCaptureClass,
        "group/menu window-no-drag z-50 max-h-(--available-height) max-w-(--available-width) min-w-36 overflow-x-hidden overflow-y-auto rounded-md border bg-popover p-1 text-popover-foreground outline-hidden",
        // Apart, never merged: `cn` cannot tell a custom shadow from a colour.
        size === "sm" ? "shadow-menu-sm" : "shadow-md",
        className,
      )}
      {...props}
    />
  );
}

type DropdownMenuItemProps = Omit<
  ComponentProps<typeof MenuItemPrimitive>,
  "className" | "children"
> & {
  className?: string;
  children?: ReactNode;
  /** `destructive` is ui-sdk's own `destructive` prop, shown in shadcn's way. */
  variant?: "default" | "destructive";
  /**
   * A muted line under the label, such as why a disabled item is off: a
   * disabled item shows no tooltip. It wraps, and the screen reader reads
   * it as the item's description. Never a `DropdownMenuShortcut`, a second
   * column that runs off the menu.
   */
  description?: ReactNode;
};

/**
 * One action. ui-sdk marks the item under the pointer or the keyboard with
 * `data-highlighted`, and a destructive one with `data-destructive`. In a
 * `size="sm"` content it is 32 high, its label 14 on 20.
 *
 * With a `description`, the item is a column (`data-described`) that grows
 * to hold it, at least 32 high in a `size="sm"` content: the label, then
 * the description. The label names the item (`aria-labelledby`), the
 * description describes it (`aria-describedby`), and typeahead matches the
 * label alone (ui-sdk's `label`: the one passed, else the children when
 * they are text alone; children that also hold a `DropdownMenuShortcut`
 * need `label` passed, or typeahead reads the shortcut too). A
 * disabled item fades its label only; the description stays at the full
 * muted colour, muted on a destructive item too, so it can be read. A
 * disabled item stays focusable, and Enter or a press does nothing.
 */
function DropdownMenuItem({
  className,
  variant = "default",
  description,
  label,
  children,
  ...props
}: DropdownMenuItemProps) {
  const labelId = useId();
  const descriptionId = useId();
  const described = description !== undefined && description !== null;
  const typeaheadLabel =
    described && label === undefined && typeof children === "string" ? children : label;
  return (
    <MenuItemPrimitive
      destructive={variant === "destructive"}
      {...(typeaheadLabel === undefined ? {} : { label: typeaheadLabel })}
      data-described={described ? "" : undefined}
      aria-labelledby={described ? labelId : undefined}
      aria-describedby={described ? descriptionId : undefined}
      className={cn(
        "relative flex cursor-default rounded-sm px-2 py-1.5 text-[13px]/4 outline-hidden select-none",
        described
          ? "flex-col items-stretch gap-0.5 group-data-[size=sm]/menu:min-h-8 group-data-[size=sm]/menu:text-[14px]/5"
          : "items-center gap-2 group-data-[size=sm]/menu:h-8 group-data-[size=sm]/menu:py-0 group-data-[size=sm]/menu:text-[14px]/5",
        "data-highlighted:bg-accent data-highlighted:text-accent-foreground",
        "data-destructive:text-destructive data-destructive:data-highlighted:bg-destructive/10 data-destructive:data-highlighted:text-destructive",
        described
          ? "data-disabled:pointer-events-none"
          : "data-disabled:pointer-events-none data-disabled:opacity-50",
        "[&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
        className,
      )}
      {...props}
    >
      {described ? (
        <>
          <span id={labelId} className="flex items-center gap-2 in-data-disabled:opacity-50">
            {children}
          </span>
          <span
            id={descriptionId}
            className="text-xs/4 whitespace-normal text-muted-foreground [overflow-wrap:anywhere]"
          >
            {description}
          </span>
        </>
      ) : (
        children
      )}
    </MenuItemPrimitive>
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

type DropdownMenuCheckboxItemProps = Omit<
  ComponentProps<typeof MenuCheckboxItemPrimitive>,
  "className" | "children"
> & {
  className?: string;
  children?: ReactNode;
};

/**
 * An item that turns one setting on or off, shadcn's
 * `DropdownMenuCheckboxItem`: a check at its left while on (`data-checked`),
 * the room for it kept while off. ui-sdk keeps the menu open when it is
 * pressed, unless it says `closeOnSelect`.
 */
function DropdownMenuCheckboxItem({
  className,
  children,
  ...props
}: DropdownMenuCheckboxItemProps) {
  return (
    <MenuCheckboxItemPrimitive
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
    </MenuCheckboxItemPrimitive>
  );
}

/**
 * Items that belong together, shadcn's `DropdownMenuGroup`: name it with
 * a {@link DropdownMenuLabel} inside, which needs a group around it.
 */
function DropdownMenuGroup(props: ComponentProps<typeof MenuGroupPrimitive>) {
  return <MenuGroupPrimitive {...props} />;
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

/**
 * A submenu, shadcn's `DropdownMenuSub`: put a {@link DropdownMenuSubTrigger}
 * and a {@link DropdownMenuSubContent} inside, in a menu's content. The
 * arrow key toward it or the pointer opens it; Escape closes it alone and
 * gives the focus back to its trigger; a chosen item closes the whole menu.
 */
function DropdownMenuSub(props: ComponentProps<typeof MenuSubPrimitive>) {
  return <MenuSubPrimitive {...props} />;
}

type DropdownMenuSubTriggerProps = Omit<
  ComponentProps<typeof MenuSubTriggerPrimitive>,
  "className" | "children"
> & {
  className?: string;
  children?: ReactNode;
};

/**
 * The item that opens a submenu, an item's look with a chevron at its
 * right. It stays highlighted while its submenu is open (`data-open`).
 */
function DropdownMenuSubTrigger({ className, children, ...props }: DropdownMenuSubTriggerProps) {
  return (
    <MenuSubTriggerPrimitive
      className={cn(
        "relative flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-[13px]/4 outline-hidden select-none",
        "data-highlighted:bg-accent data-highlighted:text-accent-foreground data-open:bg-accent data-open:text-accent-foreground",
        "data-disabled:pointer-events-none data-disabled:opacity-50",
        "[&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
        className,
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon aria-hidden="true" className="ml-auto text-muted-foreground" />
    </MenuSubTriggerPrimitive>
  );
}

type DropdownMenuSubContentProps = Omit<
  ComponentProps<typeof MenuSubContentPrimitive>,
  "className"
> & {
  className?: string;
};

/** A submenu's list, beside its trigger, with the content's look. */
function DropdownMenuSubContent({
  className,
  side = "right",
  align = "start",
  sideOffset = 2,
  collisionPadding = 8,
  ...props
}: DropdownMenuSubContentProps) {
  return (
    <MenuSubContentPrimitive
      side={side}
      align={align}
      sideOffset={sideOffset}
      collisionPadding={collisionPadding}
      className={cn(
        noCaptureClass,
        "window-no-drag z-50 max-h-(--available-height) max-w-(--available-width) min-w-36 overflow-x-hidden overflow-y-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-md outline-hidden",
        className,
      )}
      {...props}
    />
  );
}

export {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
};
