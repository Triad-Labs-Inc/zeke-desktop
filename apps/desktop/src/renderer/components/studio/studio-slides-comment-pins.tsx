import type { DeckCommentAnchorPlace } from "@zeke/doc-format/deckEditing";
import { elementBox, type SlideBox } from "@zeke/shared/studioSlidesGeometry";
import type { StudioSlideElement } from "@zeke/shared/studioSlides";
import type { CSSProperties } from "react";
import { slideCommentPinOf, slideCommentUnderlineOf } from "../../lib/deckComments.ts";
import { cn } from "../../lib/utils.ts";

/**
 * A Space deck's comments drawn over the slide being edited (boards B13,
 * B14): a numbered clay pin at each open comment on an object (on its top
 * right corner) or on text (at the end of its last line, which is tinted
 * and underlined in clay). The selected thread's pin turns ink, and its
 * anchor is outlined in ink. Only the editor's stage draws these: never a
 * thumbnail, presenting, an export or an older version.
 */

/** One open comment's pin: where it stands and its number on its slide. */
export interface SlideCommentPin {
  readonly commentId: string;
  readonly place: DeckCommentAnchorPlace;
  readonly pinNumber: number;
}

/** What the stage draws of a deck's comments, on whichever slide it shows. */
export interface SlideCommentMarks {
  /** Every open, numbered comment of the deck; the stage draws those on its slide. */
  readonly pins: ReadonlyArray<SlideCommentPin>;
  /** The selected thread and where it stands, or `null`. */
  readonly active: { readonly commentId: string; readonly place: DeckCommentAnchorPlace } | null;
  /** A pin clicked: selects its thread. */
  readonly onSelect: (commentId: string) => void;
}

/** A pin's size in screen pixels (board B13). */
const pinSizePx = 22;

/** Screen pixels between an object and the outline round its selected thread. */
const outlinePadPx = 3;

/** A turned box on screen, `pad` pixels out from its edges. */
const boxStyle = (box: SlideBox, scale: number, pad: number): CSSProperties => ({
  left: box.x * scale - pad,
  top: box.y * scale - pad,
  width: box.width * scale + pad * 2,
  height: box.height * scale + pad * 2,
  transform: box.rotation !== 0 ? `rotate(${box.rotation}deg)` : undefined,
});

export function SlideCommentPinsLayer({
  marks,
  slideId,
  elements,
  scale,
}: {
  marks: SlideCommentMarks;
  slideId: string;
  elements: ReadonlyArray<StudioSlideElement>;
  scale: number;
}) {
  const byId = new Map(elements.map((element) => [element.id, element]));
  const elementOf = (place: DeckCommentAnchorPlace) =>
    place.slideId !== slideId || place.elementId === null ? undefined : byId.get(place.elementId);
  const activeId = marks.active?.commentId ?? null;
  const pins = marks.pins.flatMap((pin) => {
    const element = elementOf(pin.place);
    return element === undefined ? [] : [{ ...pin, element }];
  });
  const activeElement = marks.active === null ? undefined : elementOf(marks.active.place);
  // The active thread's text is drawn emphasised with the others; an object gets an outline.
  const outlined =
    marks.active !== null && marks.active.place.range === null ? activeElement : undefined;
  return (
    <div
      data-testid="slides-comment-marks"
      className="pointer-events-none absolute inset-0 overflow-visible"
      // A key on a pin is the pin's own, never a key on the slide (Tab, Enter, Delete).
      onKeyDown={(event) => event.stopPropagation()}
    >
      {pins.map((pin) =>
        pin.place.range === null ? null : (
          <CommentUnderline
            key={`line ${pin.commentId}`}
            element={pin.element}
            range={pin.place.range}
            scale={scale}
            active={pin.commentId === activeId}
          />
        ),
      )}
      {marks.active !== null &&
      marks.active.place.range !== null &&
      activeElement !== undefined &&
      !pins.some((pin) => pin.commentId === activeId) ? (
        // A resolved thread selected: its text, which has no pin now, still shows.
        <CommentUnderline
          element={activeElement}
          range={marks.active.place.range}
          scale={scale}
          active
        />
      ) : null}
      {outlined === undefined ? null : (
        <div
          data-testid="slides-comment-anchor-outline"
          className="absolute border-[1.5px] border-foreground dark:border-slide-selection dark:shadow-slide-selection"
          style={boxStyle(elementBox(outlined), scale, outlinePadPx)}
        />
      )}
      {pins.map((pin) => {
        const point = slideCommentPinOf(pin.element, pin.place, scale);
        if (point === null) return null;
        const active = pin.commentId === activeId;
        // An object's pin is centred on its corner; a text's starts at its offset point.
        const centred = pin.place.range === null;
        return (
          <button
            key={pin.commentId}
            type="button"
            data-testid="slides-comment-pin"
            data-comment-id={pin.commentId}
            aria-label={`Comment ${pin.pinNumber}`}
            aria-pressed={active}
            onPointerDown={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              marks.onSelect(pin.commentId);
            }}
            className={cn(
              "pointer-events-auto absolute flex items-center justify-center rounded-full rounded-bl-[2px] text-[11px]/[14px] font-bold shadow-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
              // Over the deck's own colours: in dark, your selection's ink and a light ring,
              // so a pin reads on light and dark slides alike.
              "dark:ring-1 dark:ring-(--slide-selection-ring)",
              active
                ? "z-10 bg-foreground text-background dark:bg-slide-selection dark:text-slide-handle"
                : "bg-clay text-clay-foreground",
            )}
            style={{
              width: pinSizePx,
              height: pinSizePx,
              left: point.x * scale - (centred ? pinSizePx / 2 : 0),
              top: point.y * scale - (centred ? pinSizePx / 2 : 0),
            }}
          >
            {pin.pinNumber}
          </button>
        );
      })}
    </div>
  );
}

/** A commented range of a text box's text: a clay tint and underline per line, turned with the box. */
export function CommentUnderline({
  element,
  range,
  scale,
  active,
}: {
  element: StudioSlideElement;
  range: { readonly from: number; readonly to: number };
  scale: number;
  active: boolean;
}) {
  const underline = slideCommentUnderlineOf(element, range);
  if (underline === null) return null;
  const { frame, rects } = underline;
  // Placed in the box's own frame, turned with it, as someone's typing is.
  return (
    <div className="absolute" style={boxStyle(frame, scale, 0)}>
      {rects.map((rect) => (
        <span
          key={`${rect.x} ${rect.y}`}
          data-testid="slides-comment-underline"
          data-active={active ? "true" : undefined}
          className={cn(
            "absolute border-b-2",
            active
              ? "border-foreground bg-clay/35 dark:border-slide-selection dark:shadow-[0_1px_0_var(--slide-selection-ring)]"
              : "border-clay bg-clay/18",
          )}
          style={{
            left: (rect.x - frame.x) * scale,
            top: (rect.y - frame.y) * scale,
            width: rect.width * scale,
            height: rect.height * scale,
          }}
        />
      ))}
    </div>
  );
}
