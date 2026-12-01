import { safeLinkUrl } from "./messageLinks.ts";
import { channelToken, hereToken, maxMentionedPeople, personToken } from "./mentionTokens.ts";
import { messageMaxLength } from "./messageText.ts";
import { reactionEmojiOf } from "./reactionEmoji.ts";
import { slackEmojiNames } from "./slackEmojiNames.ts";

/**
 * Slack's message text (its `mrkdwn`) read into Zeke's Markdown subset
 * (the header of `messageMarkdown.ts`), for messages that come from a
 * linked Slack channel. It imports no Effect, so tests and both apps can
 * use it. It never logs: message text is never logged.
 *
 * The message's `text` is read, not its `rich_text` blocks: Slack fills
 * `text` for every message, apps' and old ones' included, and gives it in
 * the same few constructs Zeke has, while the blocks are absent from many
 * messages and would need a second reader for the same result
 * (https://docs.slack.dev/messaging/formatting-message-text).
 *
 * What Slack sends, and what Zeke gets
 * (https://docs.slack.dev/messaging/formatting-message-text):
 *
 * - `*bold*`, `_italic_`, `~strike~`, `` `code` `` and `>` quotes are the
 *   same in both, and are kept as they are. A code block (three
 *   backticks, which Slack also writes on one line) gets its fences on
 *   lines of their own, as Zeke reads them.
 * - The three entities `&amp;`, `&lt;` and `&gt;` become their
 *   characters. A `<` that was typed becomes `\<`, so it can never make a
 *   Zeke mention token, and a `\` before punctuation is doubled, since
 *   Slack shows it while Zeke would read it as an escape.
 * - `<url|label>` becomes `[label](url)`, `<url>` the bare URL, when Zeke
 *   takes the URL (`safeLinkUrl`); otherwise only the label is left.
 * - `<@U…>` becomes `<@userId>` for a Slack person matched to a member
 *   (at most `maxMentionedPeople` people; the rest are names), else
 *   `@` and the person's name, escaped so it can never make a token.
 * - `<#C…|name>` becomes `#name`; `<!channel>` and `<!everyone>` become
 *   `<!channel>`, `<!here>` stays; `<!subteam^…|@name>` becomes `@name`;
 *   a date (`<!date^…|fallback>`) its fallback text.
 * - `:name:` (and `:name::skin-tone-N:`) becomes the emoji, from Slack's
 *   standard names (`slackEmojiNames.ts`). A custom emoji's name stays as
 *   typed: custom emoji are not carried over.
 * - Text past `messageMaxLength` is cut, with `…`.
 *
 * Inside code nothing is read but the entities, and a token shows its
 * label as plain text.
 */

/** Who a Slack user named in a message is, for {@link slackTextToZeke}. */
export type SlackMentioned =
  | { readonly kind: "member"; readonly userId: string }
  | { readonly kind: "name"; readonly name: string };

export interface SlackTextContext {
  /** The person a `<@U…>` names, or `undefined` when Zeke does not know them. */
  readonly person: (slackUserId: string) => SlackMentioned | undefined;
}

/** A Slack id inside a token: letters and digits only. */
const slackIdPattern = /^[A-Z0-9]{2,32}$/;

/** The Slack user ids `<@U…>` names in `text`, each once, in order. */
export const slackUserIdsIn = (text: string): ReadonlyArray<string> => {
  const ids = new Set<string>();
  for (const match of text.matchAll(/<@([A-Z0-9]{2,32})(?:\|[^>]*)?>/g)) {
    const id = match[1];
    if (id !== undefined) {
      ids.add(id);
    }
  }
  return [...ids];
};

const decodeEntities = (text: string) =>
  text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

/** The characters that can start Zeke formatting or a token inside a line. */
const markdownCharacters = /[\\`*_~[\]<>]/g;

/** `text` with every character that could format it made plain: for names and labels. */
const plain = (text: string) => text.replace(markdownCharacters, (character) => `\\${character}`);

const skinTones: Readonly<Record<string, string>> = {
  "skin-tone-2": "\u{1F3FB}",
  "skin-tone-3": "\u{1F3FC}",
  "skin-tone-4": "\u{1F3FD}",
  "skin-tone-5": "\u{1F3FE}",
  "skin-tone-6": "\u{1F3FF}",
};

/** The emoji of a standard Slack name, or `undefined` for a custom or unknown one. */
const emojiOfName = (name: string): string | undefined => {
  if (!Object.hasOwn(slackEmojiNames, name)) {
    return undefined;
  }
  const hexcode = slackEmojiNames[name];
  return hexcode === undefined
    ? undefined
    : String.fromCodePoint(...hexcode.split("-").map((part) => Number.parseInt(part, 16)));
};

/**
 * A Slack emoji name, as `reaction_added` gives it (`thumbsup`,
 * `wave::skin-tone-3`), as one emoji in Zeke's canonical form
 * (`reactionEmojiOf`), or `null` for a custom emoji, an unknown name or
 * a tone the emoji does not take.
 */
export const emojiOfSlackName = (name: string): string | null => {
  const [base, tone, ...rest] = name.split("::");
  if (base === undefined || rest.length > 0) {
    return null;
  }
  const emoji = emojiOfName(base);
  if (emoji === undefined) {
    return null;
  }
  if (tone === undefined) {
    return reactionEmojiOf(emoji);
  }
  const modifier = Object.hasOwn(skinTones, tone) ? skinTones[tone] : undefined;
  if (modifier === undefined) {
    return reactionEmojiOf(emoji);
  }
  // The tone goes after the first character, without its variation selector.
  const [first = "", ...others] = Array.from(emoji.replaceAll("️", ""));
  return reactionEmojiOf(`${first}${modifier}${others.join("")}`) ?? reactionEmojiOf(emoji);
};

/** One `<…>` control sequence's inside, as Slack writes them. */
interface Token {
  readonly target: string;
  readonly label: string | undefined;
}

const tokenOf = (inside: string): Token => {
  const bar = inside.indexOf("|");
  return bar === -1
    ? { target: inside, label: undefined }
    : { target: inside.slice(0, bar), label: inside.slice(bar + 1) };
};

/** A URL as `(url)` can hold it: spaces and parentheses encoded. */
const linkTarget = (url: string) =>
  url.replaceAll(" ", "%20").replaceAll("(", "%28").replaceAll(")", "%29");

/** What a token reads as inside code: its label, or its target, as plain text. */
const tokenInCode = (token: Token) => {
  const label = token.label === undefined ? undefined : decodeEntities(token.label);
  if (token.target.startsWith("@")) {
    return label === undefined ? "@someone" : `@${label.replace(/^@/, "")}`;
  }
  if (token.target.startsWith("#")) {
    return `#${(label ?? "channel").replace(/^#/, "")}`;
  }
  if (token.target.startsWith("!")) {
    return label ?? `@${token.target.slice(1).split("^")[0] ?? ""}`;
  }
  return label ?? decodeEntities(token.target);
};

class Converter {
  private readonly mentioned = new Set<string>();

  constructor(private readonly context: SlackTextContext) {}

  /** A token outside code, as Zeke Markdown. */
  token(token: Token): string {
    const { target } = token;
    const label = token.label === undefined ? undefined : decodeEntities(token.label);
    if (target.startsWith("@")) {
      return this.person(target.slice(1), label);
    }
    if (target.startsWith("#")) {
      const name = label ?? "channel";
      return `#${plain(name.startsWith("#") ? name.slice(1) : name)}`;
    }
    if (target.startsWith("!")) {
      return this.special(target.slice(1), label);
    }
    const url = decodeEntities(target);
    const safe = safeLinkUrl(url);
    if (safe === undefined) {
      return plain(label ?? url);
    }
    if (label === undefined || label === "" || label === url) {
      return linkTarget(url);
    }
    return `[${plain(label)}](${linkTarget(url)})`;
  }

  private person(slackUserId: string, label: string | undefined) {
    const found = slackIdPattern.test(slackUserId) ? this.context.person(slackUserId) : undefined;
    if (found?.kind === "member") {
      if (this.mentioned.has(found.userId) || this.mentioned.size < maxMentionedPeople) {
        this.mentioned.add(found.userId);
        return personToken(found.userId);
      }
    }
    const name = found?.kind === "name" ? found.name : (label ?? "someone");
    return `@${plain(name.startsWith("@") ? name.slice(1) : name)}`;
  }

  private special(command: string, label: string | undefined) {
    const [name = "", ...parts] = command.split("^");
    switch (name) {
      case "channel":
      case "everyone":
        return channelToken;
      case "here":
        return hereToken;
      case "subteam": {
        const shown = label ?? "@group";
        return `@${plain(shown.startsWith("@") ? shown.slice(1) : shown)}`;
      }
      case "date":
        return plain(label ?? parts[1] ?? "");
      default:
        return label === undefined ? "" : plain(label);
    }
  }

  /** Plain text outside code: entities, tokens, emoji names and backslashes. */
  text(text: string): string {
    let out = "";
    let index = 0;
    while (index < text.length) {
      const character = text[index] ?? "";
      if (character === "<") {
        const end = text.indexOf(">", index + 1);
        if (end !== -1) {
          out += this.token(tokenOf(text.slice(index + 1, end)));
          index = end + 1;
          continue;
        }
        out += "\\<";
        index += 1;
        continue;
      }
      if (character === "&") {
        const entity = /^&(amp|lt|gt);/.exec(text.slice(index, index + 5));
        if (entity !== null) {
          out += entity[1] === "lt" ? "\\<" : entity[1] === "gt" ? ">" : "&";
          index += entity[0].length;
          continue;
        }
      }
      if (character === ":") {
        const emoji = /^:([a-z0-9_+'-]{1,64}):(?::(skin-tone-[2-6]):)?/.exec(
          text.slice(index, index + 90),
        );
        if (emoji !== null) {
          const shown = emojiOfSlackName(
            emoji[2] === undefined ? (emoji[1] ?? "") : `${emoji[1] ?? ""}::${emoji[2]}`,
          );
          if (shown !== null) {
            out += shown;
            index += emoji[0].length;
            continue;
          }
        }
      }
      if (character === "\\") {
        const next = text[index + 1];
        out += next !== undefined && /[!-/:-@[-`{-~]/.test(next) ? "\\\\" : "\\";
        index += 1;
        continue;
      }
      out += character;
      index += 1;
    }
    return out;
  }
}

/** Code's inside as plain characters: entities read, tokens as their labels. */
const codeText = (text: string) =>
  text
    .replace(/<([^>]*)>/g, (_, inside: string) => tokenInCode(tokenOf(inside)))
    .replace(/&(amp|lt|gt);/g, (entity) => decodeEntities(entity));

/** `text` cut to `messageMaxLength`, ending with `…` when cut, never inside a surrogate pair. */
const cut = (text: string) => {
  if (text.length <= messageMaxLength) {
    return text;
  }
  let end = messageMaxLength - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return `${text.slice(0, end)}…`;
};

/** Slack's message text as Zeke Markdown (see the top of this file). */
export const slackTextToZeke = (text: string, context: SlackTextContext): string => {
  const converter = new Converter(context);
  let out = "";
  let index = 0;
  while (index < text.length) {
    const fence = text.indexOf("```", index);
    const tick = text.indexOf("`", index);
    if (tick === -1) {
      out += converter.text(text.slice(index));
      break;
    }
    out += converter.text(text.slice(index, tick));
    if (tick === fence) {
      const close = text.indexOf("```", fence + 3);
      if (close === -1) {
        out += "\\`\\`\\`";
        index = fence + 3;
        continue;
      }
      const inside = codeText(text.slice(fence + 3, close))
        .replace(/^\n/, "")
        .replace(/\n$/, "");
      const before = out === "" || out.endsWith("\n") ? "" : "\n";
      const afterText = text.slice(close + 3);
      const after = afterText === "" || afterText.startsWith("\n") ? "" : "\n";
      out += `${before}\`\`\`\n${inside}\n\`\`\`${after}`;
      index = close + 3;
      continue;
    }
    const lineEnd = text.indexOf("\n", tick + 1);
    const close = text.indexOf("`", tick + 1);
    if (close === -1 || (lineEnd !== -1 && close > lineEnd) || close === tick + 1) {
      out += "\\`";
      index = tick + 1;
      continue;
    }
    out += `\`${codeText(text.slice(tick + 1, close))}\``;
    index = close + 1;
  }
  return cut(out);
};
