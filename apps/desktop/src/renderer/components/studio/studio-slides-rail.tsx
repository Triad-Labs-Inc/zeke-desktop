import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import type {
  StudioSlideLayoutId,
  StudioSlideResolvedAsset,
  StudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import { ChevronDownIcon, EllipsisIcon, PlusIcon } from "lucide-react";
import { type DragEvent, type KeyboardEvent, memo, useRef, useState } from "react";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import type { SlidePresencePerson } from "../../lib/deckPresence.ts";
import { StudioSlideCanvas } from "./studio-slide-canvas.tsx";
import { SlideThumbPresence } from "./studio-slides-presence.tsx";
import { SlideLayoutItems, slideLayoutMenuClassName } from "./studio-slides-layouts.tsx";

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
  /**
   * Starts a comment on slide `index` (boards B11, B12), once its menu has
   * closed, where comments may be written; none in Studio or for a
   * viewer. Who may not edit gets a menu of this item alone.
   */
  readonly onCommentOnSlide?: (index: number) => void;
}

const slideDragType = "application/x-zeke-slide";

/** Where a dragged slide lands: above this slide, or below it past its middle. */
const dropIndexFor = (event: DragEvent<HTMLLIElement>, index: number): number => {
  const rect = event.currentTarget.getBoundingClientRect();
  return event.clientY < rect.top + rect.height / 2 ? index : index + 1;
};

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
  onCommentOnSlide,
}: StudioSlidesRailProps) {
  const [menuSlideId, setMenuSlideId] = useState<string | null>(null);
  // "Comment on slide" runs once its menu has closed, so the menu gives the
  // focus back to its button before the comment's box takes it.
  const afterMenu = useRef<(() => void) | null>(null);
  const hasMenu = canEdit || onCommentOnSlide !== undefined;
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const buttonRefs = useRef(new Map<string, HTMLButtonElement>());
  const slideCount = deck.slides.length;

  const focusSlide = (index: number) => {
    const slide = deck.slides[index];
    if (slide !== undefined) {
      onSelect(index);
      buttonRefs.current.get(slide.id)?.focus();
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLOListElement>) => {
    const current = deck.slides[currentIndex];
    // A slide's open menu shows inside its row; its keys are the menu's own.
    if (
      current === undefined ||
      (event.target instanceof Element && event.target.closest('[role="menu"]') !== null)
    ) {
      return;
    }
    const mod = event.metaKey || event.ctrlKey;
    if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      if (!canEdit) {
        return;
      }
      event.preventDefault();
      const target = currentIndex + (event.key === "ArrowUp" ? -1 : 1);
      if (target >= 0 && target < slideCount) {
        onMove(current.id, target);
        onSelect(target);
      }
      return;
    }
    if (mod && event.key.toLowerCase() === "d") {
      if (canEdit) {
        event.preventDefault();
        onDuplicate(current.id);
      }
      return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      if (canEdit && slideCount > 1) {
        event.preventDefault();
        onDelete(current.id);
      }
      return;
    }
    if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      event.preventDefault();
      focusSlide(Math.max(0, currentIndex - 1));
    } else if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      event.preventDefault();
      focusSlide(Math.min(slideCount - 1, currentIndex + 1));
    } else if (event.key === "Home") {
      event.preventDefault();
      focusSlide(0);
    } else if (event.key === "End") {
      event.preventDefault();
      focusSlide(slideCount - 1);
    }
  };

  const finishDrag = () => {
    setDraggingId(null);
    setDropIndex(null);
  };

  const handleDrop = (event: DragEvent<HTMLLIElement>, index: number) => {
    const slideId = event.dataTransfer.getData(slideDragType) || draggingId;
    const target = dropIndexFor(event, index);
    finishDrag();
    if (slideId === null || slideId.length === 0) {
      return;
    }
    event.preventDefault();
    const from = deck.slides.findIndex((slide) => slide.id === slideId);
    if (from < 0) {
      return;
    }
    // Landing below its own place shifts every later index up by one.
    const toIndex = target > from ? target - 1 : target;
    if (toIndex !== from) {
      onMove(slideId, toIndex);
      onSelect(toIndex);
    }
  };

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
        onKeyDown={handleKeyDown}
        className={cn("flex flex-col", compact ? "gap-2.5" : "gap-3")}
      >
        {deck.slides.map((slide, index) => {
          const active = index === currentIndex;
          const label = slide.title ?? `Slide ${index + 1}`;
          const menuOpen = menuSlideId === slide.id;
          return (
            <li
              key={slide.id}
              draggable={canEdit}
              onDragStart={(event) => {
                event.dataTransfer.setData(slideDragType, slide.id);
                event.dataTransfer.effectAllowed = "move";
                setDraggingId(slide.id);
              }}
              onDragOver={(event) => {
                if (draggingId === null) {
                  return;
                }
                event.preventDefault();
                setDropIndex(dropIndexFor(event, index));
              }}
              onDrop={(event) => handleDrop(event, index)}
              onDragEnd={finishDrag}
              onContextMenu={(event) => {
                event.preventDefault();
                onSelect(index);
                setMenuSlideId(slide.id);
              }}
              className="group/slide relative flex gap-1.5"
            >
              {dropIndex === index ? <DropLine edge="top" /> : null}
              {!compact ? (
                <span
                  aria-hidden="true"
                  className={cn(
                    "w-4 shrink-0 text-right text-[11px]/[14px]",
                    active ? "font-semibold text-foreground" : "text-muted-foreground",
                  )}
                >
                  {index + 1}
                </span>
              ) : null}
              <button
                ref={(el) => {
                  if (el === null) {
                    buttonRefs.current.delete(slide.id);
                  } else {
                    buttonRefs.current.set(slide.id, el);
                  }
                }}
                type="button"
                tabIndex={active ? 0 : -1}
                aria-current={active ? "true" : undefined}
                aria-label={`Slide ${index + 1}: ${label}`}
                aria-keyshortcuts={canEdit ? "Alt+ArrowUp Alt+ArrowDown Meta+D Delete" : undefined}
                onClick={() => onSelect(index)}
                className={cn(
                  "block shrink-0 overflow-hidden rounded-[4px] outline-offset-1 focus-visible:outline-2 focus-visible:outline-ring",
                  compact ? "w-24" : "w-[142px]",
                  active
                    ? "outline-2 outline-foreground"
                    : menuOpen
                      ? "outline-2 outline-muted-foreground"
                      : "",
                  draggingId === slide.id ? "opacity-50" : "",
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
              {hasMenu ? (
                <DropdownMenu
                  open={menuOpen}
                  onOpenChange={(open) => {
                    if (open) afterMenu.current = null;
                    setMenuSlideId(open ? slide.id : null);
                  }}
                  onOpenChangeComplete={(open) => {
                    const run = afterMenu.current;
                    afterMenu.current = null;
                    if (!open && run !== null) run();
                  }}
                >
                  <DropdownMenuTrigger
                    render={
                      <Button
                        type="button"
                        variant="secondary"
                        size="md"
                        tabIndex={-1}
                        aria-label={`More for slide ${index + 1}`}
                        className={cn(
                          "absolute top-1 right-1 size-6 p-0 opacity-0 shadow-xs group-hover/slide:opacity-100 focus-visible:opacity-100 [&_svg]:size-3.5",
                          menuOpen ? "opacity-100" : "",
                        )}
                      />
                    }
                  >
                    <EllipsisIcon aria-hidden="true" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="w-[220px]">
                    {canEdit ? (
                      <>
                        <DropdownMenuSub>
                          <DropdownMenuSubTrigger>New slide after</DropdownMenuSubTrigger>
                          <DropdownMenuSubContent className={slideLayoutMenuClassName}>
                            <SlideLayoutItems
                              current={undefined}
                              onChoose={(layout) => onAddAfter(index, layout)}
                            />
                          </DropdownMenuSubContent>
                        </DropdownMenuSub>
                        <DropdownMenuItem label="Duplicate" onClick={() => onDuplicate(slide.id)}>
                          Duplicate
                          <DropdownMenuShortcut>⌘D</DropdownMenuShortcut>
                        </DropdownMenuItem>
                        <DropdownMenuSub>
                          <DropdownMenuSubTrigger>Change layout</DropdownMenuSubTrigger>
                          <DropdownMenuSubContent className={slideLayoutMenuClassName}>
                            <SlideLayoutItems
                              current={slide.layout}
                              onChoose={(layout) => onChangeLayout(slide.id, layout)}
                            />
                          </DropdownMenuSubContent>
                        </DropdownMenuSub>
                      </>
                    ) : null}
                    {onCommentOnSlide === undefined ? null : (
                      <DropdownMenuItem
                        label="Comment on slide"
                        onClick={() => {
                          afterMenu.current = () => onCommentOnSlide(index);
                        }}
                      >
                        Comment on slide
                      </DropdownMenuItem>
                    )}
                    {canEdit ? (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          variant="destructive"
                          label="Delete slide"
                          disabled={slideCount <= 1}
                          onClick={() => onDelete(slide.id)}
                        >
                          Delete slide
                          <DropdownMenuShortcut>⌫</DropdownMenuShortcut>
                        </DropdownMenuItem>
                      </>
                    ) : null}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
              {slidePresence === undefined ? null : (
                <SlideThumbPresence people={slidePresence.get(slide.id)} compact={compact} />
              )}
              {dropIndex === index + 1 && index === slideCount - 1 ? (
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
                size="md"
                className={cn(
                  "mt-3 h-[30px] shrink-0 justify-start gap-1.5 text-[13px] font-medium text-foreground/80 [&_svg]:size-3.5 [&_svg]:text-muted-foreground",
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
