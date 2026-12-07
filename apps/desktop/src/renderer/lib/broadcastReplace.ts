import { countedChannelWordsOf, draftMentionsOf, type NamedPerson } from "./mentions.ts";
import type { TextSelection } from "./textFormatting.ts";

const channelWords = "@channel";
const hereWords = "@here";
const shorter = channelWords.length - hereWords.length;

/** Where `position` in the original text lands after each `@channel` in `places` becomes `@here`. */
const movedPosition = (places: ReadonlyArray<number>, position: number): number => {
  let shift = 0;
  for (const at of places) {
    if (at + channelWords.length <= position) {
      shift += shorter;
    } else if (at < position) {
      // Inside the words: no further than the end of the `@here` written there.
      shift += Math.max(0, position - (at + hereWords.length));
    }
  }
  return position - shift;
};

/**
 * Rewrites each `@channel` that counts in `text` as `@here`, returning the
 * new text and the replaced starts. Returns `undefined` when nothing counts,
 * or when any replacement would collide with a picked person's name (for
 * example a picked `here team` swallowing `@here team`, or a picked `here`
 * jumping to an earlier `@here`); refusing the whole swap keeps the button
 * hidden rather than doing a partial rewrite.
 */
const rewriteChannelAsHere = (
  text: string,
  picked: ReadonlyArray<NamedPerson>,
): { readonly text: string; readonly places: ReadonlyArray<number> } | undefined => {
  const places = countedChannelWordsOf(text, picked);
  if (places.length === 0) {
    return undefined;
  }
  let nextText = "";
  let from = 0;
  for (const at of places) {
    nextText += text.slice(from, at) + hereWords;
    from = at + channelWords.length;
  }
  nextText += text.slice(from);
  if (picked.length > 0) {
    const beforeChips = draftMentionsOf(text, picked, true).chips;
    const afterChips = draftMentionsOf(nextText, picked, true).chips;
    const sameChips =
      afterChips.length === beforeChips.length &&
      afterChips.every(
        (chip, index) =>
          chip.userId === beforeChips[index]!.userId &&
          chip.start === movedPosition(places, beforeChips[index]!.start),
      );
    if (!sameChips) {
      return undefined;
    }
  }
  return { text: nextText, places };
};

/**
 * `text` with each `@channel` that counts written as `@here`, or `undefined`
 * when there is nothing to change or a replacement would collide with a
 * picked person's name.
 */
export const hereTextFor = (text: string, picked: ReadonlyArray<NamedPerson>): string | undefined =>
  rewriteChannelAsHere(text, picked)?.text;

/**
 * The box's text and selection with each `@channel` that counts written
 * as `@here` ("Use @here" under the box), for `useTextEdits` to apply as
 * one step of the browser's undo. Only the mentions the box would send as
 * `<!channel>` change (`countedChannelWordsOf`): `@channel` in code, after
 * a backslash or inside a picked name stays as typed. The selection moves
 * with the text before it. `undefined` when there is nothing to change, or
 * when writing `@here` would collide with a picked person's name.
 */
export const hereForChannel = (
  current: TextSelection,
  picked: ReadonlyArray<NamedPerson>,
): TextSelection | undefined => {
  const rewritten = rewriteChannelAsHere(current.text, picked);
  if (rewritten === undefined) {
    return undefined;
  }
  return {
    text: rewritten.text,
    selectionStart: movedPosition(rewritten.places, current.selectionStart),
    selectionEnd: movedPosition(rewritten.places, current.selectionEnd),
  };
};
