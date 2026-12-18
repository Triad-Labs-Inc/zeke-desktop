import type { StudioSlideBackground, StudioSlidesDeck } from "@zeke/shared/studioSlides";
import type { StudioSlidesCommand } from "@zeke/shared/studioSlidesCommands";
import { studioSlideLayoutBoxIds } from "@zeke/shared/studioSlidesLayouts";
import { sameStudioSlideTheme } from "@zeke/shared/studioSlidesThemes";

/**
 * How reapplying unsaved edits treats theme, background and layout changes.
 * A theme or background change replaces what the person saw, so another
 * writer's newer one is theirs to keep. A layout change adds named boxes;
 * when it cannot add them all, the person's edits to those boxes have
 * nowhere to go, so they are left out with it, never dropped silently.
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

const sameBackground = (
  a: StudioSlideBackground | undefined,
  b: StudioSlideBackground | undefined,
) => a?.color?.toLowerCase() === b?.color?.toLowerCase() && a?.assetId === b?.assetId;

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
 * Judges each replayed command against the person's deck as their commands
 * made it (`mine`) and the deck it replays onto (`onto`).
 */
export const slideReapplyTracker = () => {
  const missingBoxes = new Set<string>();
  return {
    /** Why the command is left out before it is tried, or null. */
    judge: (
      command: StudioSlidesCommand,
      mine: StudioSlidesDeck,
      onto: StudioSlidesDeck,
    ): SlideLeftOut | null => {
      if (command.type === "set_theme" && !sameStudioSlideTheme(mine.theme, onto.theme)) {
        return "theme";
      }
      if (
        command.type === "set_background" &&
        !sameBackground(backgroundOf(mine, command.slideId), backgroundOf(onto, command.slideId))
      ) {
        return "background";
      }
      return targetIds(command).some((id) => missingBoxes.has(id)) ? "layout" : null;
    },
    /** Notes a command left out; a layout change's boxes then never come. */
    leftOut: (command: StudioSlidesCommand) => {
      if (command.type === "apply_layout") {
        for (const id of studioSlideLayoutBoxIds(command)) missingBoxes.add(id);
      }
    },
  };
};
