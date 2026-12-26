import type { StudioComing } from "./studioReplyBlocks.ts";

/** What the line under a reply says while more of it is on its way, by what is being written. */
const lines: Readonly<Record<StudioComing | "slow", ReadonlyArray<string>>> = {
  start: ["Clearing my throat…", "Okay, so…", "Where do I begin…", "Right, here goes…"],
  paragraph: [
    "Finding the right words…",
    "Hear me out…",
    "Getting to the good part…",
    "Here's the thing…",
  ],
  list: [
    "And another thing…",
    "Point by point…",
    "One more for the list…",
    "Counting on my fingers…",
  ],
  table: [
    "Lining up the columns…",
    "Brace for a table…",
    "Pulling up some chairs…",
    "Rows, meet columns…",
  ],
  code: ["Minding the brackets…", "Speaking computer…", "Dotting the semicolons…", "Beep boop…"],
  slow: [
    "Worth the wait, promise…",
    "Still with me?",
    "Good things take a minute…",
    "Don't go anywhere…",
  ],
};

/** The line of a `turn`; `proseId` starts each stretch of words at another one. */
export const studioLiveLine = (
  proseId: string,
  turn: number,
  coming: StudioComing | "slow",
): string => {
  let at = turn;
  for (const character of proseId) {
    at += character.charCodeAt(0);
  }
  const choices = lines[coming];
  return choices[at % choices.length] ?? "";
};
