import { countedChannelWordsOf, type NamedPerson } from "./mentions.ts";
import type { TextSelection } from "./textFormatting.ts";

const channelWords = "@channel";
const hereWords = "@here";

/**
 * The box's text and selection with each `@channel` that counts written
 * as `@here` ("Use @here" under the box), for `useTextEdits` to apply as
 * one step of the browser's undo. Only the mentions the box would send as
 * `<!channel>` change (`countedChannelWordsOf`): `@channel` in code, after
 * a backslash or inside a picked name stays as typed. The selection moves
 * with the text before it. `undefined` when there is nothing to change.
 */
export const hereForChannel = (
  current: TextSelection,
  picked: ReadonlyArray<NamedPerson>,
): TextSelection | undefined => {
  const places = countedChannelWordsOf(current.text, picked);
  if (places.length === 0) {
    return undefined;
  }
  const shorter = channelWords.length - hereWords.length;
  const moved = (position: number) => {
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
  let text = "";
  let from = 0;
  for (const at of places) {
    text += current.text.slice(from, at) + hereWords;
    from = at + channelWords.length;
  }
  text += current.text.slice(from);
  return {
    text,
    selectionStart: moved(current.selectionStart),
    selectionEnd: moved(current.selectionEnd),
  };
};
