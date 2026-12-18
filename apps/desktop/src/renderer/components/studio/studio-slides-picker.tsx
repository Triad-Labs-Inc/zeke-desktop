import { ChevronDownIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "../ui/dropdown-menu.tsx";

/**
 * The parts the layout and theme pickers share, as the design draws them: a
 * toolbar trigger with a chevron, a sentence-case heading, and tiles that
 * show a preview over a name, outlined while chosen.
 */

/** A toolbar menu's trigger, such as Layout or Theme. */
export function SlidePickerTrigger({ children }: { readonly children: ReactNode }) {
  return (
    <DropdownMenuTrigger
      render={
        <Button
          type="button"
          variant="ghost"
          size="md"
          className="h-[30px] gap-1 px-2 text-[13px] font-normal text-foreground/75 [&_svg]:size-2.5"
        />
      }
    >
      {children}
      <ChevronDownIcon aria-hidden="true" />
    </DropdownMenuTrigger>
  );
}

/** A picker's heading, in sentence case where the menu's labels are capitals. */
export function SlidePickerHeading({ children }: { readonly children: ReactNode }) {
  return (
    <DropdownMenuLabel className="px-0 pt-0 pb-2.5 text-[12px]/4 font-semibold tracking-normal normal-case text-muted-foreground">
      {children}
    </DropdownMenuLabel>
  );
}

/** One choice: its preview, hidden from screen readers, over its name. */
export function SlidePickerTile({
  name,
  current,
  width,
  onChoose,
  children,
}: {
  readonly name: string;
  /** Whether it is the one in use, outlined and marked current. */
  readonly current: boolean;
  /** The tile's width in pixels, as the design gives it. */
  readonly width: number;
  readonly onChoose: () => void;
  /** The preview. */
  readonly children: ReactNode;
}) {
  return (
    <DropdownMenuItem
      label={name}
      aria-current={current ? "true" : undefined}
      onClick={onChoose}
      className={cn(
        "flex-col items-stretch gap-1 p-0 text-[12px]/4 text-foreground data-highlighted:bg-transparent",
        "data-highlighted:[&>span:first-child]:outline-2 data-highlighted:[&>span:first-child]:outline-ring",
        current
          ? "font-semibold [&>span:first-child]:outline-2 [&>span:first-child]:outline-offset-1 [&>span:first-child]:outline-foreground"
          : "",
      )}
      style={{ width }}
    >
      <span aria-hidden="true" className="flex flex-col rounded-[4px]">
        {children}
      </span>
      <span className="truncate">{name}</span>
    </DropdownMenuItem>
  );
}
