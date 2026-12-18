import {
  boxCentre,
  boxCorners,
  elementBox,
  type SlidePoint,
} from "@zeke/shared/studioSlidesGeometry";
import {
  type StudioSlideElement,
  studioSlideHeight,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { mentionedIdsIn } from "../../lib/docComments.ts";
import type { SharePerson } from "../../lib/docShare.ts";
import {
  type SlideCommentSelection,
  slideCommentAnchorLabel,
  slideCommentUnderlineOf,
} from "../../lib/deckComments.ts";
import type { CommentAuthor } from "../comment-thread.tsx";
import { CommentField, type CommentText, emptyCommentText } from "../doc-comment-field.tsx";
import { Notice } from "../notice.tsx";
import { InitialAvatar } from "../person-avatar.tsx";
import { Button } from "../ui/button.tsx";
import { CommentUnderline } from "./studio-slides-comment-pins.tsx";

/**
 * A new comment being written on a Space deck's slide (board C18): a box
 * floating on the slide just under what it is on, with the person's
 * avatar, what it is on ("On “61%”", "On the chart", "On Slide 2"), the
 * text with `@` for the deck's people, then Cancel and Comment. While it
 * is open, commented text keeps its clay tint and underline. Only the
 * editor's stage draws it: never a thumbnail, presenting or an export.
 */

/** Starting a comment on what is selected, as a button offers it (⌥⌘M does the same). */
export interface SlideCommentAction {
  /** Whether something is selected to comment on: an object, or some text in a text box. */
  readonly enabled: boolean;
  readonly start: () => void;
}

/** A comment being written: what it is on, and the text it quotes (empty for an object or slide). */
export interface SlideCommentDraft {
  readonly target: SlideCommentSelection;
  readonly quote: string;
}

/** The box's width in screen pixels (board C18). */
const draftWidthPx = 300;
/** Screen pixels between what a comment is on and its box. */
const draftGapPx = 8;
/** Screen pixels the box keeps from the slide's edges where it can. */
const draftInsetPx = 16;
/** The box's height before it is measured, as with one line of text. */
const draftHeightEstimatePx = 132;

/** A rectangle on screen, in pixels from the slide's top left corner. */
interface ScreenRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

const rectAround = (points: ReadonlyArray<SlidePoint>, scale: number): ScreenRect | null => {
  if (points.length === 0) return null;
  const xs = points.map((point) => point.x * scale);
  const ys = points.map((point) => point.y * scale);
  return {
    left: Math.min(...xs),
    top: Math.min(...ys),
    right: Math.max(...xs),
    bottom: Math.max(...ys),
  };
};

/** `point` turned `deg` degrees about `pivot`, as the slide turns an object. */
const turnedAbout = (point: SlidePoint, pivot: SlidePoint, deg: number): SlidePoint => {
  if (deg === 0) return point;
  const r = (deg * Math.PI) / 180;
  const dx = point.x - pivot.x;
  const dy = point.y - pivot.y;
  return {
    x: pivot.x + dx * Math.cos(r) - dy * Math.sin(r),
    y: pivot.y + dx * Math.sin(r) + dy * Math.cos(r),
  };
};

/** Where on screen the commented text or object is, turned as the slide draws it; `null` for a slide. */
const targetRectOf = (
  target: SlideCommentSelection,
  element: StudioSlideElement | undefined,
  scale: number,
): ScreenRect | null => {
  if (element === undefined) return null;
  const box = elementBox(element);
  if (target.text !== null) {
    const underline = slideCommentUnderlineOf(element, target.text);
    if (underline !== null) {
      const pivot = boxCentre(box);
      const corners = underline.rects.flatMap((rect) =>
        [
          { x: rect.x, y: rect.y },
          { x: rect.x + rect.width, y: rect.y },
          { x: rect.x, y: rect.y + rect.height },
          { x: rect.x + rect.width, y: rect.y + rect.height },
        ].map((point) => turnedAbout(point, pivot, box.rotation)),
      );
      const around = rectAround(corners, scale);
      if (around !== null) return around;
    }
  }
  return rectAround(boxCorners(box), scale);
};

/** `value` kept between 0 and `max`. */
const clamp = (value: number, max: number) => Math.min(Math.max(0, value), max);

/**
 * Where the box goes on a slide drawn at `scale`, in screen pixels from
 * its top left corner: under what it is on, right-aligned to it, or above
 * it when there is no room below, always inside the slide where it fits.
 * A slide's comment goes at the slide's top right.
 */
export const slideCommentDraftPlace = (input: {
  readonly target: SlideCommentSelection;
  readonly element: StudioSlideElement | undefined;
  readonly scale: number;
  readonly height: number;
}): { readonly left: number; readonly top: number } => {
  const { target, element, scale, height } = input;
  const slideWidth = studioSlideWidth * scale;
  const slideHeight = studioSlideHeight * scale;
  const maxLeft = Math.max(0, slideWidth - draftWidthPx);
  const maxTop = Math.max(0, slideHeight - height);
  const around = target.elementId === null ? null : targetRectOf(target, element, scale);
  if (around === null) {
    return {
      left: clamp(slideWidth - draftWidthPx - draftInsetPx, maxLeft),
      top: clamp(draftInsetPx, maxTop),
    };
  }
  const below = around.bottom + draftGapPx;
  const above = around.top - draftGapPx - height;
  const top = below + height <= slideHeight || above < 0 ? below : above;
  return { left: clamp(around.right - draftWidthPx, maxLeft), top: clamp(top, maxTop) };
};

/**
 * The draft over the slide: the box, placed by {@link slideCommentDraftPlace},
 * and the commented text's tint and underline.
 */
export function SlideCommentDraftLayer({
  draft,
  elements,
  scale,
  children,
}: {
  draft: SlideCommentDraft;
  elements: ReadonlyArray<StudioSlideElement>;
  scale: number;
  /** The box itself ({@link SlideCommentDraftBox}). */
  children: ReactNode;
}) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [height, setHeight] = useState(draftHeightEstimatePx);
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (box === null) return undefined;
    const measure = () => {
      const measured = box.getBoundingClientRect().height;
      if (measured > 0) setHeight(measured);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, []);
  const { target } = draft;
  const element =
    target.elementId === null ? undefined : elements.find((each) => each.id === target.elementId);
  const place = slideCommentDraftPlace({ target, element, scale, height });
  return (
    <>
      {target.text !== null && element !== undefined ? (
        <div
          aria-hidden="true"
          data-testid="slides-comment-draft-target"
          className="pointer-events-none absolute inset-0 overflow-visible"
        >
          <CommentUnderline element={element} range={target.text} scale={scale} active={false} />
        </div>
      ) : null}
      <div
        ref={boxRef}
        className="absolute z-20"
        style={{ left: place.left, top: place.top, width: draftWidthPx }}
        // The box's presses and keys are its own, never a slide gesture, an undo or a shortcut.
        onPointerDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {children}
      </div>
    </>
  );
}

/**
 * The box itself: `onSend` answers `null` once the comment is made, or
 * one calm sentence, shown under the text, which stays. Escape and
 * Cancel drop it; Cmd/Ctrl+Enter sends.
 */
export function SlideCommentDraftBox({
  draft,
  element,
  slideNumber,
  you,
  people,
  onSend,
  onCancel,
}: {
  draft: SlideCommentDraft;
  /** The object it is on, from the deck as it reads now. */
  element: StudioSlideElement | undefined;
  slideNumber: number;
  you: CommentAuthor;
  people: ReadonlyArray<SharePerson>;
  onSend: (body: string, mentionedUserIds: ReadonlyArray<string>) => Promise<string | null>;
  onCancel: () => void;
}) {
  const [value, setValue] = useState<CommentText>(emptyCommentText);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const empty = value.text.trim() === "";
  // Closed while its send was out: the answer belongs to no box any more.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const { target, quote } = draft;
  const label = slideCommentAnchorLabel({
    place: { slideId: target.slideId, elementId: target.elementId, range: target.text },
    quote,
    element,
    slideNumber,
  });

  const send = () => {
    if (empty || sending) return;
    setSending(true);
    setError(null);
    void onSend(value.text, mentionedIdsIn(value.text, value.picks)).then((failure) => {
      if (!mounted.current) return;
      setSending(false);
      setError(failure);
    });
  };

  return (
    <section
      aria-label="New comment"
      className="flex flex-col gap-2 rounded-[10px] border border-border bg-popover p-[10px] text-popover-foreground shadow-[0_8px_24px_rgba(55,53,47,0.16)]"
    >
      <div className="flex min-w-0 items-center gap-2">
        <InitialAvatar userId={you.userId} name={you.name} size="directory-stack" />
        <p className="min-w-0 truncate text-[12px]/4 text-muted-foreground">{label}</p>
      </div>
      <div className="rounded-lg border-[1.5px] border-foreground bg-background px-[10px] py-[7px]">
        <CommentField
          value={value}
          onChange={setValue}
          people={people}
          label="Comment"
          placeholder="Add a comment"
          submitOn="mod-enter"
          onSubmit={send}
          onEscape={onCancel}
          autoFocus
          className="text-[13px]/[19px]"
        />
      </div>
      <Notice text={error} />
      <div className="flex justify-end gap-[6px]">
        <Button
          type="button"
          variant="outline"
          className="h-auto rounded-lg px-[10px] py-1 text-[12px] font-medium"
          onClick={onCancel}
        >
          Cancel
        </Button>
        <Button
          type="button"
          className="h-auto rounded-lg px-[10px] py-1 text-[12px] font-semibold"
          disabled={empty || sending}
          onClick={send}
        >
          Comment
        </Button>
      </div>
    </section>
  );
}
