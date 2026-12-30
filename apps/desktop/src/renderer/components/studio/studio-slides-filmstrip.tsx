import { ChevronDownIcon, ChevronUpIcon, PlusIcon } from "lucide-react";
import { memo, type RefObject, useEffect, useRef } from "react";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "../ui/dropdown-menu.tsx";
import { StudioSlideCanvas } from "./studio-slide-canvas.tsx";
import { changedSlideWords, SlideChangedLine } from "./studio-slides-changes.tsx";
import { SlideThumbPresence } from "./studio-slides-presence.tsx";
import { SlideLayoutItems, slideLayoutMenuClassName } from "./studio-slides-layouts.tsx";
import { SlideMenu, useSlideListControls } from "./studio-slides-list-controls.tsx";
import type { StudioSlidesRailProps } from "./studio-slides-rail.tsx";

export interface StudioSlidesFilmstripProps extends Omit<StudioSlidesRailProps, "compact"> {
  /** Whether the speaker notes show over the filmstrip. */
  readonly notesOpen: boolean;
  readonly onNotesOpenChange: (open: boolean) => void;
  /** The Notes button, where focus returns when the notes fold away. */
  readonly notesButtonRef: RefObject<HTMLButtonElement | null>;
}

/**
 * The slides in a row under the slide, in place of the rail, when the
 * window is narrow (below 1,180 px, board F31a): the slide count, the slides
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
  changes,
  onCommentOnSlide,
  notesOpen,
  onNotesOpenChange,
  notesButtonRef,
}: StudioSlidesFilmstripProps) {
  const list = useSlideListControls({
    deck,
    currentIndex,
    canEdit,
    onSelect,
    onMove,
    onDuplicate,
    onDelete,
    axis: "horizontal",
    hasMenu: canEdit || onCommentOnSlide !== undefined,
  });
  const slideCount = deck.slides.length;
  // Keeps the chosen slide in the strip when it changes from elsewhere (search,
  // a collaborator, a narrowed window); arrow keys scroll it themselves.
  const strip = useRef<HTMLOListElement>(null);
  useEffect(() => {
    strip.current?.children
      .item(currentIndex)
      ?.querySelector('[aria-current="true"]')
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [currentIndex]);

  return (
    <nav
      aria-label="Slides"
      data-testid="slides-filmstrip"
      className="flex h-[72px] shrink-0 items-center gap-2 border-t border-border bg-sidebar px-3"
    >
      <span
        aria-hidden="true"
        className="min-w-[44px] shrink-0 text-xs text-muted-foreground tabular-nums"
      >
        {currentIndex + 1} / {slideCount}
      </span>
      <ol
        ref={strip}
        onKeyDown={list.onKeyDown}
        className={cn(
          "flex min-w-0 items-center gap-2 overflow-x-auto py-1 pr-0.5 [scrollbar-width:none]",
          // Room for the first slide's line.
          changes === undefined || changes.size === 0 ? "pl-0.5" : "pl-2",
        )}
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
              className="group/slide relative flex shrink-0"
            >
              {list.dropIndex === index ? <DropLine edge="start" /> : null}
              {change === undefined ? null : <SlideChangedLine className="-left-[6px]" />}
              <button
                ref={list.buttonRef(slide.id)}
                type="button"
                tabIndex={active ? 0 : -1}
                aria-current={active ? "true" : undefined}
                aria-label={`Slide ${index + 1}: ${label}${changedSlideWords(change)}`}
                aria-keyshortcuts={list.keyShortcuts}
                onClick={() => onSelect(index)}
                className={cn(
                  "block h-[45px] w-20 shrink-0 overflow-hidden rounded-[3px] outline-offset-1 focus-visible:outline-2 focus-visible:outline-ring",
                  active
                    ? "outline-2 outline-ring"
                    : menuOpen
                      ? "outline-2 outline-muted-foreground"
                      : "border border-border",
                  list.draggingId === slide.id ? "opacity-50" : "",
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
              {canEdit || onCommentOnSlide !== undefined ? (
                <SlideMenu
                  slide={slide}
                  index={index}
                  slideCount={slideCount}
                  canEdit={canEdit}
                  open={menuOpen}
                  onOpenChange={(open) => list.setMenuSlideId(open ? slide.id : null)}
                  triggerClassName="top-0.5 right-0.5 size-6 [&_svg]:size-3.5"
                  onAddAfter={onAddAfter}
                  onDuplicate={onDuplicate}
                  onChangeLayout={onChangeLayout}
                  onDelete={onDelete}
                  {...(onCommentOnSlide === undefined ? {} : { onCommentOnSlide })}
                />
              ) : null}
              {slidePresence === undefined ? null : (
                <SlideThumbPresence people={slidePresence.get(slide.id)} compact />
              )}
              {list.dropIndex === index + 1 && index === slideCount - 1 ? (
                <DropLine edge="end" />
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
                size="icon-sm"
                aria-label="New slide"
                className="shrink-0 text-muted-foreground"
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
        ref={notesButtonRef}
        type="button"
        variant="ghost"
        size="sm"
        aria-expanded={notesOpen}
        onClick={() => onNotesOpenChange(!notesOpen)}
        className="shrink-0 gap-1 font-normal text-muted-foreground"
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
