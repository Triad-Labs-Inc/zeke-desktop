import { type DeckCommentAnchorPlace, deckCommentAnchorFor } from "@zeke/doc-format/deckEditing";
import type { StudioSlideElement, StudioSlidesDeck } from "@zeke/shared/studioSlides";
import {
  boxCentre,
  boxCorners,
  elementBox,
  type SlideBox,
  type SlidePoint,
} from "@zeke/shared/studioSlidesGeometry";
import type * as Y from "yjs";
import type { DocCommentEncoded, NewDocCommentInput } from "../../docsIpc.ts";
import {
  type AnchoredCommentRules,
  type AnchoredCommentsView,
  anchoredCommentsView,
} from "./anchoredComments.ts";
import { type SlideTextRect, slideTextCaretOf } from "./deckPresence.ts";
import { bytesToBase64 } from "./studioDocEditing.ts";

/**
 * A Space deck's comments on its slides (boards B13, B14, C18): the
 * anchor a new comment asks for, where its pin and underline are drawn,
 * the order pins are numbered in, and the words that say what a comment
 * is on. Where each comment stands now comes from the deck's Yjs copy
 * (`readDeckCommentAnchors`, `useDeckCommentAnchors.ts`).
 */

/** A deck comment's anchor as the window sends it. */
export type SlideCommentRequestAnchor = Extract<
  NonNullable<NewDocCommentInput["anchor"]>,
  { readonly kind: "slide" }
>;

/** What a new comment is on: a slide, one of its objects, or a range of a text box's text. */
export interface SlideCommentSelection {
  readonly slideId: string;
  readonly elementId: string | null;
  /** Offsets in the text box's text, `from < to`; `null` for the object as a whole. */
  readonly text: { readonly from: number; readonly to: number } | null;
}

/**
 * The anchor to send with a new comment at `selection` in the deck as
 * `ydoc` reads now, or `null` when the slide, object or text is not in
 * it (a comment then goes on the deck as a whole).
 */
export function buildSlideCommentAnchor(
  ydoc: Y.Doc,
  selection: SlideCommentSelection,
): SlideCommentRequestAnchor | null {
  const bytes = deckCommentAnchorFor(ydoc, {
    slideId: selection.slideId,
    ...(selection.elementId === null ? {} : { elementId: selection.elementId }),
    ...(selection.elementId === null || selection.text === null
      ? {}
      : { from: selection.text.from, to: selection.text.to }),
  });
  if (bytes === null) return null;
  return {
    kind: "slide",
    slideId: bytes.slideId,
    ...(bytes.elementId === undefined ? {} : { elementId: bytes.elementId }),
    ...(bytes.range === undefined
      ? {}
      : {
          range: { start: bytesToBase64(bytes.range.start), end: bytesToBase64(bytes.range.end) },
        }),
  };
}

/** `point` turned `deg` degrees about `pivot`, as the slide turns an object. */
export const turnedAbout = (point: SlidePoint, pivot: SlidePoint, deg: number): SlidePoint => {
  if (deg === 0) return point;
  const r = (deg * Math.PI) / 180;
  const dx = point.x - pivot.x;
  const dy = point.y - pivot.y;
  return {
    x: pivot.x + dx * Math.cos(r) - dy * Math.sin(r),
    y: pivot.y + dx * Math.sin(r) + dy * Math.cos(r),
  };
};

/**
 * A commented range of text box `element`'s text, in slide units: a
 * rectangle per line, upright in the box's own frame (`frame`, which the
 * overlay turns, as `studio-slides-presence.tsx` draws a selection).
 */
export interface SlideCommentUnderline {
  readonly frame: SlideBox;
  readonly rects: ReadonlyArray<SlideTextRect>;
}

// Laying out a box's text is the costly part of drawing a comment, and the
// pins, underlines and reading order all ask for the same ranges: each is
// laid out once per version of its box (a deck's elements are never changed
// in place, so a changed box is a new object).
const underlines = new WeakMap<StudioSlideElement, Map<string, SlideCommentUnderline | null>>();

export function slideCommentUnderlineOf(
  element: StudioSlideElement,
  range: { readonly from: number; readonly to: number },
): SlideCommentUnderline | null {
  if (element.kind !== "text") return null;
  let ranges = underlines.get(element);
  if (ranges === undefined) {
    ranges = new Map();
    underlines.set(element, ranges);
  }
  const key = `${range.from} ${range.to}`;
  const known = ranges.get(key);
  if (known !== undefined) return known;
  const { range: rects } = slideTextCaretOf(element, { anchor: range.from, head: range.to });
  const underline = rects.length === 0 ? null : { frame: elementBox(element), rects };
  ranges.set(key, underline);
  return underline;
}

/** How far a text comment's pin sits from the end of its last line, in screen pixels (board B13). */
export const slideTextPinOffsetPx = { x: 2, y: -12 } as const;

/**
 * Where the comment at `place` is pinned on its slide, in slide units
 * before any screen offset: the end of its text's last line (turned with
 * the box), or the top right corner of its object (turned with it).
 * `null` for a comment on the slide as a whole, which has no pin.
 */
export function slideCommentPinPoint(
  element: StudioSlideElement,
  place: DeckCommentAnchorPlace,
): SlidePoint | null {
  if (place.elementId === null) return null;
  const box = elementBox(element);
  if (place.range !== null) {
    const last = slideCommentUnderlineOf(element, place.range)?.rects.at(-1);
    if (last !== undefined) {
      return turnedAbout({ x: last.x + last.width, y: last.y }, boxCentre(box), box.rotation);
    }
  }
  return boxCorners(box)[1] ?? null;
}

/**
 * Where to draw the pin of the comment at `place` on a slide drawn at
 * `scale` screen pixels per slide unit, in slide units: a text comment's
 * pin sits {@link slideTextPinOffsetPx} from its line's end, turned with
 * the box; an object's is centred on its top right corner.
 */
export function slideCommentPinOf(
  element: StudioSlideElement,
  place: DeckCommentAnchorPlace,
  scale: number,
): SlidePoint | null {
  const point = slideCommentPinPoint(element, place);
  if (point === null || place.range === null || scale <= 0) return point;
  const offset = {
    x: point.x + slideTextPinOffsetPx.x / scale,
    y: point.y + slideTextPinOffsetPx.y / scale,
  };
  return turnedAbout(offset, point, elementBox(element).rotation);
}

/** The objects of each slide of `deck`, by slide id then object id. */
const elementsBySlide = (
  deck: StudioSlidesDeck,
): ReadonlyMap<string, ReadonlyMap<string, StudioSlideElement>> =>
  new Map(
    deck.slides.map((slide) => [
      slide.id,
      new Map(slide.elements.map((element) => [element.id, element])),
    ]),
  );

/** The slide as a whole first, then pins; an object this copy of the deck lacks yet, last. */
const readingRankOf = (place: DeckCommentAnchorPlace, pin: SlidePoint | null) =>
  place.elementId === null ? 0 : pin === null ? 2 : 1;

/**
 * How a deck's comments are placed ({@link AnchoredCommentRules}): by
 * slide in the deck's order, then top to bottom and left to right by
 * pin; a comment on the slide as a whole comes first, with no number.
 */
export function deckCommentRules(
  deck: StudioSlidesDeck,
): AnchoredCommentRules<DeckCommentAnchorPlace> {
  const bySlide = elementsBySlide(deck);
  const pins = new Map<DeckCommentAnchorPlace, SlidePoint | null>();
  const pinOf = (place: DeckCommentAnchorPlace): SlidePoint | null => {
    if (pins.has(place)) return pins.get(place) ?? null;
    const element =
      place.elementId === null ? undefined : bySlide.get(place.slideId)?.get(place.elementId);
    const pin = element === undefined ? null : slideCommentPinPoint(element, place);
    pins.set(place, pin);
    return pin;
  };
  return {
    scopeOf: (place) => place.slideId,
    scopeOrder: deck.slides.map((slide) => slide.id),
    isNumbered: (place) => place.elementId !== null,
    compareAnchors: (a, b) => {
      const pinA = pinOf(a);
      const pinB = pinOf(b);
      const byRank = readingRankOf(a, pinA) - readingRankOf(b, pinB);
      if (byRank !== 0 || pinA === null || pinB === null) return byRank;
      return pinA.y - pinB.y || pinA.x - pinB.x;
    },
  };
}

/** A deck's comments placed by `anchors`, seen from slide `currentSlideId`. */
export const deckCommentsView = (
  comments: ReadonlyArray<DocCommentEncoded>,
  anchors: ReadonlyMap<string, DeckCommentAnchorPlace>,
  deck: StudioSlidesDeck,
  currentSlideId: string | null,
): AnchoredCommentsView<DeckCommentAnchorPlace> =>
  anchoredCommentsView(comments, anchors, deckCommentRules(deck), currentSlideId);

/** The longest quote a label shows before it is cut. */
const labelQuoteMaxLength = 40;

/**
 * `quote` on one line, cut with an ellipsis past
 * {@link labelQuoteMaxLength} characters, at a word's end when one is
 * near.
 */
const shortQuote = (quote: string): string => {
  const line = quote.replace(/\s+/g, " ").trim();
  if (line.length <= labelQuoteMaxLength) return line;
  const cut = line.slice(0, labelQuoteMaxLength - 1);
  const lastSpace = cut.lastIndexOf(" ");
  const kept = lastSpace > labelQuoteMaxLength / 2 ? cut.slice(0, lastSpace) : cut;
  return `${kept.trimEnd()}…`;
};

/** "On the chart", "On the image", … by what kind of object it is. */
export function slideObjectLabel(element: StudioSlideElement | undefined): string {
  switch (element?.kind) {
    case "text":
      return "On the text box";
    case "image":
      return "On the image";
    case "table":
      return "On the table";
    case "chart":
      return "On the chart";
    case "shape":
      return element.shape === "line" ? "On the line" : "On the shape";
    default:
      return "On the object";
  }
}

/** The label of a comment whose slide, object or text was deleted. */
export const removedAnchorLabel = "Original target removed";

/**
 * What a comment is on, as its card says it: `On “quote”` for text, `On
 * the chart` for an object, `On this slide` (or `On Slide N` in the whole
 * deck's list) for a slide, and {@link removedAnchorLabel} once it stands
 * nowhere.
 */
export function slideCommentAnchorLabel(input: {
  readonly place: DeckCommentAnchorPlace | null;
  readonly quote: string;
  /** The object it is on, from the deck as it reads now. */
  readonly element: StudioSlideElement | undefined;
  /** Its slide's number (1-based) in the whole deck's list; `null` on its own slide. */
  readonly slideNumber: number | null;
}): string {
  const { place, quote, element, slideNumber } = input;
  if (place === null) return removedAnchorLabel;
  if (place.elementId === null) {
    return slideNumber === null ? "On this slide" : `On Slide ${slideNumber}`;
  }
  if (place.range !== null) {
    const shown = shortQuote(quote);
    if (shown !== "") return `On “${shown}”`;
  }
  return slideObjectLabel(element);
}
