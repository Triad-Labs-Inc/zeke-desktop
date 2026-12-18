import type { StudioSlide } from "@zeke/shared/studioSlides";
import { EllipsisIcon } from "lucide-react";
import { type DragEvent, type KeyboardEvent, type MouseEvent, useRef, useState } from "react";
import { useAfterMenuClose } from "../../lib/useAfterMenuClose.ts";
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
import { SlideLayoutItems, slideLayoutMenuClassName } from "./studio-slides-layouts.tsx";
import type { StudioSlidesRailProps } from "./studio-slides-rail.tsx";

/**
 * What the rail down the left and the filmstrip under the slide share: the
 * keys, drag and drop, and each slide's menu. `axis` is the way the slides
 * run: ⌥ with its two arrows moves the selected slide.
 */
export type SlideListAxis = "vertical" | "horizontal";

const slideDragType = "application/x-zeke-slide";

const moveKeys: Record<SlideListAxis, readonly [back: string, forward: string]> = {
  vertical: ["ArrowUp", "ArrowDown"],
  horizontal: ["ArrowLeft", "ArrowRight"],
};

/** Where a dragged slide lands: before this slide, or after it past its middle. */
const dropIndexFor = (event: DragEvent<HTMLLIElement>, index: number, axis: SlideListAxis) => {
  const rect = event.currentTarget.getBoundingClientRect();
  const before =
    axis === "vertical"
      ? event.clientY < rect.top + rect.height / 2
      : event.clientX < rect.left + rect.width / 2;
  return before ? index : index + 1;
};

type SlideListProps = Pick<
  StudioSlidesRailProps,
  "deck" | "currentIndex" | "canEdit" | "onSelect" | "onMove" | "onDuplicate" | "onDelete"
>;

/**
 * Click or the arrow keys select a slide; right-click or ⋯ opens its menu.
 * Drag a slide, or press ⌥ with the list's arrows, to move it; a line shows
 * where it will land. ⌘D duplicates and Delete removes the selected slide.
 */
export function useSlideListControls({
  deck,
  currentIndex,
  canEdit,
  onSelect,
  onMove,
  onDuplicate,
  onDelete,
  axis,
  hasMenu = canEdit,
}: SlideListProps & {
  readonly axis: SlideListAxis;
  /** Whether each slide has a menu: one that can be edited, or one that may be commented on. */
  readonly hasMenu?: boolean;
}) {
  const [menuSlideId, setMenuSlideId] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const buttonRefs = useRef(new Map<string, HTMLButtonElement>());
  const slideCount = deck.slides.length;
  const [backKey, forwardKey] = moveKeys[axis];

  const focusSlide = (index: number) => {
    const slide = deck.slides[index];
    if (slide !== undefined) {
      onSelect(index);
      const button = buttonRefs.current.get(slide.id);
      button?.focus();
      button?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLOListElement>) => {
    const current = deck.slides[currentIndex];
    // A slide's open menu shows inside its item; its keys are the menu's own.
    if (
      current === undefined ||
      (event.target instanceof Element && event.target.closest('[role="menu"]') !== null)
    ) {
      return;
    }
    const mod = event.metaKey || event.ctrlKey;
    if (event.altKey && (event.key === backKey || event.key === forwardKey)) {
      if (!canEdit) {
        return;
      }
      event.preventDefault();
      const target = currentIndex + (event.key === backKey ? -1 : 1);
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

  const onDrop = (event: DragEvent<HTMLLIElement>, index: number) => {
    const slideId = event.dataTransfer.getData(slideDragType) || draggingId;
    const target = dropIndexFor(event, index, axis);
    finishDrag();
    if (slideId === null || slideId.length === 0) {
      return;
    }
    event.preventDefault();
    const from = deck.slides.findIndex((slide) => slide.id === slideId);
    if (from < 0) {
      return;
    }
    // Landing after its own place shifts every later index back by one.
    const toIndex = target > from ? target - 1 : target;
    if (toIndex !== from) {
      onMove(slideId, toIndex);
      onSelect(toIndex);
    }
  };

  /** The props of slide `index`'s list item: its drag and drop, and its right-click menu. */
  const itemProps = (slideId: string, index: number) => ({
    draggable: canEdit,
    onDragStart: (event: DragEvent<HTMLLIElement>) => {
      event.dataTransfer.setData(slideDragType, slideId);
      event.dataTransfer.effectAllowed = "move";
      setDraggingId(slideId);
    },
    onDragOver: (event: DragEvent<HTMLLIElement>) => {
      if (draggingId === null) {
        return;
      }
      event.preventDefault();
      setDropIndex(dropIndexFor(event, index, axis));
    },
    onDrop: (event: DragEvent<HTMLLIElement>) => onDrop(event, index),
    onDragEnd: finishDrag,
    onContextMenu: (event: MouseEvent<HTMLLIElement>) => {
      event.preventDefault();
      onSelect(index);
      // A slide with nothing to do in a menu has none to open.
      if (hasMenu) {
        setMenuSlideId(slideId);
      }
    },
  });

  const buttonRef = (slideId: string) => (el: HTMLButtonElement | null) => {
    if (el === null) {
      buttonRefs.current.delete(slideId);
    } else {
      buttonRefs.current.set(slideId, el);
    }
  };

  return {
    menuSlideId,
    setMenuSlideId,
    draggingId,
    dropIndex,
    onKeyDown,
    itemProps,
    buttonRef,
    keyShortcuts: canEdit ? `Alt+${backKey} Alt+${forwardKey} Meta+D Delete` : undefined,
  };
}

/**
 * A slide's ⋯ and its menu: a new slide after it or a change of layout,
 * picked from the layouts; Duplicate; Comment on slide, where comments may
 * be written; and Delete slide, while it is not the deck's only one. Who
 * may not edit gets a menu of Comment on slide alone.
 */
export function SlideMenu({
  slide,
  index,
  slideCount,
  canEdit,
  open,
  onOpenChange,
  triggerClassName,
  onAddAfter,
  onDuplicate,
  onChangeLayout,
  onDelete,
  onCommentOnSlide,
}: Pick<
  StudioSlidesRailProps,
  "onAddAfter" | "onDuplicate" | "onChangeLayout" | "onDelete" | "onCommentOnSlide"
> & {
  readonly slide: StudioSlide;
  readonly index: number;
  readonly slideCount: number;
  readonly canEdit: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The ⋯'s place and size over the slide's tile. */
  readonly triggerClassName: string;
}) {
  // "Comment on slide" runs once its menu has closed, so the menu gives the
  // focus back to its button before the comment's box takes it.
  const afterMenu = useAfterMenuClose();
  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        afterMenu.onOpenChange(next);
        onOpenChange(next);
      }}
      onOpenChangeComplete={afterMenu.onOpenChangeComplete}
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
              "absolute p-0 opacity-0 shadow-xs group-hover/slide:opacity-100 focus-visible:opacity-100",
              triggerClassName,
              open ? "opacity-100" : "",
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
            onClick={() => afterMenu.afterClose(() => onCommentOnSlide(slide.id))}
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
  );
}
