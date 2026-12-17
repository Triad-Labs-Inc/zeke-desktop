import { studioSlideParagraphsFromPlainText } from "./studioSlidesTextLayout.ts";
import {
  type StudioSlide,
  type StudioSlideElement,
  studioMaxSlideBulletsV1,
  studioMaxSlideTextLength,
  type StudioSlidesDeck,
  type StudioSlidesValidationIssueCode,
  type StudioSlideTextElement,
  type StudioSlideTextParagraph,
} from "./studioSlidesTypes.ts";

/**
 * Pure, Effect-free migration of version 1 slide text to version 2.
 *
 * Version 1 text boxes hold `text` (lines split by "\n") and an optional
 * `bullets` list drawn after it. Version 2 holds `paragraphs` of formatted
 * runs. Deck validation calls this for every text box after its own slide and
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

export type StudioSlideTextV1Migration =
  | { readonly kind: "not_version1" }
  | { readonly kind: "migrated"; readonly paragraphs: ReadonlyArray<StudioSlideTextParagraph> }
  | {
      readonly kind: "refused";
      readonly field: "text" | "bullets" | "paragraphs";
      readonly code: StudioSlidesValidationIssueCode;
      readonly message: string;
    };

const refused = (
  field: "text" | "bullets" | "paragraphs",
  code: StudioSlidesValidationIssueCode,
  message: string,
): StudioSlideTextV1Migration => ({ kind: "refused", field, code, message });

const isStringArray = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/**
 * Migrates a text box's version 1 fields. Version 1's own limits are checked
 * before the text is split, so oversized text is refused without building
 * paragraphs for it.
 */
export const migrateStudioSlideTextV1 = (
  el: Readonly<Record<string, unknown>>,
): StudioSlideTextV1Migration => {
  const { text, bullets } = el;
  if (text === undefined && bullets === undefined) {
    return { kind: "not_version1" };
  }
  if (el.paragraphs !== undefined) {
    return refused(
      "paragraphs",
      "invalid_payload",
      "Use paragraphs, or text and bullets, not both.",
    );
  }
  if (typeof text !== "string") {
    return refused("text", "invalid_payload", "Text element text must be a string.");
  }
  if (bullets !== undefined && !isStringArray(bullets)) {
    return refused(
      "bullets",
      "invalid_payload",
      "Text element bullets must be an array of strings.",
    );
  }
  const bulletList = bullets ?? [];
  if (bulletList.length > studioMaxSlideBulletsV1) {
    return refused(
      "bullets",
      "limit_exceeded",
      `Text element exceeds maximum of ${studioMaxSlideBulletsV1} bullets.`,
    );
  }
  let chars = text.length;
  for (const bullet of bulletList) {
    chars += bullet.length;
  }
  if (chars > studioMaxSlideTextLength) {
    return refused(
      "text",
      "limit_exceeded",
      `Combined text and bullets exceed ${studioMaxSlideTextLength} characters.`,
    );
  }

  // Version 2 has no line break inside a paragraph, so each line of a
  // version 1 bullet becomes its own bullet. A blank line inside a bullet drew
  // no dot but took a line of height; it is dropped rather than drawn as an
  // empty bullet, so such a box comes out one line shorter. A bullet that was
  // empty drew its dot and stays. Blank lines between lead text lines stay, as
  // a plain empty paragraph draws exactly what version 1 drew.
  const bulletParagraphs = bulletList.flatMap((bullet): Array<StudioSlideTextParagraph> => {
    const lines = bullet.split(/\r\n|\r|\n/).filter((line) => line.trim().length > 0);
    return lines.length > 0
      ? lines.map((line) => ({ bullet: true, runs: [{ text: line }] }))
      : [{ bullet: true, runs: [] }];
  });
  return {
    kind: "migrated",
    paragraphs: [...studioSlideParagraphsFromPlainText(text), ...bulletParagraphs],
  };
};
