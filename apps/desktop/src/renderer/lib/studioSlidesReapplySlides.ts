import type { StudioSlideBackground, StudioSlidesDeck } from "@zeke/shared/studioSlides";
import type { StudioSlidesCommand } from "@zeke/shared/studioSlidesCommands";
import {
  missingStudioSlideLayoutRoles,
  studioSlideLayoutBoxIds,
} from "@zeke/shared/studioSlidesLayouts";
import { rethemeStudioSlideColour, sameStudioSlideTheme } from "@zeke/shared/studioSlidesThemes";

/**
 * How reapplying unsaved edits treats theme, background and layout changes.
 * A theme or background change replaces what the person saw, so another
 * writer's newer one is theirs to keep; a background that differs only as
 * a theme recolours it is not a newer one. A layout change adds named
 * boxes; when another writer has since filled one of their places, or it
 * cannot add them all, the person's edits to those boxes have nowhere to
 * go, so they are left out with it, never dropped silently.
 */

export const studioSlidesThemeNotReapplied =
  "Your theme change wasn't reapplied because someone else changed the theme.";
export const studioSlidesBackgroundNotReapplied =
  "Your background change wasn't reapplied because someone else changed that slide's background.";
export const studioSlidesLayoutNotReapplied =
  "Your layout change and what you typed in its new boxes weren't reapplied because that slide changed.";

export type SlideLeftOut = "theme" | "background" | "layout";

const backgroundOf = (deck: StudioSlidesDeck, slideId: string): StudioSlideBackground | undefined =>
  deck.slides.find((slide) => slide.id === slideId)?.background;

/**
 * Whether the other writer changed the slide's background between the
 * version the person edited (`base`) and theirs. A colour their theme change
 * recoloured, or left as it was, is not a change to the background.
 */
const otherWriterChangedBackground = (
  slideId: string,
  base: StudioSlidesDeck,
  theirs: StudioSlidesDeck,
): boolean => {
  const theirSlide = theirs.slides.find((slide) => slide.id === slideId);
  // An edit to a slide the other writer deleted is skipped when it fails to
  // apply, like any other edit to that slide, not judged a background change.
  if (theirSlide === undefined) {
    return false;
  }
  const before = backgroundOf(base, slideId);
  const after = theirSlide.background;
  if (before?.assetId !== after?.assetId) {
    return true;
  }
  const was = before?.color?.toLowerCase();
  const now = after?.color?.toLowerCase();
  const recoloured =
    was === undefined
      ? undefined
      : rethemeStudioSlideColour(was, base.theme, theirs.theme).toLowerCase();
  return now !== was && now !== recoloured;
};

/** Whether another writer filled the place of one of the boxes a layout change adds. */
const otherWriterFilledLayoutBox = (
  command: Extract<StudioSlidesCommand, { readonly type: "apply_layout" }>,
  onto: StudioSlidesDeck,
): boolean => {
  const slide = onto.slides.find((candidate) => candidate.id === command.slideId);
  if (slide === undefined) {
    return false;
  }
  const missing = new Set(missingStudioSlideLayoutRoles(slide, command.layout, onto.theme));
  return command.roles.some((role) => !missing.has(role));
};

/** The objects a command acts on by id. */
const targetIds = (command: StudioSlidesCommand): ReadonlyArray<string> => {
  if ("elementId" in command) {
    return [command.elementId];
  }
  if ("elementIds" in command) {
    return command.elementIds;
  }
  if (command.type === "set_geometry") {
    return command.boxes.map((box) => box.elementId);
  }
  return [];
};

/**
 * Judges each replayed command. `base` is the version the person edited and
 * `theirs` the other writer's newer one; a theme or background change is
 * left out when the other writer changed that between the two, whatever
 * the person's own earlier edits did.
 */
export const slideReapplyTracker = (base: StudioSlidesDeck, theirs: StudioSlidesDeck) => {
  const missingBoxes = new Set<string>();
  return {
    /** Why the command is left out before it is tried onto `onto`, the deck replayed so far, or null. */
    judge: (command: StudioSlidesCommand, onto: StudioSlidesDeck): SlideLeftOut | null => {
      if (command.type === "set_theme" && !sameStudioSlideTheme(base.theme, theirs.theme)) {
        return "theme";
      }
      if (
        command.type === "set_background" &&
        otherWriterChangedBackground(command.slideId, base, theirs)
      ) {
        return "background";
      }
      if (command.type === "apply_layout" && otherWriterFilledLayoutBox(command, onto)) {
        return "layout";
      }
      return targetIds(command).some((id) => missingBoxes.has(id)) ? "layout" : null;
    },
    /**
     * Notes a command left out: a layout change's boxes then never come, so
     * it says "layout"; null for any other command.
     */
    leftOut: (command: StudioSlidesCommand): SlideLeftOut | null => {
      if (command.type !== "apply_layout") {
        return null;
      }
      for (const id of studioSlideLayoutBoxIds(command)) missingBoxes.add(id);
      return "layout";
    },
  };
};
