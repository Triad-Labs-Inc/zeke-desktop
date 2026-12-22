/**
 * Wraps text as a browser wraps a `<textarea>` with `white-space: pre-wrap`
 * and `overflow-wrap: anywhere`, so an item reads the same drawn on the
 * canvas and while it is typed in.
 */

const lineBreak = /\r\n|\r|\n/;
const spaceRun = /\s/;

/** Characters lines break around, as in Chinese, Japanese and Korean, and emoji. */
const ideograph =
  /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uffef]|\p{Extended_Pictographic}/u;
/** Never first on a line. */
const closing =
  /[、。，．・：；？！”’）〕］｝〉》」』】ー々ぁぃぅぇぉっゃゅょァィゥェォッャュョ…,.;:!?)\]}%]/u;
/** Never last on a line. */
const opening = /[“‘（〔［｛〈《「『【([{]/u;

const plainAscii = /^[\x20-\x7e]*$/;

let segmenter: Intl.Segmenter | undefined;

/** `text` in the characters a person sees: an emoji with its skin tone is one. */
export const charactersOf = (text: string): ReadonlyArray<string> => {
  if (plainAscii.test(text)) return text.split("");
  segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  return Array.from(segmenter.segment(text), ({ segment }) => segment);
};

const isWordCharacter = (character: string | undefined) =>
  character !== undefined && /[\p{L}\p{N}]/u.test(character);

/** Whether a line may end after `current`, neither it nor `next` being a space. */
const breaksBetween = (previous: string | undefined, current: string, next: string): boolean => {
  if (current === "-" || current === "\u2010") {
    // "e-mail" and "5-3" break after the hyphen; "-5" and "--" do not.
    return isWordCharacter(previous) && isWordCharacter(next);
  }
  if (current === "\u2014" || next === "\u2014") return true;
  if (current === "\u2013" || current === "?") return isWordCharacter(next);
  if (/[)\]}]/.test(current) && /[([{]/.test(next)) return true;
  if (!ideograph.test(current) && !ideograph.test(next)) return false;
  return !closing.test(next) && !opening.test(current);
};

/** One paragraph in the pieces a line may end after, each with the spaces that follow it. */
const piecesOf = (paragraph: string): ReadonlyArray<string> => {
  const characters = charactersOf(paragraph);
  const pieces: Array<string> = [];
  let piece = "";
  characters.forEach((character, index) => {
    piece += character;
    const next = characters[index + 1];
    if (next === undefined || spaceRun.test(next)) return;
    if (spaceRun.test(character) || breaksBetween(characters[index - 1], character, next)) {
      pieces.push(piece);
      piece = "";
    }
  });
  if (piece !== "") pieces.push(piece);
  return pieces;
};

/** The parts of `text` a line never breaks within while they fit on one, without their spaces. */
export const unbrokenParts = (text: string): ReadonlyArray<string> =>
  text
    .split(lineBreak)
    .flatMap(piecesOf)
    .map((piece) => piece.trimEnd());

/** How many of `characters` fit in `width`; at least one. */
const fittingCount = (
  characters: ReadonlyArray<string>,
  width: number,
  measure: (text: string) => number,
): number => {
  let low = 1;
  let high = characters.length;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (measure(characters.slice(0, middle).join("")) <= width) low = middle;
    else high = middle - 1;
  }
  return low;
};

/**
 * The lines `text` takes at most `width` wide, each without the spaces at
 * its end. Those hang past the edge, as in a `<textarea>`.
 */
export const wrapText = (
  text: string,
  width: number,
  measure: (text: string) => number,
): ReadonlyArray<string> => {
  const lines: Array<string> = [];
  for (const paragraph of text.split(lineBreak)) {
    let line = "";
    let lineWidth = 0;
    for (const piece of piecesOf(paragraph)) {
      const word = piece.trimEnd();
      if (lineWidth + measure(word) <= width) {
        line += piece;
        lineWidth += measure(piece);
        continue;
      }
      if (line !== "") lines.push(line.trimEnd());
      let rest = piece;
      while (rest.trimEnd() !== "" && measure(rest.trimEnd()) > width) {
        const characters = charactersOf(rest);
        const count = fittingCount(characters, width, measure);
        if (count >= characters.length) break;
        lines.push(characters.slice(0, count).join(""));
        rest = characters.slice(count).join("");
      }
      line = rest;
      lineWidth = measure(rest);
    }
    lines.push(line.trimEnd());
  }
  return lines;
};
