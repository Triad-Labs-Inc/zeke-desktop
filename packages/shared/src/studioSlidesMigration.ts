import { isPlainObject } from "./studioSlidesElementValidation.ts";
import {
  type StudioSlide,
  type StudioSlideElement,
  studioSlideParagraphsFromPlainText,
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
 * Anything this cannot read is passed through unchanged for validation to
 * report.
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
  if (
    el.kind !== "text" ||
    el.paragraphs !== undefined ||
    (el.text === undefined && el.bullets === undefined)
  ) {
    return el;
  }
  const { text, bullets, ...rest } = el;
  const paragraphs: Array<unknown> =
    typeof text === "string"
      ? [...studioSlideParagraphsFromPlainText(text)]
      : text === undefined
        ? []
        : [{ runs: [{ text }] }];
  if (Array.isArray(bullets)) {
    const bulletList: ReadonlyArray<unknown> = bullets;
    for (const bullet of bulletList) {
      if (typeof bullet !== "string") {
        paragraphs.push({ bullet: true, runs: [{ text: bullet }] });
        continue;
      }
      // A version 1 bullet never broke its own line, so line breaks become spaces.
      const line = bullet.replaceAll(/\r\n|\r|\n/g, " ");
      paragraphs.push(
        line.length > 0 ? { bullet: true, runs: [{ text: line }] } : { bullet: true, runs: [] },
      );
    }
  } else if (bullets !== undefined) {
    return el;
  }
  return { ...rest, paragraphs };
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
