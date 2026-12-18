import { ChevronDownIcon, ChevronUpIcon, EllipsisIcon, PlusIcon } from "lucide-react";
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
import { StudioSlideCanvas } from "./studio-slide-canvas.tsx";
import { SlideThumbPresence } from "./studio-slides-presence.tsx";
import { SlideLayoutItems, slideLayoutMenuClassName } from "./studio-slides-layouts.tsx";
import type { StudioSlidesRailProps } from "./studio-slides-rail.tsx";

export interface StudioSlidesFilmstripProps extends Omit<StudioSlidesRailProps, "compact"> {
  /** Whether the speaker notes show over the filmstrip. */
  readonly notesOpen: boolean;
  readonly onNotesOpenChange: (open: boolean) => void;
}

const slideDragType = "application/x-zeke-slide";

/** Where a dragged slide lands: before this slide, or after it past its middle. */
const dropIndexFor = (event: DragEvent<HTMLLIElement>, index: number): number => {
  const rect = event.currentTarget.getBoundingClientRect();
  return event.clientX < rect.left + rect.width / 2 ? index : index + 1;
};

/**
 * The slides in a row under the slide, in place of the rail, when the
 * window or pane is narrow (board F31a): the slide count, the slides
 * (each in its deck's own theme), + for a new slide, and Notes, which
 * opens the speaker notes over it. The keys, menu and drag are the
 * rail's, sideways.
 */
export const StudioSlidesFilmstrip = memo(function StudioSlidesFilmstrip({
  deck,
  charts,
  resolvedAssets,
  currentIndex,
  canEdit,
  onSelect,
  onAddAfter,
  onChangeLayout,
  onDuplicate,
  onDelete,
  onMove,
  slidePresence,
  notesOpen,
  onNotesOpenChange,
}: StudioSlidesFilmstripProps) {
  const [menuSlideId, setMenuSlideId] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const buttonRefs = useRef(new Map<string, HTMLButtonElement>());
  const slideCount = deck.slides.length;

  const focusSlide = (index: number) => {
    const slide = deck.slides[index];
    if (slide !== undefined) {
      onSelect(index);
      const button = buttonRefs.current.get(slide.id);
      button?.focus();
      button?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLOListElement>) => {
    const current = deck.slides[currentIndex];
    if (
      current === undefined ||
      (event.target instanceof Element && event.target.closest('[role="menu"]') !== null)
    ) {
      return;
    }
    const mod = event.metaKey || event.ctrlKey;
    const back = event.key === "ArrowLeft" || event.key === "ArrowUp";
    const forward = event.key === "ArrowRight" || event.key === "ArrowDown";
    if (event.altKey && (back || forward)) {
      if (!canEdit) {
        return;
      }
      event.preventDefault();
      const target = currentIndex + (back ? -1 : 1);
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
    if (back) {
      event.preventDefault();
      focusSlide(Math.max(0, currentIndex - 1));
    } else if (forward) {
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
    // Landing after its own place shifts every later index down by one.
    const toIndex = target > from ? target - 1 : target;
    if (toIndex !== from) {
      onMove(slideId, toIndex);
      onSelect(toIndex);
    }
  };

  return (
    <nav
      aria-label="Slides"
      data-testid="slides-filmstrip"
      className="flex h-[72px] shrink-0 items-center gap-2 border-t border-border bg-sidebar px-3"
    >
      <span
        aria-hidden="true"
        className="min-w-[44px] shrink-0 text-[12px]/4 text-muted-foreground tabular-nums"
      >
        {currentIndex + 1} / {slideCount}
      </span>
      <ol
        aria-label="Slides"
        onKeyDown={handleKeyDown}
        className="flex min-w-0 items-center gap-2 overflow-x-auto py-1 pr-0.5 pl-0.5 [scrollbar-width:none]"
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
              className="group/slide relative flex shrink-0"
            >
              {dropIndex === index ? <DropLine edge="start" /> : null}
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
                aria-keyshortcuts={
                  canEdit ? "Alt+ArrowLeft Alt+ArrowRight Meta+D Delete" : undefined
                }
                onClick={() => onSelect(index)}
                className={cn(
                  "block h-[45px] w-20 shrink-0 overflow-hidden rounded-[3px] outline-offset-1 focus-visible:outline-2 focus-visible:outline-ring",
                  active
                    ? "outline-2 outline-foreground"
                    : menuOpen
                      ? "outline-2 outline-muted-foreground"
                      : "border border-border",
                  draggingId === slide.id ? "opacity-50" : "",
                )}
              >
                <StudioSlideCanvas
                  slide={slide}
                  theme={deck.theme}
                  charts={charts}
                  resolvedAssets={resolvedAssets}
                  compact
                  className="rounded-[3px]"
                />
              </button>
              {canEdit ? (
                <DropdownMenu
                  open={menuOpen}
                  onOpenChange={(open) => setMenuSlideId(open ? slide.id : null)}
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
                          "absolute top-0.5 right-0.5 size-5 p-0 opacity-0 shadow-xs group-hover/slide:opacity-100 focus-visible:opacity-100 [&_svg]:size-3",
                          menuOpen ? "opacity-100" : "",
                        )}
                      />
                    }
                  >
                    <EllipsisIcon aria-hidden="true" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="w-[220px]">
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
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
              {slidePresence === undefined ? null : (
                <SlideThumbPresence people={slidePresence.get(slide.id)} compact />
              )}
              {dropIndex === index + 1 && index === slideCount - 1 ? <DropLine edge="end" /> : null}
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
                aria-label="New slide"
                className="size-7 shrink-0 p-0 text-muted-foreground [&_svg]:size-4"
              />
            }
          >
            <PlusIcon aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className={slideLayoutMenuClassName}>
            <SlideLayoutItems
              current={undefined}
              onChoose={(layout) => onAddAfter(currentIndex, layout)}
            />
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      <span aria-hidden="true" className="grow" />
      <Button
        type="button"
        variant="ghost"
        size="md"
        aria-expanded={notesOpen}
        onClick={() => onNotesOpenChange(!notesOpen)}
        className="h-7 shrink-0 gap-1 px-2 text-[12px]/4 font-normal text-muted-foreground [&_svg]:size-3"
      >
        Notes
        {notesOpen ? <ChevronDownIcon aria-hidden="true" /> : <ChevronUpIcon aria-hidden="true" />}
      </Button>
    </nav>
  );
});

function DropLine({ edge }: { readonly edge: "start" | "end" }) {
  return (
    <span
      aria-hidden="true"
      data-testid="slides-drop-line"
      className={cn(
        "pointer-events-none absolute top-0 bottom-0 w-0.5 rounded-[1px] bg-foreground",
        edge === "start" ? "-left-[5px]" : "-right-[5px]",
      )}
    />
  );
}
