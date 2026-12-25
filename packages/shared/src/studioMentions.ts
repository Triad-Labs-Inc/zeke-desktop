import { desktopLinkScheme } from "./desktopSignIn.ts";
import { readStudioLink, studioLinkOf, type StudioLinkTarget } from "./studioLinks.ts";
import { uuidPattern } from "./uuids.ts";

/**
 * A Studio thread or project the person named with `@`, as their message holds
 * it: `[@Website refresh](zeke-desktop://studio/threads/<id>)`.
 *
 * It is ordinary text, so drafts, queued messages, retries and every agent carry
 * it without knowing about it. The link says which one it is. The name in it is
 * only what it was called then: whoever shows a mention looks the ID up and
 * shows today's title, and whoever acts on one checks the ID in the account and
 * workspace they are in.
 */

export interface StudioMention {
  readonly target: StudioLinkTarget;
  /** What it was called when it was named, without the `@`. */
  readonly name: string;
  /** Where it is in the text. */
  readonly start: number;
  readonly end: number;
}

const maxNameLength = 100;

const nameCharacters: Readonly<Record<string, string>> = {
  "[": "(",
  "]": ")",
  "<": "‹",
  ">": "›",
  "\\": "/",
  "`": "'",
  "@": "",
};

/**
 * A title as a mention writes it: one line, without what would end the link or
 * mean something else to a message box, or to whoever reads the text.
 */
export const studioMentionName = (title: string): string => {
  const name = title
    .replace(/[[\]<>\\`@]/gu, (character) => nameCharacters[character] ?? "")
    .replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const letters = Array.from(name);
  return letters.length <= maxNameLength
    ? name.toWellFormed()
    : `${letters
        .slice(0, maxNameLength - 1)
        .join("")
        .trimEnd()
        .toWellFormed()}…`;
};

/** The text of a mention, or `undefined` for an ID no link can hold. */
export const studioMentionText = (target: StudioLinkTarget, title: string): string | undefined => {
  const link = studioLinkOf(target);
  const name = studioMentionName(title);
  return link === undefined ? undefined : `[@${name === "" ? "Untitled" : name}](${link})`;
};

const schemes = Object.values(desktopLinkScheme).join("|");
const uuid = uuidPattern.source.slice(1, -1);
const mentionPattern = new RegExp(
  `\\[@([^\\[\\]\\n]{1,200})\\]\\(((?:${schemes})://studio/(?:threads|projects)/${uuid})\\)`,
  "giu",
);

/** Every mention in `text`, in its order. Their IDs are claims: look them up. */
export const studioMentionsIn = (text: string): ReadonlyArray<StudioMention> => {
  // Most texts hold none, and this runs for each message a thread's search reads.
  if (!text.includes("](zeke-desktop")) return [];
  return [...text.matchAll(mentionPattern)].flatMap((match) => {
    const [whole, name, link] = match;
    const target = link === undefined ? undefined : readStudioLink(link);
    return target === undefined || name === undefined
      ? []
      : [{ target, name, start: match.index, end: match.index + whole.length }];
  });
};

/** `text` with each mention as `replace` writes it. */
export const replaceStudioMentions = (
  text: string,
  replace: (mention: StudioMention) => string,
): string => {
  let result = "";
  let from = 0;
  for (const mention of studioMentionsIn(text)) {
    result += text.slice(from, mention.start) + replace(mention);
    from = mention.end;
  }
  return result + text.slice(from);
};

/** `text` as a person reads it, `@Website refresh` for each mention: for titles, previews and search. */
export const withPlainStudioMentions = (text: string): string =>
  replaceStudioMentions(text, ({ name }) => `@${name}`);
