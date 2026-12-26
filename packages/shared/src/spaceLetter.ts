/**
 * The letter a Space is drawn with. This file imports nothing, so the
 * window and the phone draw the same one without bundling Effect.
 */

/** An accent, a skin tone, or a tag of a flag such as Scotland's. */
const emojiExtra = String.raw`[\p{M}\u{1F3FB}-\u{1F3FF}\u{E0020}-\u{E007F}]*`;
const emoji = String.raw`\p{Extended_Pictographic}${emojiExtra}`;
/** What joins two consonants into one sign in Devanagari, Bengali, Gujarati, Odia, Telugu, Malayalam and Khmer. */
const joiner = String.raw`[\u094D\u09CD\u0ACD\u0B4D\u0C4D\u0D4D\u17D2]\u200D?`;
/** The Thai and Lao vowels that count as letters, yet belong to the letter before them. */
const trailingVowel = String.raw`[\u0E33\u0EB3]`;

/**
 * The first letter, digit or emoji as a person sees it: a country's flag,
 * an emoji with all it is joined to, or a letter with its marks. Written
 * out because Hermes, which runs the phone app, has no `Intl.Segmenter`.
 */
const firstSign = new RegExp(
  [
    String.raw`[\u{1F1E6}-\u{1F1FF}]{2}`,
    String.raw`${emoji}(?:\u200D${emoji})*`,
    // The keys "#" and "*", which are neither letters nor pictures.
    String.raw`[#*]\uFE0F?\u20E3`,
    String.raw`[\p{L}\p{N}](?:${joiner}\p{L}|\p{M}|${trailingVowel})*`,
  ].join("|"),
  "u",
);

/**
 * The first letter, digit or emoji of a Space's name, in capitals, or
 * `null` for a name with none (or not known yet). Spaces and punctuation
 * before it are passed over, so "#launch" never looks like a channel.
 */
export const spaceLetter = (name: string): string | null => {
  const sign = firstSign.exec(name.normalize("NFC"))?.[0];
  if (sign === undefined) {
    return null;
  }
  // The same on every device, whatever its language. One letter stays one: "ß" is not "SS".
  const capital = sign.toUpperCase();
  return Array.from(capital).length === Array.from(sign).length ? capital : sign;
};
