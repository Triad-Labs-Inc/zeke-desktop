import {
  createTriggerMenuController,
  TriggerMenu as TriggerMenuPrimitive,
  TriggerMenuContent as TriggerMenuContentPrimitive,
  type TriggerMenuController,
  TriggerMenuInput as TriggerMenuInputPrimitive,
  TriggerMenuItem as TriggerMenuItemPrimitive,
  TriggerMenuList as TriggerMenuListPrimitive,
  TriggerMenuSeparator as TriggerMenuSeparatorPrimitive,
  TriggerMenuStatus as TriggerMenuStatusPrimitive,
  type TriggerDefinition,
} from "@ui-sdk/react/trigger-menu";
import { matchRanges } from "@ui-sdk/react/text-match";
import type { ComponentProps } from "react";
import { noCaptureClass } from "../../lib/noCapture.ts";
import { cn } from "../../lib/utils.ts";

// Suggestions opened by a trigger such as "@" in a text box, over ui-sdk's
// TriggerMenu. ui-sdk's parts set their own data-slot (trigger-menu-input,
// trigger-menu-content, trigger-menu-item, ...). The focus stays in the
// text box while the arrow keys move the highlight (`data-highlighted`):
// the text box points at the list with `aria-controls` and, after an arrow
// key, `aria-activedescendant`. Enter and Tab choose the highlighted item,
// Escape closes the list and keeps the text, and an input method's
// composition is left alone. The content shows in the browser's top layer
// without a portal.
//
// The text box's own key handler runs before the menu's, and a
// `preventDefault` there skips the menu's: a box that sends on Enter must
// leave Enter to the menu while it is open (ask the controller,
// `isOpen()`).

function TriggerMenu(props: ComponentProps<typeof TriggerMenuPrimitive>) {
  return <TriggerMenuPrimitive {...props} />;
}

/**
 * The text box the menu suggests into: a `<textarea>`, or our `Textarea`
 * through `render`, which keeps its look and its behaviour.
 */
function TriggerMenuInput(props: ComponentProps<typeof TriggerMenuInputPrimitive>) {
  return <TriggerMenuInputPrimitive {...props} />;
}

type TriggerMenuContentProps = Omit<
  ComponentProps<typeof TriggerMenuContentPrimitive>,
  "className"
> & {
  className?: string;
};

/**
 * The popup with the suggestions. ui-sdk resets a top-layer element's
 * inset, size, border and background, so these classes set them again:
 * 320 pixels wide, a 1-pixel border, 8 pixels of radius, the popover's
 * shadow and 4 pixels of padding.
 */
function TriggerMenuContent({ className, sideOffset = 6, ...props }: TriggerMenuContentProps) {
  return (
    <TriggerMenuContentPrimitive
      sideOffset={sideOffset}
      className={cn(
        noCaptureClass,
        "window-no-drag z-50 max-h-[min(320px,var(--available-height))] w-80 overflow-y-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-md outline-hidden",
        className,
      )}
      {...props}
    />
  );
}

type TriggerMenuListProps = Omit<ComponentProps<typeof TriggerMenuListPrimitive>, "className"> & {
  className?: string;
};

/** The listbox. */
function TriggerMenuList({ className, ...props }: TriggerMenuListProps) {
  return <TriggerMenuListPrimitive className={cn("flex flex-col", className)} {...props} />;
}

type TriggerMenuItemProps = Omit<ComponentProps<typeof TriggerMenuItemPrimitive>, "className"> & {
  className?: string;
};

/**
 * One suggestion, 32 pixels high with 6 pixels of radius; the highlighted
 * one sits on the pressed colour (`--pressed`), a step stronger than the
 * hover colour so the arrow keys' place reads at a glance in both themes.
 * `label` is what typing is matched against and what choosing it inserts
 * after the trigger.
 */
function TriggerMenuItem({ className, ...props }: TriggerMenuItemProps) {
  return (
    <TriggerMenuItemPrimitive
      className={cn(
        "flex h-8 shrink-0 cursor-default items-center gap-2 rounded-sm px-2 text-detail outline-hidden select-none",
        "data-highlighted:bg-pressed data-highlighted:text-foreground",
        "data-disabled:pointer-events-none data-disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

type TriggerMenuSeparatorProps = Omit<
  ComponentProps<typeof TriggerMenuSeparatorPrimitive>,
  "className"
> & {
  className?: string;
};

/** A line between groups of suggestions, hidden from screen readers. */
function TriggerMenuSeparator({ className, ...props }: TriggerMenuSeparatorProps) {
  return (
    <TriggerMenuSeparatorPrimitive
      className={cn("-mx-1 my-1 h-px bg-border", className)}
      {...props}
    />
  );
}

/**
 * A polite status: how many suggestions match and which keys choose one,
 * once typing pauses. Visually hidden. Put it inside the content to have
 * it on the page only while the popup is.
 */
function TriggerMenuStatus(props: ComponentProps<typeof TriggerMenuStatusPrimitive>) {
  return (
    <div className="sr-only">
      <TriggerMenuStatusPrimitive {...props} />
    </div>
  );
}

/**
 * Whether the menu's own filter would keep an item with this `label` once
 * `typed` is typed: it holds it, whatever the case and accents. For a
 * trigger with a `filter` of its own.
 */
const matchesTyped = (label: string, typed: string): boolean =>
  matchRanges(label, typed, "contains").length > 0;

export {
  createTriggerMenuController,
  matchesTyped,
  type TriggerDefinition,
  TriggerMenu,
  TriggerMenuContent,
  type TriggerMenuController,
  TriggerMenuInput,
  TriggerMenuItem,
  TriggerMenuList,
  TriggerMenuSeparator,
  TriggerMenuStatus,
};
