import { type StudioSlideLayoutId, studioSlideLayoutIds } from "@zeke/shared/studioSlides";
import { studioSlideLayoutNames } from "@zeke/shared/studioSlidesLayouts";
import { cn } from "../../lib/utils.ts";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup } from "../ui/dropdown-menu.tsx";
import {
  SlidePickerHeading,
  SlidePickerTile,
  SlidePickerTrigger,
} from "./studio-slides-picker.tsx";

// The design's fixed sketch colours: a layout's look, whatever the deck's theme.
const ink = "bg-[#1f2024]";
const line = "bg-[#c5c8d0]";

/** A small sketch of a layout's starter boxes, as the design draws it. */
function LayoutSketch({ layout }: { readonly layout: StudioSlideLayoutId }) {
  const tile = "flex h-14 shrink-0 rounded-[4px] border border-border bg-[#fcfcfd]";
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
        <span className={cn(tile, "items-end bg-[#1f2024] p-2")}>
          <span className="h-[5px] w-[50px] bg-[#ecedef]" />
        </span>
      );
    case "titleAndChart":
      return (
        <span className={cn(tile, "flex-col gap-1 p-2")}>
          <span className={cn("h-1 w-[50px]", ink)} />
          <span className="flex h-[26px] items-end gap-[3px]">
            <span className={cn("h-3 w-2", line)} />
            <span className={cn("h-[18px] w-2", line)} />
            <span className={cn("h-6 w-2", ink)} />
          </span>
        </span>
      );
    case "bigNumber":
      return (
        <span className={cn(tile, "flex-col justify-center gap-1 p-2")}>
          <span className="font-[Manrope_Variable,sans-serif] text-[16px]/[18px] font-bold text-[#1f2024]">
            61%
          </span>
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
          <span className="h-[38px] w-[34px] shrink-0 bg-[#d5d9e2]" />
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
      <SlidePickerHeading>Layouts</SlidePickerHeading>
      <div className="flex flex-wrap gap-2.5">
        {studioSlideLayoutIds.map((layout) => (
          <SlidePickerTile
            key={layout}
            name={studioSlideLayoutNames[layout]}
            current={layout === current}
            width={98}
            onChoose={() => onChoose(layout)}
          >
            <LayoutSketch layout={layout} />
          </SlidePickerTile>
        ))}
      </div>
    </DropdownMenuGroup>
  );
}

/** The menu's look for the layouts, as the design's picker. */
export const slideLayoutMenuClassName = "w-[452px] rounded-lg p-3";

/**
 * The toolbar's Layout menu: gives the current slide a layout, adding the
 * boxes it lacks and never moving or removing what is on it.
 */
export function SlideLayoutMenu({
  current,
  onChoose,
}: {
  readonly current: StudioSlideLayoutId | undefined;
  readonly onChoose: (layout: StudioSlideLayoutId) => void;
}) {
  return (
    <DropdownMenu>
      <SlidePickerTrigger>Layout</SlidePickerTrigger>
      <DropdownMenuContent align="end" className={slideLayoutMenuClassName}>
        <SlideLayoutItems current={current} onChoose={onChoose} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
