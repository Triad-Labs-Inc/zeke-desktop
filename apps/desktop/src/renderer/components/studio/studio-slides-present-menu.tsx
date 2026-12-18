import { ChevronDownIcon, PlayIcon } from "lucide-react";
import { useNarrowEditor } from "../../lib/useNarrowWindow.ts";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";

export const presentShortcut = "Meta+Enter";
export const presentFromStartShortcut = "Shift+Meta+Enter";

/**
 * ⌘↵ presents from the current slide, ⇧⌘↵ from the start; never from a
 * field being typed in, nor again while the keys are held down.
 */
export const presentKeyStart = (
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "repeat">,
): "current" | "start" | null => {
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.key !== "Enter" || event.repeat) {
    return null;
  }
  return event.shiftKey ? "start" : "current";
};

export interface SlidesPresentMenuProps {
  /** The current slide's number, from 1. */
  readonly currentNumber: number;
  readonly presenterViewOffered: boolean;
  readonly presenterViewOn: boolean;
  readonly onPresenterViewChange: (on: boolean) => void;
  readonly onPresent: (from: "current" | "start") => void;
}

/**
 * Present, and beside it a menu to present from the start and, with a
 * second display, to turn presenter view on or off.
 */
export function SlidesPresentMenu({
  currentNumber,
  presenterViewOffered,
  presenterViewOn,
  onPresenterViewChange,
  onPresent,
}: SlidesPresentMenuProps) {
  const narrow = useNarrowEditor();
  return (
    <div className="flex h-[30px] items-stretch overflow-hidden rounded-md bg-primary text-primary-foreground">
      <Button
        type="button"
        size="md"
        aria-keyshortcuts={presentShortcut}
        onClick={() => onPresent("current")}
        className="h-full gap-1.5 rounded-none pr-2.5 pl-3 text-[14px] font-semibold [&_svg]:size-3.5 [&_svg]:fill-current"
      >
        <PlayIcon aria-hidden="true" />
        {/* A narrow window shows the play icon alone (F31a); the button keeps its name. */}
        <span className={narrow ? "sr-only" : undefined}>Present</span>
      </Button>
      <span aria-hidden="true" className="my-1.5 w-px bg-primary-foreground/30" />
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              size="md"
              aria-label="Present options"
              className="h-full rounded-none px-1.5 [&_svg]:size-3.5"
            />
          }
        >
          <ChevronDownIcon aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-[290px]">
          <DropdownMenuItem
            aria-keyshortcuts={presentShortcut}
            onSelect={() => onPresent("current")}
          >
            Present from slide {currentNumber}
            <DropdownMenuShortcut>⌘↵</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem
            aria-keyshortcuts={presentFromStartShortcut}
            onSelect={() => onPresent("start")}
          >
            Present from the start
            <DropdownMenuShortcut>⇧⌘↵</DropdownMenuShortcut>
          </DropdownMenuItem>
          {presenterViewOffered ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuCheckboxItem
                value="presenter-view"
                checked={presenterViewOn}
                onCheckedChange={onPresenterViewChange}
                className="items-start"
              >
                <span className="flex flex-col gap-0.5">
                  <span>Presenter view</span>
                  <span className="text-[12px]/4 text-muted-foreground">
                    Notes and the next slide on this screen, slides on the other
                  </span>
                </span>
              </DropdownMenuCheckboxItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
