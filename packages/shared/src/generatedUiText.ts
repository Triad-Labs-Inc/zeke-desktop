import { toWellFormedText } from "./wellFormedText.ts";

/**
 * Text an agent wrote, made safe to show a person who decides by reading
 * it: nothing hidden in it, nothing that turns its order around, no blank
 * passing for words. What a writing system needs to read right stays, such
 * as the joiners of Persian or Hindi and those inside an emoji.
 */

// Scripts whose letters change shape or join around U+200C and U+200D.
const joiningScripts = [
  "Arabic",
  "Syriac",
  "Mandaic",
  "Nko",
  "Adlam",
  "Hanifi_Rohingya",
  "Mongolian",
  "Phags_Pa",
  "Devanagari",
  "Bengali",
  "Gurmukhi",
  "Gujarati",
  "Oriya",
  "Tamil",
  "Telugu",
  "Kannada",
  "Malayalam",
  "Sinhala",
  "Khmer",
  "Myanmar",
  "Tibetan",
  "Balinese",
  "Javanese",
  "Sundanese",
  "Tai_Tham",
  "Newa",
  "Grantha",
  "Meetei_Mayek",
];
const joining = `[${joiningScripts.map((script) => `\\p{Script_Extensions=${script}}`).join("")}]`;

const lineBreaks = /\r\n?|[\u0085\u2028\u2029]/g;

/**
 * Never shown and never needed: control characters, the marks that embed,
 * override or isolate a direction, zero-width spaces, fillers and
 * annotation marks. The kinds left out are weighed below.
 */
const hidden =
  // oxlint-disable-next-line no-misleading-character-class -- each selector is meant on its own
  /(?![\u200C-\u200F\u061C\uFE00-\uFE0F\u180B-\u180F\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}])\p{Default_Ignorable_Code_Point}|(?![\n\t])\p{Cc}|[\uFFF9-\uFFFC]/gu;

// In each of these the first group is what stays; the rest of the matches go.

/** Tag characters stay in a flag such as Scotland's, and nowhere else. */
const tags =
  /(\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{3,6}\u{E007F})|[\u{E0000}-\u{E007F}]/gu;

/** A variation selector stays right after a character that has variants. */
const variations =
  /((?<=\p{Emoji})[\uFE0E\uFE0F]|(?<=[\p{S}\p{P}\p{Script=Han}\p{Script=Myanmar}\p{Script=Phags_Pa}])[\uFE00-\uFE0D]|(?<=\p{Script=Han})[\u{E0100}-\u{E01EF}]|(?<=(?!\p{M})\p{Script=Mongolian})[\u180B-\u180F])|[\uFE00-\uFE0F\u180B-\u180F\u{E0100}-\u{E01EF}]/gu;

/** A joiner stays after a letter that joins, or between the parts of an emoji. */
const joiners = new RegExp(
  `((?<=${joining})[\\u200C\\u200D]|(?<=[\\p{Extended_Pictographic}\\p{Emoji_Modifier}\\uFE0F])\\u200D(?=\\p{Extended_Pictographic}))|[\\u200C\\u200D]`,
  "gu",
);

const directionMarks = /[\u200E\u200F\u061C]+/g;
const rightToLeft =
  /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}\p{Script=Hanifi_Rohingya}]/u;

/**
 * No more than eight marks on one letter: a pile of them runs over the
 * lines above and below. The longest stack in use, a Tibetan one, has eight.
 */
const piledMarks = /((?:\p{M}[\u200C-\u200F\u061C]{0,2}){8})\p{M}[\p{M}\u200C-\u200F\u061C]*/gu;

/**
 * Takes out what a person could not see. `lines` keeps line breaks and
 * indents, for text drawn with them. Cleaning clean text changes nothing.
 */
export const cleanGeneratedUiText = (text: string, lines: boolean): string => {
  const shown = toWellFormedText(text)
    .replace(lineBreaks, "\n")
    .replace(/[\v\f]/g, " ")
    .replace(hidden, "")
    .replace(tags, "$1")
    .replace(variations, "$1")
    .replace(joiners, "$1");
  // Hebrew and Arabic use a lone mark to keep a number or a bracket in place.
  const keepsMarks = rightToLeft.test(shown);
  const directed = shown
    .replace(directionMarks, (marks) => (keepsMarks ? marks.slice(0, 1) : ""))
    .replace(piledMarks, "$1");
  return lines
    ? directed
        .replace(/\n(?:[^\S\n]*\n){2,}/g, "\n\n")
        .replace(/^(?:[^\S\n]*\n)+/, "")
        .trimEnd()
    : // One odd space, such as French's before a colon, stays as it is.
      directed.replace(/\s{2,}|[\n\t]/g, " ").trim();
};

/** Whether there is anything to see: a letter, digit, sign or symbol that draws something. */
export const hasVisibleText = (text: string): boolean =>
  /[\p{L}\p{N}\p{P}\p{S}]/u.test(looksLike(text));

// Raised, lowered and circled characters, which NFKC would fold into plain
// ones: 10² is not 102 to a reader, nor H₂O the same as H2O.
const unlikePlain =
  "\\u00AA\\u00B2\\u00B3\\u00B9\\u00BA\\u02B0-\\u02B8\\u02E0-\\u02E4\\u1D2C-\\u1D6A\\u2070-\\u209C\\u2120\\u2122\\u2460-\\u2473\\u24B6-\\u24EA\\u3251-\\u325F\\u32B1-\\u32BF";
const foldable = new RegExp(`[^${unlikePlain}]+`, "gu");

/** The same for two texts a person could not tell apart by their characters. */
export const looksLike = (text: string): string =>
  text
    .replace(foldable, (part) => part.normalize("NFKC"))
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    // U+2800 is braille's blank: a symbol by name, nothing to see.
    .replace(/[\s\u2800]+/g, " ")
    .trim()
    // Joins an accent to its letter where something hidden stood between.
    .normalize("NFC");
