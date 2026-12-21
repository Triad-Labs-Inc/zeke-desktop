import { EllipsisIcon, type LucideIcon } from "lucide-react";
import { type ReactNode, useContext, useEffect, useLayoutEffect, useRef } from "react";
import {
  barAttribute,
  barStandInAttribute,
  focusBarButton,
  MessageBarContext,
} from "../lib/messageBar.ts";
import { cn } from "../lib/utils.ts";
import { Button } from "./ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "./ui/dropdown-menu.tsx";
import { offTakesPointerClass } from "./ui/off-control.ts";
import { Toolbar, ToolbarButton } from "./ui/toolbar.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/**
 * The bar over a message: a small floating row of buttons at the top right
 * of a written message's row (`MessageRow` in `message-rows.tsx`). Only the
 * row that shows it mounts it (`lib/messageBar.ts` says which: the row
 * under the pointer or holding keyboard focus, or whose More menu is
 * open), and a row whose bar holds the focus keeps it, `hidden` while
 * another row shows its own; every other row holds
 * {@link MessageBarStandIn} in its place.
 * Its buttons come in as children, in order, left to right:
 * {@link MessageActionButton}s, a `ToolbarSeparator` between groups, and
 * {@link MessageMoreMenu} last.
 *
 * It is UI SDK's Toolbar: one tab stop, and the arrow keys move between
 * its buttons. Mounted because its row's stand-in had the focus, it takes
 * the focus itself, on its tab stop or the button `focusRowActions` named.
 * The row places it (`className`); it
 * is out of the layout (`absolute`), so showing it moves nothing.
 * `hidden`, it is transparent and lets the pointer through, but stays
 * focusable (never `display: none`), so Tab goes on from it; and it is no
 * toolbar to a screen reader, so only the bar that shows is announced as
 * one, while the button holding the focus stays where it is.
 */
export function MessageActionBar({
  messageId,
  hidden = false,
  className,
  children,
}: {
  /** The row's message, to learn whether the bar should take the focus. */
  messageId: string;
  hidden?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const store = useContext(MessageBarContext);
  const bar = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const request = store?.takeFocusRequest(messageId);
    if (request !== undefined && bar.current !== null) {
      focusBarButton(bar.current, request.label);
    }
  }, [store, messageId]);
  return (
    <div
      ref={bar}
      {...{ [barAttribute]: hidden ? "hidden" : "" }}
      className={cn(
        "absolute",
        // Its tooltips sit in the top layer, where the opacity does not reach.
        hidden && "pointer-events-none opacity-0 [&_[data-slot=tooltip-content]]:hidden",
        className,
      )}
    >
      <Toolbar
        // Hidden, it is no toolbar to a screen reader either: the bar the
        // pointer shows is the one toolbar named "Message actions", and
        // this one only holds the focus (its buttons stay, never
        // `aria-hidden`, since one of them has the focus). A key pressed
        // in it shows it again, a toolbar again.
        {...(hidden ? { render: <div role="none" /> } : { "aria-label": "Message actions" })}
        className="gap-0.5 rounded-md border bg-background p-0.5 shadow-xs"
      >
        {children}
      </Toolbar>
    </div>
  );
}

/**
 * What a row holds in place of the bar while it does not have it: one
 * plain button, out of sight, so Tab reaches the row's actions after its
 * other controls. Focusing it gives the row the bar, which takes the focus
 * (`lib/messageBar.ts`). A plain element, as every row has one.
 */
export function MessageBarStandIn() {
  return (
    <button
      type="button"
      aria-label="Message actions"
      {...{ [barStandInAttribute]: "" }}
      className="sr-only"
    />
  );
}

/**
 * The look of every button of the bar: 28 pixels square, its icon in the
 * secondary colour. Off, it still takes the pointer, so its tooltip can
 * say why, but the pointer changes nothing of its look.
 */
export const barButtonClass = cn(
  "rounded-sm text-muted-foreground hover:text-foreground aria-expanded:bg-sidebar-accent aria-expanded:text-foreground",
  offTakesPointerClass,
  "data-disabled:hover:text-muted-foreground",
);

/**
 * One button of the bar: an icon, named by `label`, which its tooltip
 * shows. With `pressed` it is a toggle (`aria-pressed`): pressed, its icon
 * is filled in clay (Save for later on a saved message).
 */
export function MessageActionButton({
  label,
  icon: Icon,
  onClick,
  pressed,
}: {
  label: string;
  icon: LucideIcon;
  onClick: () => unknown;
  pressed?: boolean | undefined;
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
                aria-pressed={pressed}
                className={cn(
                  barButtonClass,
                  pressed === true && "text-clay hover:text-clay [&_svg]:fill-current",
                )}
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
 * key's hint while the item is on, a `description` for why it is off,
 * `variant="destructive"` for one that deletes) and
 * `DropdownMenuSeparator`s between groups. The menu is 232 wide; a
 * description wraps under its item, which grows to hold it, and the menu
 * keeps to the room ui-sdk says it has on screen (`DropdownMenuContent`).
 * While the menu is open, its row keeps the bar wherever the pointer goes.
 */
export function MessageMoreMenu({
  messageId,
  children,
}: {
  /** The row's message. */
  messageId: string;
  children: ReactNode;
}) {
  const store = useContext(MessageBarContext);
  // A menu that goes with its bar (its row edited, or gone) sends no close.
  useEffect(() => () => store?.menuOpenChanged(messageId, false), [store, messageId]);
  return (
    <DropdownMenu onOpenChange={(open) => store?.menuOpenChanged(messageId, open)}>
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
