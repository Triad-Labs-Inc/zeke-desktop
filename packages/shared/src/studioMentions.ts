import { desktopLinkScheme } from "./desktopSignIn.ts";
import { isTokenUserId } from "./mentionTokens.ts";
import {
  readStudioLink,
  studioLinkKinds,
  studioLinkOf,
  studioLinkPaths,
  studioLinkSource,
  type StudioLinkTarget,
} from "./studioLinks.ts";
import { uuidPattern } from "./uuids.ts";

/**
 * A thread, project, Space, document, channel, direct message or person someone
 * named with `@`, as their message holds it:
 * `[@Website refresh](zeke-desktop://studio/threads/<id>)`.
 *
 * An agent names one the same way without the `@`, and a person can paste that.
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
  /** The words of its link: the name, with its `@` when the person picked it from the list. */
  readonly label: string;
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

/** The Markdown link that names `target` in a conversation, or `undefined` for an ID no link can hold. */
export const studioMarkdownLink = (
  target: StudioLinkTarget,
  title: string,
  mark: "@" | "" = "",
): string | undefined => {
  const link = studioLinkOf(target);
  return link === undefined
    ? undefined
    : `[${mark}${studioMentionName(title) || "Untitled"}](${link})`;
};

/** The text of a mention, or `undefined` for an ID no link can hold. */
export const studioMentionText = (target: StudioLinkTarget, title: string): string | undefined =>
  studioMarkdownLink(target, title, "@");

/** An agent may write a title with brackets of its own, one inside the other at most. */
const mentionPattern = new RegExp(
  `\\[((?:[^\\[\\]\\n]|\\[[^\\[\\]\\n]{0,200}\\]){1,200})\\]\\((${studioLinkSource})\\)`,
  "giu",
);

/** Every mention in `text`, in its order. Their IDs are claims: look them up. */
export const studioMentionsIn = (text: string): ReadonlyArray<StudioMention> => {
  // Most texts hold none, and this runs for each message a thread's search reads.
  if (!text.includes("](zeke-desktop")) return [];
  return [...text.matchAll(mentionPattern)].flatMap((match) => {
    const [whole, label, link] = match;
    const target = link === undefined ? undefined : readStudioLink(link);
    return target === undefined || label === undefined
      ? []
      : [
          {
            target,
            label,
            name: label.replace(/^@/u, ""),
            start: match.index,
            end: match.index + whole.length,
          },
        ];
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

const linkStarts = Object.values(desktopLinkScheme).flatMap((scheme) =>
  studioLinkKinds.map((kind) => ({ kind, start: `${scheme}://studio/${studioLinkPaths[kind]}/` })),
);
const someId = "00000000-0000-4000-8000-000000000000";

/** Whether `target` may yet become a Studio link: the start of one, also of none of its letters. */
const startsStudioLink = (target: string): boolean => {
  const given = target.toLowerCase();
  return linkStarts.some(({ kind, start }) => {
    if (!given.startsWith(start)) return start.startsWith(given);
    const id = given.slice(start.length);
    if (kind === "person") return id === "" || isTokenUserId(id);
    return id.length <= someId.length && uuidPattern.test(id + someId.slice(id.length));
  });
};

/** How far back the words of a link are looked for. */
const maxLabelLength = 400;

/**
 * The Studio link that `text` breaks off in, as it does while an agent
 * writes one and for good when it is stopped there: its words, and where it starts.
 */
const cutOffStudioLink = (
  text: string,
): { readonly start: number; readonly label: string } | undefined => {
  const end = text.lastIndexOf("](");
  if (end === -1) return undefined;
  const target = text.slice(end + 2).trimEnd();
  if (!startsStudioLink(target)) return undefined;
  let depth = 1;
  for (let at = end - 1; at >= Math.max(0, end - maxLabelLength); at -= 1) {
    if (text[at] === "\n") return undefined;
    if (text[at] === "]") depth += 1;
    else if (text[at] === "[") depth -= 1;
    if (depth > 0) continue;
    const before = text[at - 1] ?? "";
    // With nothing of the link yet, `list[0](` and `![picture](` look the same.
    const isOther = target === "" && /[\p{L}\p{N}_\])!]/u.test(before);
    return isOther || at + 1 === end ? undefined : { start: at, label: text.slice(at + 1, end) };
  }
  return undefined;
};

/** `text` with a link it breaks off in shown by its words. The text itself is saved as it came. */
export const withoutCutOffStudioLink = (text: string): string => {
  const link = cutOffStudioLink(text);
  return link === undefined ? text : text.slice(0, link.start) + link.label;
};

/** `text` as a person reads it, each link by its words: wherever links are not drawn. */
export const withPlainStudioMentions = (text: string): string =>
  withoutCutOffStudioLink(replaceStudioMentions(text, ({ label }) => label));
