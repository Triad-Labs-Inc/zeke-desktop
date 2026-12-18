import { studioSlideParagraphsFromPlainText } from "./studioSlidesTextLayout.ts";
import {
  type StudioSlide,
  type StudioSlideElement,
  type StudioSlidesDeck,
  type StudioSlideTextElement,
  type StudioSlideTextParagraph,
} from "./studioSlidesTypes.ts";

/**
 * Pure, Effect-free migration of version 1 slide text to version 2.
 *
 * Version 1 text boxes hold `text` (lines split by "\n") and an optional
 * `bullets` list drawn after it. Version 2 holds `paragraphs` of formatted
 * runs. Deck validation migrates every text box after its own slide and
 * element counts have passed, so every reader and writer sees version 2.
 * Version 1 text is also accepted inside a version 2 deck, so an agent that
 * still writes `text` has it migrated rather than refused.
 */

/** A version 1 text box: one string, then an optional bullet list. */
export interface StudioSlideTextElementV1 extends Omit<StudioSlideTextElement, "paragraphs"> {
  readonly text: string;
  readonly bullets?: ReadonlyArray<string>;
}

export interface StudioSlidesDeckV1 extends Omit<StudioSlidesDeck, "schemaVersion" | "slides"> {
  readonly schemaVersion: 1;
  readonly slides: ReadonlyArray<
    Omit<StudioSlide, "elements"> & {
      readonly elements: ReadonlyArray<
        Exclude<StudioSlideElement, StudioSlideTextElement> | StudioSlideTextElementV1
      >;
    }
  >;
}

/**
 * Turns version 1 text into version 2 paragraphs. Validation checks version 1's
 * types and limits before calling this, so the text is never split when it
 * would be refused.
 */
export const studioSlideParagraphsFromTextV1 = (
  text: string,
  bullets: ReadonlyArray<string>,
): ReadonlyArray<StudioSlideTextParagraph> => {
  // Version 2 has no line break inside a paragraph, so each line of a
  // version 1 bullet becomes its own bullet. A blank line inside a bullet drew
  // no dot but took a line of height; it is dropped rather than drawn as an
  // empty bullet, so such a box comes out one line shorter. A bullet that was
  // empty drew its dot and stays. Blank lines between lead text lines stay, as
  // a plain empty paragraph draws exactly what version 1 drew.
  const bulletParagraphs = bullets.flatMap((bullet): Array<StudioSlideTextParagraph> => {
    const lines = bullet.split(/\r\n|\r|\n/).filter((line) => line.trim().length > 0);
    return lines.length > 0
      ? lines.map((line) => ({ bullet: true, runs: [{ text: line }] }))
      : [{ bullet: true, runs: [] }];
  });
  return [...studioSlideParagraphsFromPlainText(text), ...bulletParagraphs];
};
