import type { DocAgentChangedSlides } from "@zeke/shared/docAgentPlaces";
import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import type {
  StudioSlideLayoutId,
  StudioSlideResolvedAsset,
  StudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import { ChevronDownIcon, PlusIcon } from "lucide-react";
import { memo } from "react";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "../ui/dropdown-menu.tsx";
import type { SlidePresencePerson } from "../../lib/deckPresence.ts";
import { StudioSlideCanvas } from "./studio-slide-canvas.tsx";
import { changedSlideWords, SlideChangedLine } from "./studio-slides-changes.tsx";
import { SlideThumbPresence } from "./studio-slides-presence.tsx";
import { SlideLayoutItems, slideLayoutMenuClassName } from "./studio-slides-layouts.tsx";
import { SlideMenu, useSlideListControls } from "./studio-slides-list-controls.tsx";

export interface StudioSlidesRailProps {
  readonly deck: StudioSlidesDeck;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>;
  readonly currentIndex: number;
  readonly canEdit: boolean;
  /** Small tiles without numbers, for a narrow editor. */
  readonly compact: boolean;
  readonly onSelect: (index: number) => void;
  /** Adds a slide after slide `index`, from `layout`. */
  readonly onAddAfter: (index: number, layout: StudioSlideLayoutId) => void;
  /** Adds the boxes of `layout` the slide lacks. */
  readonly onChangeLayout: (slideId: string, layout: StudioSlideLayoutId) => void;
  readonly onDuplicate: (slideId: string) => void;
  readonly onDelete: (slideId: string) => void;
  readonly onMove: (slideId: string, toIndex: number) => void;
  /** Who else is on each slide of a shared deck, by slide id, for its dots; none in Studio. */
  readonly slidePresence?: ReadonlyMap<string, ReadonlyArray<SlidePresencePerson>>;
  /** What an agent changed in a Space's deck, by slide id, while someone looks at it. */
  readonly changes?: DocAgentChangedSlides | undefined;
  /**
   * Starts a comment on the slide `slideId` (boards B11, B12), once its
   * menu has closed, where comments may be written; none in Studio or for
   * a viewer. Who may not edit gets a menu of this item alone.
   */
  readonly onCommentOnSlide?: (slideId: string) => void;
}

/**
 * The slides down the left of the editor. Click or the arrow keys select a
 * slide; right-click or ⋯ opens its menu, where a new slide or a change of
 * layout picks from the layouts. Drag a slide, or press ⌥↑ and ⌥↓,
 * to move it; a line shows where it will land. ⌘D duplicates and Delete
 * removes the selected slide.
 */
export const StudioSlidesRail = memo(function StudioSlidesRail({
  deck,
  charts,
  resolvedAssets,
  currentIndex,
  canEdit,
  compact,
  onSelect,
  onAddAfter,
  onChangeLayout,
  onDuplicate,
  onDelete,
  onMove,
  slidePresence,
  changes,
  onCommentOnSlide,
}: StudioSlidesRailProps) {
  const list = useSlideListControls({
    deck,
    currentIndex,
    canEdit,
    onSelect,
    onMove,
    onDuplicate,
    onDelete,
    axis: "vertical",
    hasMenu: canEdit || onCommentOnSlide !== undefined,
  });
  const slideCount = deck.slides.length;

  return (
    <nav
      aria-label="Slides"
      className={cn(
        "flex shrink-0 flex-col overflow-y-auto border-r border-border bg-sidebar",
        compact ? "w-[118px] px-2.5 py-3" : "w-[184px] py-3.5 pr-3 pl-2",
      )}
    >
      <ol
        aria-label="Slides"
        onKeyDown={list.onKeyDown}
        className={cn("flex flex-col", compact ? "gap-2.5" : "gap-3")}
      >
        {deck.slides.map((slide, index) => {
          const active = index === currentIndex;
          const label = slide.title ?? `Slide ${index + 1}`;
          const menuOpen = list.menuSlideId === slide.id;
          const change = changes?.get(slide.id);
          return (
            <li
              key={slide.id}
              {...list.itemProps(slide.id, index)}
              className="group/slide relative flex gap-1.5"
            >
              {list.dropIndex === index ? <DropLine edge="top" /> : null}
              {change === undefined ? null : (
                <SlideChangedLine className={compact ? "-left-[7px]" : "-left-1"} />
              )}
              {!compact ? (
                <span
                  aria-hidden="true"
                  className={cn(
                    "w-4 shrink-0 text-right text-xs",
                    active ? "font-semibold text-foreground" : "text-muted-foreground",
                  )}
                >
                  {index + 1}
                </span>
              ) : null}
              <button
                ref={list.buttonRef(slide.id)}
                type="button"
                tabIndex={active ? 0 : -1}
                aria-current={active ? "true" : undefined}
                aria-label={`Slide ${index + 1}: ${label}${changedSlideWords(change)}`}
                aria-keyshortcuts={list.keyShortcuts}
                onClick={() => onSelect(index)}
                className={cn(
                  "block shrink-0 overflow-hidden rounded-[4px] outline-offset-1 focus-visible:outline-2 focus-visible:outline-ring",
                  compact ? "w-24" : "w-[142px]",
                  active
                    ? "outline-2 outline-ring"
                    : menuOpen
                      ? "outline-2 outline-muted-foreground"
                      : "",
                  list.draggingId === slide.id ? "opacity-50" : "",
                )}
              >
                <StudioSlideCanvas
                  slide={slide}
                  theme={deck.theme}
                  charts={charts}
                  resolvedAssets={resolvedAssets}
                  compact
                  className="rounded-[4px]"
                />
              </button>
              {canEdit || onCommentOnSlide !== undefined ? (
                <SlideMenu
                  slide={slide}
                  index={index}
                  slideCount={slideCount}
                  canEdit={canEdit}
                  open={menuOpen}
                  onOpenChange={(open) => list.setMenuSlideId(open ? slide.id : null)}
                  triggerClassName="top-1 right-1 size-6 [&_svg]:size-3.5"
                  onAddAfter={onAddAfter}
                  onDuplicate={onDuplicate}
                  onChangeLayout={onChangeLayout}
                  onDelete={onDelete}
                  {...(onCommentOnSlide === undefined ? {} : { onCommentOnSlide })}
                />
              ) : null}
              {slidePresence === undefined ? null : (
                <SlideThumbPresence people={slidePresence.get(slide.id)} compact={compact} />
              )}
              {list.dropIndex === index + 1 && index === slideCount - 1 ? (
                <DropLine edge="bottom" />
              ) : null}
            </li>
          );
        })}
      </ol>
      {canEdit ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={cn(
                  "mt-3 shrink-0 justify-start text-foreground/80 [&_svg]:text-muted-foreground",
                  compact ? "px-1" : "pl-[22px]",
                )}
              />
            }
          >
            <PlusIcon aria-hidden="true" />
            New slide
            <ChevronDownIcon aria-hidden="true" className="size-3!" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className={slideLayoutMenuClassName}>
            <SlideLayoutItems
              current={undefined}
              onChoose={(layout) => onAddAfter(currentIndex, layout)}
            />
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </nav>
  );
});

function DropLine({ edge }: { readonly edge: "top" | "bottom" }) {
  return (
    <span
      aria-hidden="true"
      data-testid="slides-drop-line"
      className={cn(
        "pointer-events-none absolute right-0 left-0 h-0.5 rounded-[1px] bg-foreground",
        edge === "top" ? "-top-[7px]" : "-bottom-[7px]",
      )}
    />
  );
}
