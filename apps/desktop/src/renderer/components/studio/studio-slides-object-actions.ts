import type {
  StudioSlideArrangement,
  StudioSlidesCommand,
} from "@zeke/shared/studioSlidesCommands";
import {
  alignBoxes,
  boundsOfBoxes,
  boxCentre,
  distributeBoxes,
  elementBox,
  minElementSize,
  moveBox,
  normalizeRotation,
  rotateBoxAbout,
  roundBox,
  scaleBoxInto,
  type SlideAlignment,
  type SlideBox,
  studioSlideRect,
} from "@zeke/shared/studioSlidesGeometry";
import { isOneGroup, selectionUnits } from "@zeke/shared/studioSlidesGroups";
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

/**
 * The selection as units: each loose object, or each group as one. Align,
 * distribute, turn and grow work on units, so a group keeps its own layout.
 */
const unitsOf = (
  selected: ReadonlyArray<StudioSlideElement>,
): ReadonlyArray<ReadonlyArray<StudioSlideElement>> => {
  const byId = new Map(selected.map((el) => [el.id, el]));
  return selectionUnits(selected).map((ids) => ids.map((id) => byId.get(id)!));
};

/** A unit's upright bounds, as a box. A unit always holds at least one object. */
const unitFrame = (unit: ReadonlyArray<StudioSlideElement>): SlideBox => ({
  ...boundsOfBoxes(unit.map(elementBox))!,
  rotation: 0,
});

/** The smallest a selection's frame may get: one object keeps its own smallest size. */
export const minFrameSize = (selected: ReadonlyArray<StudioSlideElement>): number =>
  selected.length === 1 ? minElementSize(selected[0]!) : 1;

/** Moves every member of each unit by the shift its frame took. */
const shiftUnits = (
  slide: StudioSlide,
  units: ReadonlyArray<ReadonlyArray<StudioSlideElement>>,
  frames: ReadonlyArray<SlideBox>,
  moved: ReadonlyArray<SlideBox>,
): StudioSlidesCommand =>
  setGeometryCommand(
    slide.id,
    new Map(
      units.flatMap((unit, i) => {
        const dx = moved[i]!.x - frames[i]!.x;
        const dy = moved[i]!.y - frames[i]!.y;
        return unit.map((el) => [el.id, moveBox(elementBox(el), dx, dy)] as const);
      }),
    ),
  );

/** What objects align to: one object or group always to the slide; several to their bounds, unless asked. */
export const alignTarget = (
  selected: ReadonlyArray<StudioSlideElement>,
  toSlide: boolean,
): "slide" | "selection" => (unitsOf(selected).length <= 1 || toSlide ? "slide" : "selection");

export const alignCommand = (
  slide: StudioSlide,
  selected: ReadonlyArray<StudioSlideElement>,
  alignment: SlideAlignment,
  toSlide: boolean,
): StudioSlidesCommand => {
  const units = unitsOf(selected);
  const frames = units.map(unitFrame);
  const to =
    alignTarget(selected, toSlide) === "slide"
      ? studioSlideRect
      : (boundsOfBoxes(frames) ?? studioSlideRect);
  return shiftUnits(slide, units, frames, alignBoxes(frames, alignment, to));
};

/** Spacing needs three or more objects or groups. */
export const canDistribute = (selected: ReadonlyArray<StudioSlideElement>) =>
  unitsOf(selected).length >= 3;

export const distributeCommand = (
  slide: StudioSlide,
  selected: ReadonlyArray<StudioSlideElement>,
  axis: "across" | "down",
): StudioSlidesCommand => {
  const units = unitsOf(selected);
  const frames = units.map(unitFrame);
  return shiftUnits(slide, units, frames, distributeBoxes(frames, axis));
};

/**
 * Turns each unit to `deg`: an object in place, and a group about its centre
 * by the change from its first member's angle, so its layout holds.
 */
export const turnCommand = (
  slide: StudioSlide,
  selected: ReadonlyArray<StudioSlideElement>,
  deg: number,
): StudioSlidesCommand =>
  setGeometryCommand(
    slide.id,
    new Map(
      unitsOf(selected).flatMap((unit) => {
        const turn = normalizeRotation(deg) - (unit[0]!.rotation ?? 0);
        const pivot = boxCentre(unitFrame(unit));
        return unit.map((el) => [el.id, rotateBoxAbout(elementBox(el), pivot, turn)] as const);
      }),
    ),
  );

/**
 * Grows each unit by `dw` and `dh`: an object its own box, turned or not, and a
 * group scaled within its upright bounds.
 */
export const grownBoxes = (
  selected: ReadonlyArray<StudioSlideElement>,
  dw: number,
  dh: number,
): ReadonlyMap<string, SlideBox> =>
  new Map(
    unitsOf(selected).flatMap((unit) => {
      if (unit.length === 1) {
        const el = unit[0]!;
        const box = elementBox(el);
        const min = minElementSize(el);
        return [
          [
            el.id,
            {
              ...box,
              width: Math.max(min, box.width + dw),
              height: Math.max(min, box.height + dh),
            },
          ] as const,
        ];
      }
      const frame = unitFrame(unit);
      const to = {
        ...frame,
        width: Math.max(1, frame.width + dw),
        height: Math.max(1, frame.height + dh),
      };
      return unit.map((el) => [el.id, scaleBoxInto(elementBox(el), frame, to)] as const);
    }),
  );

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
