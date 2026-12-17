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

/** Puts each selected object in the box at the same place in `boxes`. */
export const placeCommand = (
  slide: StudioSlide,
  selected: ReadonlyArray<StudioSlideElement>,
  boxes: ReadonlyArray<SlideBox>,
): StudioSlidesCommand =>
  setGeometryCommand(slide.id, new Map(boxes.map((box, i) => [selected[i]!.id, box] as const)));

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
  return placeCommand(slide, selected, alignBoxes(boxes, alignment, to));
};

/** Spacing needs three or more objects. */
export const canDistribute = (selected: ReadonlyArray<StudioSlideElement>) => selected.length >= 3;

export const distributeCommand = (
  slide: StudioSlide,
  selected: ReadonlyArray<StudioSlideElement>,
  axis: "across" | "down",
): StudioSlidesCommand =>
  placeCommand(slide, selected, distributeBoxes(selected.map(elementBox), axis));

/** Whether the selection is exactly one group, and so turns and reads as one. */
export const isOneGroup = (selected: ReadonlyArray<StudioSlideElement>): boolean =>
  selected.length > 1 &&
  selected[0]!.groupId !== undefined &&
  selected.every((el) => el.groupId === selected[0]!.groupId);

/** Two or more objects that are not already one group can be grouped. */
export const canGroup = (selected: ReadonlyArray<StudioSlideElement>): boolean =>
  selected.length > 1 && !isOneGroup(selected);

export const canUngroup = (selected: ReadonlyArray<StudioSlideElement>): boolean =>
  selected.some((el) => el.groupId !== undefined);

export const groupCommand = (
  slide: StudioSlide,
  selected: ReadonlyArray<StudioSlideElement>,
): StudioSlidesCommand => ({
  type: "group_elements",
  slideId: slide.id,
  elementIds: selected.map((el) => el.id),
  groupId: `group-${crypto.randomUUID()}`,
});

export const ungroupCommand = (
  slide: StudioSlide,
  selected: ReadonlyArray<StudioSlideElement>,
): StudioSlidesCommand => ({
  type: "ungroup_elements",
  slideId: slide.id,
  elementIds: selected.map((el) => el.id),
});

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

/** The arrange actions and their keys: ⌘] and ⌘[, with Shift for all the way. */
export const arrangements: ReadonlyArray<{
  readonly to: StudioSlideArrangement;
  readonly label: string;
  readonly code: "BracketRight" | "BracketLeft";
  readonly shiftKey: boolean;
}> = [
  { to: "front", label: "Bring to front", code: "BracketRight", shiftKey: true },
  { to: "forward", label: "Bring forward", code: "BracketRight", shiftKey: false },
  { to: "backward", label: "Send backward", code: "BracketLeft", shiftKey: false },
  { to: "back", label: "Send to back", code: "BracketLeft", shiftKey: true },
];

/** An arrange shortcut for `aria-keyshortcuts` and as shown in menus. */
export const arrangeShortcut = (
  code: "BracketRight" | "BracketLeft",
  shiftKey: boolean,
): { readonly keys: string; readonly shown: string } => {
  const bracket = code === "BracketRight" ? "]" : "[";
  return {
    keys: `${shiftKey ? "Shift+" : ""}Meta+${bracket}`,
    shown: `${shiftKey ? "⇧" : ""}⌘${bracket}`,
  };
};
