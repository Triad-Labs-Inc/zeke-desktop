import { isPlainObject } from "./studioSlidesElementValidation.ts";
import { studioSlideParagraphsFromPlainText } from "./studioSlidesTextLayout.ts";
import {
  type StudioSlide,
  type StudioSlideElement,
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

const isVersion1Text = (
  el: Record<string, unknown>,
): el is Record<string, unknown> & {
  readonly text: string;
  readonly bullets?: ReadonlyArray<string>;
} =>
  el.kind === "text" &&
  el.paragraphs === undefined &&
  typeof el.text === "string" &&
  (el.bullets === undefined ||
    (Array.isArray(el.bullets) && el.bullets.every((bullet) => typeof bullet === "string")));

const migrateTextElement = (el: Record<string, unknown>): Record<string, unknown> => {
  if (!isVersion1Text(el)) {
    return el;
  }
  const { text, bullets, ...rest } = el;
  // Version 2 has no line break inside a paragraph, so each line of a
  // version 1 bullet becomes its own bullet. Blank lines drew nothing, so they
  // are dropped, but a bullet that was empty still drew its dot.
  const bulletParagraphs = (bullets ?? []).flatMap((bullet) => {
    const lines = bullet.split(/\r\n|\r|\n/).filter((line) => line.length > 0);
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
  if (!isPlainObject(slide) || !Array.isArray(slide.elements)) {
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
    slides: Array.isArray(input.slides) ? input.slides.map(migrateSlide) : input.slides,
  };
};
