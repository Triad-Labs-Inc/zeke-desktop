import type { StudioSendPlace } from "./studioWorkspaceSends.ts";

/**
 * A passage of an agent's reply that the person quotes back in Studio, or sends to a channel or
 * direct message themselves. Effect-free, for the window and main alike.
 *
 * A quote is written as Markdown's own (`> `) everywhere, in a draft as in what is sent: an agent
 * reads it as one, and nothing in it ever counts as the person's words (`studioPersonsWords.ts`).
 */

/** The longest passage that is quoted or sent. */
export const studioPassageMaxLength = 8_000;

/**
 * `text` as a Markdown quote, every line of it marked: what is not counts as the person's own words
 * (`studioPersonsWords.ts`, `studioDmGrants.ts`).
 */
export const quotedLines = (text: string): string =>
  text
    // A message box turns each of these into a line of its own.
    .replace(/\r\n?|[\v\f\u0085\u2028\u2029]/gu, "\n")
    .split("\n")
    .map((line) => (line.trim() === "" ? ">" : `> ${line}`))
    .join("\n");

/**
 * `text` with what would mention somebody written out. An agent's words must not notify anyone
 * because a person passed them on, and the person's own here come from a box that picks nobody,
 * where such a token can only be pasted. Backslashes before one are doubled, or they would undo it.
 */
const withoutMentions = (text: string): string =>
  text.replaceAll(/(\\*)<(?=[@!])/gu, (_match, slashes: string) => `${slashes}${slashes}\\<`);

/** What is posted: the person's words, the passage, and whose it is. */
export const passageMessageText = ({
  words,
  passage,
  agent,
}: {
  readonly words: string;
  readonly passage: string;
  readonly agent: string;
}): string =>
  [withoutMentions(words.trim()), quotedLines(withoutMentions(passage)), `_Quoted from ${agent}_`]
    .filter((part) => part !== "")
    .join("\n\n");

/** One that was sent. */
export interface StudioPassageSend {
  /** Also the id the server knows the message by, the same for every try. */
  readonly id: string;
  readonly chatId: string;
  /** The reply it is from. */
  readonly sourceMessageId: string;
  readonly place: Pick<StudioSendPlace, "kind" | "name"> & { readonly channelId: string };
  /** The message in the channel. */
  readonly messageId: string;
  readonly sentAt: string;
}
