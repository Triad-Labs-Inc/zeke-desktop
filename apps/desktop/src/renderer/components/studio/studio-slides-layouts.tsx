import type { StudioSlideLayoutId } from "@zeke/shared/studioSlides";
import { studioSlideLayouts } from "@zeke/shared/studioSlidesLayouts";
import { ChevronDownIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";

/** The layout a slide with none takes for a new slide after it, as an agent's slides have none. */
export const fallbackSlideLayout: StudioSlideLayoutId = "titleAndBody";

// The design's fixed sketch colours: a layout's look, whatever the deck's theme.
const ink = "bg-[#37352f]";
const line = "bg-[#c9c7c1]";

/** A small sketch of a layout's starter boxes, as the design draws it. */
function LayoutSketch({ layout }: { readonly layout: StudioSlideLayoutId }) {
  const tile = "flex h-14 shrink-0 rounded-[4px] border border-border bg-[#fbfaf7]";
  switch (layout) {
    case "title":
      return (
        <span className={cn(tile, "flex-col items-center justify-center gap-1")}>
          <span className={cn("h-[5px] w-14", ink)} />
          <span className={cn("h-[3px] w-9", line)} />
        </span>
      );
    case "titleAndBody":
      return (
        <span className={cn(tile, "flex-col gap-1 p-2")}>
          <span className={cn("h-1 w-[50px]", ink)} />
          <span className={cn("h-[3px] w-[70px]", line)} />
          <span className={cn("h-[3px] w-[60px]", line)} />
          <span className={cn("h-[3px] w-[66px]", line)} />
        </span>
      );
    case "twoColumns":
      return (
        <span className={cn(tile, "flex-col gap-1 p-2")}>
          <span className={cn("h-1 w-[50px]", ink)} />
          <span className="flex gap-1.5">
            <span className="h-[22px] w-[34px] bg-muted" />
            <span className="h-[22px] w-[34px] bg-muted" />
          </span>
        </span>
      );
    case "section":
      return (
        <span className={cn(tile, "items-end bg-[#1f2a37] p-2")}>
          <span className="h-[5px] w-[50px] bg-[#f2f1ef]" />
        </span>
      );
    case "titleAndChart":
      return (
        <span className={cn(tile, "flex-col gap-1 p-2")}>
          <span className={cn("h-1 w-[50px]", ink)} />
          <span className="flex h-[26px] items-end gap-[3px]">
            <span className={cn("h-3 w-2", line)} />
            <span className={cn("h-[18px] w-2", line)} />
            <span className="h-6 w-2 bg-clay" />
          </span>
        </span>
      );
    case "bigNumber":
      return (
        <span className={cn(tile, "flex-col justify-center gap-1 p-2")}>
          <span className="font-display text-[16px]/[18px] font-bold text-[#1f2a37]">61%</span>
          <span className={cn("h-[3px] w-[50px]", line)} />
        </span>
      );
    case "imageAndText":
      return (
        <span className={cn(tile, "gap-1.5 p-2")}>
          <span className="flex grow flex-col gap-1">
            <span className={cn("h-1 w-9", ink)} />
            <span className={cn("h-[3px] w-[30px]", line)} />
          </span>
          <span className="h-[38px] w-[34px] shrink-0 bg-[#d9d3c7]" />
        </span>
      );
    case "blank":
      return <span className={tile} />;
    default: {
      const exhaustive: never = layout;
      return exhaustive;
    }
  }
}

/**
 * The eight layouts as menu items, each a sketch over its name, for a menu
 * or submenu's content. The slide's own layout is outlined.
 */
export function SlideLayoutItems({
  current,
  onChoose,
}: {
  readonly current: StudioSlideLayoutId | undefined;
  readonly onChoose: (layout: StudioSlideLayoutId) => void;
}) {
  return (
    <DropdownMenuGroup>
      <DropdownMenuLabel className="px-0 pt-0 pb-2.5 text-[12px]/4 font-semibold tracking-normal normal-case text-muted-foreground">
        Layouts
      </DropdownMenuLabel>
      <div className="flex flex-wrap gap-2.5">
        {studioSlideLayouts.map((layout) => {
          const isCurrent = layout.id === current;
          return (
            <DropdownMenuItem
              key={layout.id}
              label={layout.name}
              aria-current={isCurrent ? "true" : undefined}
              onClick={() => onChoose(layout.id)}
              className={cn(
                "w-[98px] flex-col items-stretch gap-1 p-0 text-[12px]/4 text-foreground data-highlighted:bg-transparent",
                "data-highlighted:[&>span:first-child]:outline-2 data-highlighted:[&>span:first-child]:outline-ring",
                isCurrent
                  ? "font-semibold [&>span:first-child]:outline-2 [&>span:first-child]:outline-offset-1 [&>span:first-child]:outline-foreground"
                  : "",
              )}
            >
              <span aria-hidden="true" className="flex flex-col rounded-[4px]">
                <LayoutSketch layout={layout.id} />
              </span>
              <span className="truncate">{layout.name}</span>
            </DropdownMenuItem>
          );
        })}
      </div>
    </DropdownMenuGroup>
  );
}

/** The menu's look for the layouts, as the design's picker. */
export const slideLayoutMenuClassName = "w-[452px] rounded-[10px] p-3";

/**
 * The toolbar's Layout menu: gives the current slide a layout, adding the
 * boxes it lacks and never moving or removing what is on it.
 */
export function SlideLayoutMenu({
  current,
  onChoose,
  trigger,
}: {
  readonly current: StudioSlideLayoutId | undefined;
  readonly onChoose: (layout: StudioSlideLayoutId) => void;
  /** The trigger's text, "Layout" in the toolbar. */
  readonly trigger: ReactNode;
}) {
  return (
    <DropdownMenu>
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
        {trigger}
        <ChevronDownIcon aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className={slideLayoutMenuClassName}>
        <SlideLayoutItems current={current} onChoose={onChoose} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
