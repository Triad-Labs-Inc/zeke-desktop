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
  type SlideRect,
} from "@zeke/shared/studioSlidesGeometry";
import {
  type StudioSlide,
  type StudioSlideElement,
  studioSlideHeight,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";

/**
 * The commands behind the Format panel and the Align and Arrange menus, for
 * the selected objects on one slide. Each returns one gesture's commands, or
 * nothing when it would change nothing.
 */

const slideRect: SlideRect = { x: 0, y: 0, width: studioSlideWidth, height: studioSlideHeight };

const geometry = (
  slideId: string,
  elements: ReadonlyArray<StudioSlideElement>,
  boxes: ReadonlyArray<SlideBox>,
): ReadonlyArray<StudioSlidesCommand> => [
  {
    type: "set_geometry",
    slideId,
    boxes: elements.map((el, i) => ({ elementId: el.id, ...roundBox(boxes[i]!) })),
  },
];

/** One object aligns to the slide; several align to their own bounds. */
export const alignTarget = (selected: ReadonlyArray<StudioSlideElement>): "slide" | "selection" =>
  selected.length > 1 ? "selection" : "slide";

export const alignCommands = (
  slide: StudioSlide,
  selected: ReadonlyArray<StudioSlideElement>,
  alignment: SlideAlignment,
): ReadonlyArray<StudioSlidesCommand> => {
  const boxes = selected.map(elementBox);
  const to = alignTarget(selected) === "slide" ? slideRect : boundsOfBoxes(boxes);
  return selected.length === 0 || to === null
    ? []
    : geometry(slide.id, selected, alignBoxes(boxes, alignment, to));
};

/** Spacing needs three or more objects. */
export const canDistribute = (selected: ReadonlyArray<StudioSlideElement>) => selected.length >= 3;

export const distributeCommands = (
  slide: StudioSlide,
  selected: ReadonlyArray<StudioSlideElement>,
  axis: "across" | "down",
): ReadonlyArray<StudioSlidesCommand> =>
  canDistribute(selected)
    ? geometry(slide.id, selected, distributeBoxes(selected.map(elementBox), axis))
    : [];

export const arrangeCommands = (
  slide: StudioSlide,
  selected: ReadonlyArray<StudioSlideElement>,
  to: StudioSlideArrangement,
): ReadonlyArray<StudioSlidesCommand> =>
  selected.length === 0
    ? []
    : [
        {
          type: "arrange_elements",
          slideId: slide.id,
          elementIds: selected.map((el) => el.id),
          to,
        },
      ];

export const alignmentLabels: ReadonlyArray<{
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

export const arrangementLabels: ReadonlyArray<{
  readonly to: StudioSlideArrangement;
  readonly label: string;
  /** For menus and `aria-keyshortcuts`. */
  readonly keys: string;
  readonly shortcut: string;
}> = [
  { to: "front", label: "Bring to front", keys: "Shift+Meta+]", shortcut: "⇧⌘]" },
  { to: "forward", label: "Bring forward", keys: "Meta+]", shortcut: "⌘]" },
  { to: "backward", label: "Send backward", keys: "Meta+[", shortcut: "⌘[" },
  { to: "back", label: "Send to back", keys: "Shift+Meta+[", shortcut: "⇧⌘[" },
];
