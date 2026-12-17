import type {
  StudioSlideArrangement,
  StudioSlidesCommand,
} from "@zeke/shared/studioSlidesCommands";
import {
  alignBoxes,
  boundsOfBoxes,
  distributeBoxes,
  elementBox,
  roundBox,
  type SlideAlignment,
  type SlideBox,
  studioSlideRect,
} from "@zeke/shared/studioSlidesGeometry";
import type { StudioSlide, StudioSlideElement } from "@zeke/shared/studioSlides";

/**
 * The commands behind the Format panel, the Align and Arrange menus and the
 * canvas's own gestures, for the selected objects on one slide. Callers only
 * offer them with something selected.
 */

/** Places objects in new boxes, rounded as the deck stores them. */
export const setGeometryCommand = (
  slideId: string,
  boxes: ReadonlyMap<string, SlideBox>,
): StudioSlidesCommand => ({
  type: "set_geometry",
  slideId,
  boxes: [...boxes].map(([elementId, box]) => ({ elementId, ...roundBox(box) })),
});

const boxesById = (
  selected: ReadonlyArray<StudioSlideElement>,
  boxes: ReadonlyArray<SlideBox>,
): ReadonlyMap<string, SlideBox> =>
  new Map(
    selected.flatMap((el, i) => (boxes[i] === undefined ? [] : [[el.id, boxes[i]] as const])),
  );

/** What objects align to: one always to the slide; several to their bounds, unless asked. */
export const alignTarget = (
  selected: ReadonlyArray<StudioSlideElement>,
  toSlide: boolean,
): "slide" | "selection" => (selected.length <= 1 || toSlide ? "slide" : "selection");

export const alignCommand = (
  slide: StudioSlide,
  selected: ReadonlyArray<StudioSlideElement>,
  alignment: SlideAlignment,
  toSlide: boolean,
): StudioSlidesCommand => {
  const boxes = selected.map(elementBox);
  const to =
    alignTarget(selected, toSlide) === "slide"
      ? studioSlideRect
      : (boundsOfBoxes(boxes) ?? studioSlideRect);
  return setGeometryCommand(slide.id, boxesById(selected, alignBoxes(boxes, alignment, to)));
};

/** Spacing needs three or more objects. */
export const canDistribute = (selected: ReadonlyArray<StudioSlideElement>) => selected.length >= 3;

export const distributeCommand = (
  slide: StudioSlide,
  selected: ReadonlyArray<StudioSlideElement>,
  axis: "across" | "down",
): StudioSlidesCommand =>
  setGeometryCommand(
    slide.id,
    boxesById(selected, distributeBoxes(selected.map(elementBox), axis)),
  );

export const arrangeCommand = (
  slide: StudioSlide,
  selected: ReadonlyArray<StudioSlideElement>,
  to: StudioSlideArrangement,
): StudioSlidesCommand => ({
  type: "arrange_elements",
  slideId: slide.id,
  elementIds: selected.map((el) => el.id),
  to,
});

export const alignments: ReadonlyArray<{
  readonly alignment: SlideAlignment;
  readonly label: string;
}> = [
  { alignment: "left", label: "Align left" },
  { alignment: "centre", label: "Align centre" },
  { alignment: "right", label: "Align right" },
  { alignment: "top", label: "Align top" },
  { alignment: "middle", label: "Align middle" },
  { alignment: "bottom", label: "Align bottom" },
];

export const distributions: ReadonlyArray<{
  readonly axis: "across" | "down";
  readonly label: string;
}> = [
  { axis: "across", label: "Distribute across" },
  { axis: "down", label: "Distribute down" },
];

/** The arrange actions and their shortcuts: ⌘] and ⌘[, with Shift for all the way. */
export const arrangements: ReadonlyArray<{
  readonly to: StudioSlideArrangement;
  readonly label: string;
  readonly code: "BracketRight" | "BracketLeft";
  readonly shiftKey: boolean;
  /** For `aria-keyshortcuts`. */
  readonly keys: string;
  /** As shown in menus. */
  readonly shortcut: string;
}> = [
  {
    to: "front",
    label: "Bring to front",
    code: "BracketRight",
    shiftKey: true,
    keys: "Shift+Meta+]",
    shortcut: "⇧⌘]",
  },
  {
    to: "forward",
    label: "Bring forward",
    code: "BracketRight",
    shiftKey: false,
    keys: "Meta+]",
    shortcut: "⌘]",
  },
  {
    to: "backward",
    label: "Send backward",
    code: "BracketLeft",
    shiftKey: false,
    keys: "Meta+[",
    shortcut: "⌘[",
  },
  {
    to: "back",
    label: "Send to back",
    code: "BracketLeft",
    shiftKey: true,
    keys: "Shift+Meta+[",
    shortcut: "⇧⌘[",
  },
];
