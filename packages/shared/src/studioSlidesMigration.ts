import {
  isPlainObject,
  isVersion1Text,
  version1TextFitsLimits,
} from "./studioSlidesElementValidation.ts";
import { studioSlideParagraphsFromPlainText } from "./studioSlidesTextLayout.ts";
import {
  type StudioSlide,
  type StudioSlideElement,
  studioMaxElementsPerSlide,
  studioMaxSlides,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  type StudioSlideTextElement,
} from "./studioSlidesTypes.ts";

/**
 * Pure, Effect-free migration of untrusted deck JSON to the current format,
 * run before validation so every reader and writer sees version 2.
 *
 * Version 1 text boxes hold `text` (lines split by "\n") and an optional
 * `bullets` list drawn after it. Version 2 holds `paragraphs` of formatted
 * runs. Version 1 text is also accepted inside a version 2 deck, so an agent
 * that still writes `text` has it migrated rather than refused.
 *
 * Anything that is not well-formed version 1 text is passed through unchanged,
 * so validation reports it as it was sent.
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

const migrateTextElement = (el: Record<string, unknown>): Record<string, unknown> => {
  if (!isVersion1Text(el) || !version1TextFitsLimits(el)) {
    return el;
  }
  const { text, bullets, ...rest } = el;
  // Version 2 has no line break inside a paragraph, so each line of a
  // version 1 bullet becomes its own bullet. A blank line inside a bullet drew
  // no dot but took a line of height; it is dropped rather than drawn as an
  // empty bullet, so such a box comes out one line shorter. A bullet that was
  // empty drew its dot and stays. Blank lines between lead text lines stay, as
  // a plain empty paragraph draws exactly what version 1 drew.
  const bulletParagraphs = (bullets ?? []).flatMap((bullet) => {
    const lines = bullet.split(/\r\n|\r|\n/).filter((line) => line.trim().length > 0);
    return lines.length > 0
      ? lines.map((line) => ({ bullet: true, runs: [{ text: line }] }))
      : [{ bullet: true, runs: [] }];
  });
  return {
    ...rest,
    paragraphs: [...studioSlideParagraphsFromPlainText(text), ...bulletParagraphs],
  };
};

const migrateSlide = (slide: unknown): unknown => {
  // An over-limit slide is refused by validation; leave it unmigrated.
  if (
    !isPlainObject(slide) ||
    !Array.isArray(slide.elements) ||
    slide.elements.length > studioMaxElementsPerSlide
  ) {
    return slide;
  }
  return {
    ...slide,
    elements: slide.elements.map((el: unknown) =>
      isPlainObject(el) ? migrateTextElement(el) : el,
    ),
  };
};

export const migrateStudioSlidesDeck = (input: unknown): unknown => {
  if (!isPlainObject(input)) {
    return input;
  }
  if (input.schemaVersion !== 1 && input.schemaVersion !== studioSlidesSchemaVersion) {
    return input;
  }
  return {
    ...input,
    schemaVersion: studioSlidesSchemaVersion,
    slides:
      Array.isArray(input.slides) && input.slides.length <= studioMaxSlides
        ? input.slides.map(migrateSlide)
        : input.slides,
  };
};
