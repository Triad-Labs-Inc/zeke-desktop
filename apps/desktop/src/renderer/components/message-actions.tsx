import { EllipsisIcon, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../lib/utils.ts";
import { Button } from "./ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "./ui/dropdown-menu.tsx";
import { Toolbar, ToolbarButton } from "./ui/toolbar.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/**
 * The bar over a message: a small floating row of buttons at the top right
 * of a written message's row (`MessageRow` in `message-rows.tsx`), shown
 * while the pointer is on the row, keyboard focus is in it, or its More
 * menu is open. Keyboard focus only (`:focus-visible`): a focus a click
 * left behind, such as Reply in thread after the thread panel closes,
 * would otherwise keep the bar while the pointer shows another row's.
 * Its buttons come in as children, in order, left to right:
 * {@link MessageActionButton}s, a `ToolbarSeparator` between groups, and
 * {@link MessageMoreMenu} last.
 *
 * It is UI SDK's Toolbar: one tab stop, and the arrow keys move between
 * its buttons. Whether it shows is CSS on the row's `group` (the row stays
 * plain values for `memo`, and no state exists until a menu opens): it is
 * always in the layout and the accessibility tree, transparent and deaf
 * to the pointer until then, so showing it moves nothing, and an unshown
 * bar never takes a press meant for the row above it, which it overlaps.
 * The row places it (`className`).
 */
export function MessageActionBar({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <Toolbar
      aria-label="Message actions"
      className={cn(
        "absolute gap-0.5 rounded-md border bg-background p-0.5 shadow-xs",
        "pointer-events-none opacity-0",
        "group-has-[:focus-visible]:pointer-events-auto group-has-[:focus-visible]:opacity-100",
        "group-hover:pointer-events-auto group-hover:opacity-100",
        // The More menu open: the bar stays though the pointer left the row.
        "group-has-[[aria-expanded=true]]:pointer-events-auto group-has-[[aria-expanded=true]]:opacity-100",
        className,
      )}
    >
      {children}
    </Toolbar>
  );
}

/** The look of every button of the bar: 28 pixels square, its icon in the secondary colour. */
const barButtonClass =
  "rounded-sm text-muted-foreground hover:text-foreground aria-expanded:bg-sidebar-accent aria-expanded:text-foreground";

/** One button of the bar: an icon, named by `label`, which its tooltip shows. */
export function MessageActionButton({
  label,
  icon: Icon,
  onClick,
}: {
  label: string;
  icon: LucideIcon;
  onClick: () => unknown;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ToolbarButton
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={label}
                className={barButtonClass}
                onClick={onClick}
              />
            }
          />
        }
      >
        <Icon aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * The bar's More button and its menu, last in the bar. Its items come in
 * as children: `DropdownMenuItem`s (with a `DropdownMenuShortcut` for a
 * key's hint, `variant="destructive"` for one that deletes) and
 * `DropdownMenuSeparator`s between groups.
 */
export function MessageMoreMenu({ children }: { children: ReactNode }) {
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger
          render={
            <ToolbarButton
              render={
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label="More"
                      // For the focus to come back here when an edit box closes (`message-edit.tsx`).
                      data-message-more=""
                      className={barButtonClass}
                    />
                  }
                />
              }
            />
          }
        >
          <EllipsisIcon aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent side="top">More</TooltipContent>
      </Tooltip>
      {/* 232 wide, as the design has it. */}
      <DropdownMenuContent size="sm" className="w-58">
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
