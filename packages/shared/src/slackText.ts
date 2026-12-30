import {
  type MentionClaims,
  mentionClaimsOf,
  plainMessageText,
  plainWords,
} from "./mentionClaims.ts";
import { blocksWithSpacing, type MessageBlock, type MessageInline } from "./messageMarkdown.ts";
import { safeLinkUrl } from "./messageLinks.ts";
import { channelToken, hereToken, maxMentionedPeople, personToken } from "./mentionTokens.ts";
import { messageMaxLength } from "./messageText.ts";
import { slackAgentLine } from "./sentByAgent.ts";
import { customReactionOf } from "./customEmojiNames.ts";
import { reactionEmojiOf } from "./reactionEmoji.ts";
import { slackEmojiNames } from "./slackEmojiNames.ts";
import { uuidPattern } from "./uuids.ts";

/**
 * Slack's message text (its `mrkdwn`) read into Zeke's Markdown subset
 * (the header of `messageMarkdown.ts`), for messages that come from a
 * linked Slack channel. It imports no Effect, so tests and both apps can
 * use it. It never logs: message text is never logged.
 *
 * Normal human messages pass `message.text` directly (skipping the mirroring
 * `rich_text` block), while Block Kit messages and non-unfurl attachments are
 * extracted to Slack `mrkdwn` first (`apps/server/src/slack/slackMessageBody.ts`)
 * so every inbound surface goes through this single converter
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
 *   Slack shows it while Zeke would read it as an escape (a bare URL ends
 *   before such an escape: `readBareUrl` in `messageMarkdown.ts`).
 * - `<url|label>` becomes `[label](url)`, `<url>` the bare URL, when Zeke
 *   takes the URL (`safeLinkUrl`), written as `safeLinkUrl` normalised it
 *   (`<` and `>` percent-encoded, so a crafted address holds no token);
 *   otherwise only the label is left.
 * - `<@U…>` becomes `<@userId>` for a Slack person matched to a member,
 *   `<@slackPersonId>` (their `slack_people` id, a UUID) for a Slack
 *   person Zeke knows but matched to nobody (at most `maxMentionedPeople`
 *   people of both kinds; the rest are names), else `@` and the person's
 *   name, escaped so it can never make a token. A Slack person's token
 *   counts for nobody: the Slack writer stores it apart from the members
 *   (`slackPeople` of `messages.mentions`), and the window draws it as a
 *   chip with the Slack mark.
 * - `<#C…|name>` becomes `#name`; `<!channel>` and `<!everyone>` become
 *   `<!channel>`, `<!here>` stays; `<!subteam^…|@name>` becomes `@name`;
 *   a date (`<!date^…|fallback>`) its fallback text.
 * - `:name:` (and `:name::skin-tone-N:`) becomes the emoji, from Slack's
 *   standard names (`slackEmojiNames.ts`). A custom emoji's name stays as
 *   typed, `:name:`: the window shows the workspace's custom emoji of that
 *   name (`customEmojiNames.ts`), or the name itself when there is none.
 * - Text that would be longer than `messageMaxLength` is cut, with `…`:
 *   Slack's text is cut and converted again, never the converted text, so
 *   a cut can never leave a code span open around a decoded `<`.
 *
 * Inside code nothing is read but the entities, and a token shows its
 * label as plain text.
 *
 * Slack's text is hostile: a person can type `&lt;!channel&gt;`. So the
 * result is checked last (`mentionClaimsOf`): it may claim only the
 * members this converter wrote tokens for, and `<!channel>` or `<!here>`
 * only when Slack's own text had them. A result that claims more (which
 * no known text does: `test/slackText.test.ts` fuzzes it) is converted
 * again with code read as plain text, and failing that, every `<` is
 * written as `‹`.
 */

/** Who a Slack user named in a message is, for {@link slackTextToZeke}. */
export type SlackMentioned =
  | { readonly kind: "member"; readonly userId: string }
  /**
   * Someone Zeke knows only in Slack: `id` is their `slack_people` id,
   * written as a token when it is a UUID, else (as for `name`) by name.
   */
  | { readonly kind: "slack-person"; readonly id: string; readonly name: string }
  | { readonly kind: "name"; readonly name: string };

export interface SlackTextContext {
  /** The person a `<@U…>` names, or `undefined` when Zeke does not know them. */
  readonly person: (slackUserId: string) => SlackMentioned | undefined;
}

/** A Slack id inside a token: letters and digits only. */
export const slackIdPattern = /^[A-Z0-9]{2,32}$/;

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

/** Decodes Slack's three mrkdwn entities (`&lt;`, `&gt;`, `&amp;`). */
export const decodeSlackEntities = (text: string) =>
  text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

const decodeEntities = decodeSlackEntities;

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
  const [first = "", ...others] = Array.from(emoji.replaceAll("\uFE0F", ""));
  return reactionEmojiOf(`${first}${modifier}${others.join("")}`) ?? reactionEmojiOf(emoji);
};

/**
 * A Slack reaction's name as Zeke keeps it: the standard emoji
 * ({@link emojiOfSlackName}), else a custom emoji by its name, `:name:`
 * (`customReactionOf`), whether or not the workspace has imported it, so
 * it counts with Zeke's presses of the same name and shows as the emoji
 * once imported; `null` for a name Zeke cannot keep (too long, other
 * characters, or a custom emoji with a skin tone).
 */
export const reactionOfSlackName = (name: string): string | null =>
  emojiOfSlackName(name) ?? (name.includes("::") ? null : customReactionOf(`:${name}:`));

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

const entityAt = /&(?:amp|lt|gt);/y;
const emojiAt = /:([a-z0-9_+'-]{1,64}):(?::(skin-tone-[2-6]):)?/y;
const asciiPunct = /[!-/:-@[-`{-~]/;

class Converter {
  private readonly mentioned = new Set<string>();
  private wroteChannel = false;
  private wroteHere = false;

  constructor(private readonly context: SlackTextContext) {}

  /**
   * What the tokens this converter wrote claim: the most its result may
   * claim. Its people are members and Slack people alike.
   */
  written(): MentionClaims {
    return { userIds: [...this.mentioned], channel: this.wroteChannel, here: this.wroteHere };
  }

  /** A token outside code, as Zeke Markdown. */
  token(token: Token): string {
    const { target } = token;
    const label = token.label === undefined ? undefined : decodeEntities(token.label);
    if (target.startsWith("@")) {
      return this.person(target.slice(1), label);
    }
    if (target.startsWith("#")) {
      const name = label ?? "channel";
      return `#${plainWords(name.startsWith("#") ? name.slice(1) : name)}`;
    }
    if (target.startsWith("!")) {
      return this.special(target.slice(1), label);
    }
    const url = decodeEntities(target);
    const safe = safeLinkUrl(url);
    if (safe === undefined) {
      return plainWords(label ?? url);
    }
    if (label === undefined || label === "" || label === url) {
      return linkTarget(safe);
    }
    return `[${plainWords(label)}](${linkTarget(safe)})`;
  }

  private person(slackUserId: string, label: string | undefined) {
    const found = slackIdPattern.test(slackUserId) ? this.context.person(slackUserId) : undefined;
    const tokenId =
      found?.kind === "member"
        ? found.userId
        : found?.kind === "slack-person" && uuidPattern.test(found.id)
          ? found.id
          : undefined;
    if (tokenId !== undefined) {
      if (this.mentioned.has(tokenId) || this.mentioned.size < maxMentionedPeople) {
        this.mentioned.add(tokenId);
        return personToken(tokenId);
      }
    }
    const name = found !== undefined && found.kind !== "member" ? found.name : (label ?? "someone");
    return `@${plainWords(name.startsWith("@") ? name.slice(1) : name)}`;
  }

  private special(command: string, label: string | undefined) {
    const [name = "", ...parts] = command.split("^");
    switch (name) {
      case "channel":
      case "everyone":
        this.wroteChannel = true;
        return channelToken;
      case "here":
        this.wroteHere = true;
        return hereToken;
      case "subteam": {
        const shown = label ?? "@group";
        return `@${plainWords(shown.startsWith("@") ? shown.slice(1) : shown)}`;
      }
      case "date":
        return plainWords(label ?? parts[1] ?? "");
      default:
        return label === undefined ? "" : plainWords(label);
    }
  }

  /**
   * Plain text outside code: entities, tokens, emoji names and
   * backslashes. `next` is the character that follows `text` in the
   * message (a backtick, when code starts there), so a backslash at the
   * very end is doubled when it would escape it.
   */
  text(text: string, next?: string): string {
    let out = "";
    let plainStart = 0;
    let index = 0;
    // Cached position of the next `>` so unclosed `<` runs stay O(N).
    let nextCloseAngle = -2;
    while (index < text.length) {
      const character = text[index] ?? "";
      if (character === "<") {
        if (nextCloseAngle === -2 || (nextCloseAngle !== -1 && nextCloseAngle <= index)) {
          nextCloseAngle = text.indexOf(">", index + 1);
        }
        if (plainStart < index) {
          out += text.slice(plainStart, index);
        }
        if (nextCloseAngle !== -1) {
          out += this.token(tokenOf(text.slice(index + 1, nextCloseAngle)));
          index = nextCloseAngle + 1;
          plainStart = index;
          continue;
        }
        out += "\\<";
        index += 1;
        plainStart = index;
        continue;
      }
      if (character === "&") {
        entityAt.lastIndex = index;
        const entity = entityAt.exec(text);
        if (entity !== null) {
          if (plainStart < index) {
            out += text.slice(plainStart, index);
          }
          out += entity[0] === "&lt;" ? "\\<" : entity[0] === "&gt;" ? ">" : "&";
          index += entity[0].length;
          plainStart = index;
          continue;
        }
      }
      if (character === ":") {
        emojiAt.lastIndex = index;
        const emoji = emojiAt.exec(text);
        if (emoji !== null) {
          const shown = emojiOfSlackName(
            emoji[2] === undefined ? (emoji[1] ?? "") : `${emoji[1] ?? ""}::${emoji[2]}`,
          );
          if (shown !== null) {
            if (plainStart < index) {
              out += text.slice(plainStart, index);
            }
            out += shown;
            index += emoji[0].length;
            plainStart = index;
            continue;
          }
        }
      }
      if (character === "`") {
        // Only the plain reading hands text with a backtick here.
        if (plainStart < index) {
          out += text.slice(plainStart, index);
        }
        out += "\\`";
        index += 1;
        plainStart = index;
        continue;
      }
      if (character === "\\") {
        const after = index + 1 < text.length ? text[index + 1] : next;
        if (after !== undefined && asciiPunct.test(after)) {
          if (plainStart < index) {
            out += text.slice(plainStart, index);
          }
          out += "\\\\";
          index += 1;
          plainStart = index;
          continue;
        }
      }
      index += 1;
    }
    if (plainStart === 0) {
      return text;
    }
    if (plainStart < text.length) {
      out += text.slice(plainStart);
    }
    return out;
  }
}

/** Code's inside as plain characters: entities read, tokens as their labels. */
const codeText = (text: string) =>
  text
    .replace(/<([^>]*)>/g, (_, inside: string) => tokenInCode(tokenOf(inside)))
    .replace(/&(amp|lt|gt);/g, (entity) => decodeEntities(entity));

/** How code is read: kept as code, or (the stricter fallback) as plain text. */
type CodeReading = "code" | "plain";

/** Slack's text as Zeke Markdown, uncut, with what its tokens claim. */
const convertWhole = (
  text: string,
  context: SlackTextContext,
  reading: CodeReading,
): { readonly text: string; readonly written: MentionClaims } => {
  const converter = new Converter(context);
  if (reading === "plain") {
    // Every backtick is typed text, so nothing decoded is ever left in code.
    return { text: converter.text(text), written: converter.written() };
  }
  let out = "";
  let index = 0;
  // Monotonic lookahead positions so unclosed fences/backticks stay O(N).
  let nextFence = -2;
  let nextTick = -2;
  let nextLineEnd = -2;
  while (index < text.length) {
    if (nextTick === -2 || (nextTick !== -1 && nextTick < index)) {
      nextTick = text.indexOf("`", index);
    }
    if (nextTick === -1) {
      out += converter.text(text.slice(index));
      break;
    }
    if (nextFence === -2 || (nextFence !== -1 && nextFence < index)) {
      nextFence = text.indexOf("```", index);
    }
    const tick = nextTick;
    const fence = nextFence;
    out += converter.text(text.slice(index, tick), "`");
    if (tick === fence) {
      const close = text.indexOf("```", fence + 3);
      if (close === -1) {
        nextFence = -1;
        out += "\\`\\`\\`";
        index = fence + 3;
        continue;
      }
      const inside = codeText(text.slice(fence + 3, close))
        .replace(/^\n/, "")
        .replace(/\n$/, "");
      const before = out === "" || out.endsWith("\n") ? "" : "\n";
      const after = close + 3 < text.length && text[close + 3] !== "\n" ? "\n" : "";
      out += `${before}\`\`\`\n${inside}\n\`\`\`${after}`;
      index = close + 3;
      continue;
    }
    if (nextLineEnd === -2 || (nextLineEnd !== -1 && nextLineEnd <= tick)) {
      nextLineEnd = text.indexOf("\n", tick + 1);
    }
    const lineEnd = nextLineEnd;
    const close = text.indexOf("`", tick + 1);
    if (close === -1) {
      nextTick = -1;
      out += "\\`";
      index = tick + 1;
      continue;
    }
    if ((lineEnd !== -1 && close > lineEnd) || close === tick + 1) {
      nextTick = close;
      out += "\\`";
      index = tick + 1;
      continue;
    }
    out += `\`${codeText(text.slice(tick + 1, close))}\``;
    index = close + 1;
  }
  return { text: out, written: converter.written() };
};

/** Where `text` may be cut at `end` or before, never inside a surrogate pair. */
const cutPoint = (text: string, end: number) => {
  const last = text.charCodeAt(end - 1);
  return last >= 0xd800 && last <= 0xdbff ? end - 1 : end;
};

/**
 * Slack's text converted within `messageMaxLength`: whole when it fits,
 * else the longest start of Slack's text whose conversion fits with `…`.
 * Slack's text is cut, not the result, so the converter reads whatever
 * the cut leaves (an unclosed fence, half a token) as typed text.
 */
const convertWithin = (text: string, context: SlackTextContext, reading: CodeReading) => {
  const whole = convertWhole(text, context, reading);
  if (whole.text.length <= messageMaxLength) {
    return whole;
  }
  // The longest start that fits lies in [low, high).
  let low = 0;
  let high = text.length;
  let best = { text: "", written: new Converter(context).written() };
  while (low < high) {
    const middle = cutPoint(text, Math.ceil((low + high) / 2));
    if (middle <= low) {
      break;
    }
    const converted = convertWhole(text.slice(0, middle), context, reading);
    if (converted.text.length + 1 <= messageMaxLength) {
      best = converted;
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return { text: `${best.text}…`, written: best.written };
};

/** Whether `text` claims nothing beyond `written`. */
const claimsAtMost = (text: string, written: MentionClaims) => {
  const claims = mentionClaimsOf(text);
  const allowed = new Set(written.userIds);
  return (
    claims.userIds.every((userId) => allowed.has(userId)) &&
    (!claims.channel || written.channel) &&
    (!claims.here || written.here)
  );
};

/**
 * {@link slackTextToZeke} with which reading gave the result: `code` for
 * the usual one, `plain` or `no-tokens` for the fallbacks. Tests use it to
 * prove the usual reading holds for every text they try.
 */
export const convertSlackText = (
  text: string,
  context: SlackTextContext,
): { readonly text: string; readonly reading: CodeReading | "no-tokens" } => {
  // Zeke reads `\r` and `\r\n` as a line break; reading them alike keeps
  // this converter's lines (and so its code spans) the parser's.
  const source = text.replace(/\r\n?/g, "\n");
  for (const reading of ["code", "plain"] as const) {
    const converted = convertWithin(source, context, reading);
    if (claimsAtMost(converted.text, converted.written)) {
      return { text: converted.text, reading };
    }
  }
  return {
    text: convertWithin(source, context, "plain").text.replaceAll("<", "‹"),
    reading: "no-tokens",
  };
};

/** Slack's message text as Zeke Markdown (see the top of this file). */
export const slackTextToZeke = (text: string, context: SlackTextContext): string =>
  convertSlackText(text, context).text;

export { slackTextMaxLength } from "./slackChannelLimits.ts";

/** Who a member named in a Zeke message is in Slack, for {@link zekeTextToSlack}. */
export type ZekeMentioned =
  /**
   * The Slack person matched to the member: written as Slack's mention of
   * them, and by `name` where Slack draws no mention (a link's label).
   */
  | { readonly kind: "slack"; readonly slackUserId: string; readonly name: string }
  /** Someone with no Slack person: written as their plain name. */
  | { readonly kind: "name"; readonly name: string };

export interface ZekeTextContext {
  /**
   * The member a `<@userId>` names, or the Slack person a `<@slackPersonId>`
   * of a message from Slack names (as `slack`, by their own Slack id, never
   * Zeke's), or `undefined` when Zeke does not know them.
   */
  readonly person: (userId: string) => ZekeMentioned | undefined;
  /**
   * `false` for a plain thread reply: `@channel` and `@here` are written
   * as plain text, never Slack's broadcast, since such a reply notifies
   * nobody in Zeke either. Missing or `true` writes Slack's.
   */
  readonly broadcast?: boolean;
}

/** A Slack user id, as Slack's mention token may hold it. */
const slackUserIdShape = /^[UW][A-Z0-9]{2,31}$/;

/** `text` with Slack's three entities, the only escaping mrkdwn has. */
export const escapeForSlack = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** A URL as Slack's `<url|label>` holds it: escaped, and no `|` to end it early. */
export const slackLinkTarget = (url: string) => escapeForSlack(url).replaceAll("|", "%7C");

/** Writes Zeke's tree as Slack mrkdwn, recording every `<…>` token it writes. */
class ZekeConverter {
  /** Every Slack token written, as its full text (`<@U…>`, `<!here>`, `<https://…>`). */
  readonly tokens: Array<string> = [];

  constructor(private readonly context: ZekeTextContext) {}

  private token(text: string) {
    this.tokens.push(text);
    return text;
  }

  /** A person's mention: Slack's token for a matched person, else the name as plain text. */
  private person(userId: string) {
    const found = this.context.person(userId);
    if (found?.kind === "slack" && slackUserIdShape.test(found.slackUserId)) {
      return this.token(`<@${found.slackUserId}>`);
    }
    return `@${escapeForSlack(found?.name ?? "someone")}`;
  }

  /** A link's label: its pieces as plain text (Slack draws no formatting there). */
  private label(pieces: ReadonlyArray<MessageInline>): string {
    let written = "";
    for (const piece of pieces) {
      switch (piece.kind) {
        case "text":
          written += piece.text;
          break;
        case "code":
          written += piece.code;
          break;
        case "mention": {
          const mention = piece.mention;
          if (mention.kind === "person") {
            written += `@${this.context.person(mention.userId)?.name ?? "someone"}`;
          } else {
            written += mention.kind === "channel" ? "@channel" : "@here";
          }
          break;
        }
        default:
          written += this.label(piece.children);
      }
    }
    return written;
  }

  inlines(pieces: ReadonlyArray<MessageInline>): string {
    let written = "";
    for (const piece of pieces) {
      switch (piece.kind) {
        case "text":
          written += escapeForSlack(piece.text);
          break;
        case "code":
          // Slack's code is one backtick each side, on one line: anything
          // else stays plain text.
          written +=
            piece.code.includes("`") || piece.code.includes("\n")
              ? escapeForSlack(piece.code)
              : `\`${escapeForSlack(piece.code)}\``;
          break;
        case "bold":
        case "italic":
        case "strike": {
          const inner = this.inlines(piece.children);
          const marker = piece.kind === "bold" ? "*" : piece.kind === "italic" ? "_" : "~";
          written += inner === "" ? "" : `${marker}${inner}${marker}`;
          break;
        }
        case "link": {
          const label = this.label(piece.children);
          if (piece.bare === "domain") {
            // A bare domain (`zeke.so`) goes as the text typed, as Zeke's
            // text holds it: Slack's own reading decides whether it links.
            written += escapeForSlack(label);
            break;
          }
          written +=
            label === "" || label === piece.url
              ? this.token(`<${slackLinkTarget(piece.url)}>`)
              : this.token(`<${slackLinkTarget(piece.url)}|${escapeForSlack(label)}>`);
          break;
        }
        case "mention": {
          const mention = piece.mention;
          const asText = mention.kind === "channel" ? "@channel" : "@here";
          written +=
            mention.kind === "person"
              ? this.person(mention.userId)
              : this.context.broadcast === false
                ? asText
                : this.token(mention.kind === "channel" ? "<!channel>" : "<!here>");
          break;
        }
      }
    }
    return written;
  }

  block(block: MessageBlock): string {
    switch (block.kind) {
      case "code-block":
        // A fence inside would end Slack's block early.
        return `\`\`\`\n${escapeForSlack(block.code).replaceAll("```", "``\u200b`")}\n\`\`\``;
      case "list":
        return block.items
          .map((item, index) =>
            block.ordered
              ? `${block.start + index}. ${this.inlines(item)}`
              : `• ${this.inlines(item)}`,
          )
          .join("\n");
      case "quote":
        return this.inlines(block.children)
          .split("\n")
          .map((line) => `> ${line}`)
          .join("\n");
      default:
        return this.inlines(block.children);
    }
  }
}

/** Every `<…>` sequence of a Slack text, as written. */
const slackTokensIn = (text: string) => Array.from(text.matchAll(/<[^<>]*>/g), (match) => match[0]);

/**
 * A Zeke message's text (its Markdown, the header of `messageMarkdown.ts`)
 * as Slack mrkdwn, for posting it as its author: what the window shows is
 * what Slack shows, as far as mrkdwn can say it.
 *
 * - It reads the text with Zeke's own parser (`parseMessage`), so a mention
 *   counts exactly where Zeke counts one: never in code, after a
 *   backslash, or in a refused link.
 * - Plain text, code and every name are escaped with Slack's three
 *   entities (`&amp;`, `&lt;`, `&gt;`,
 *   https://docs.slack.dev/messaging/formatting-message-text), so a typed
 *   `<!channel>` or `<@U…>` reaches Slack as text, never a mention. The
 *   only `<…>` tokens written are the converter's own: a mention Zeke
 *   counts (`<@U…>` for a member matched to a Slack person, `<!channel>`,
 *   `<!here>`; anyone else is their plain name) and a link Zeke takes
 *   (`<url>`, `<url|label>`), but a bare domain (`zeke.so`), which goes
 *   as the escaped text typed, so a post reads back as it was written.
 *   The result is checked last: any other `<…>` (which no known text
 *   makes: `test/slackText.test.ts` fuzzes it) gives the whole text as
 *   escaped plain text instead.
 * - `*bold*`, `_italic_`, `~strike~`, `` `code` ``, code blocks and `>`
 *   quotes are Slack's own; a list is written with `•` or its numbers,
 *   since mrkdwn has none. Emoji stay Unicode, which Slack takes.
 * - mrkdwn has no escape for `*`, `_` or `~`: a marker Zeke shows as typed
 *   (`\*not bold\*`) may format in Slack.
 *
 * The result may be longer than {@link slackTextMaxLength}: the caller
 * checks. It is posted with `parse=none` and `link_names=false`, so Slack
 * links nothing on its own.
 */
export const zekeTextToSlack = (text: string, context: ZekeTextContext): string =>
  convertZekeText(text, context).text;

/**
 * `slackText` (Slack's text, as {@link zekeTextToSlack} wrote it) with
 * every `@channel`, `@here` and `@everyone` not inside a word written
 * with a full-width at sign (`＠channel`), which Slack never reads as a
 * broadcast, wherever the text goes (a post with `parse=none`, or a file
 * share's `initial_comment`, which takes no such setting). For the Zeke
 * Sync bot's posts and edits, so a member with no Slack account never
 * pings a Slack channel through the bot. An address such as
 * `ada@here.example` is left as it is.
 */
export const quietSlackBroadcasts = (slackText: string): string =>
  slackText.replace(/(^|[^\p{L}\p{N}_])@(channel|here|everyone)(?![\p{L}\p{N}_])/giu, "$1\uff20$2");

/**
 * A stand-in Slack user for {@link slackLengthOf}: as long as a real id
 * (Slack's are 9 to 11 characters today), so a mention counts about as it
 * will in Slack.
 */
const lengthStandInSlackUser = "U0000000000";

/**
 * How long `text` is once written as Slack's text ({@link zekeTextToSlack}),
 * with every mentioned member counted as a Slack mention: names are not
 * read. Slack's entities (`&amp;`, `&lt;`, `&gt;`) are what lengthen a
 * pasted text. The server refuses a message or an edit in a channel synced
 * with Slack past {@link slackTextMaxLength} by it, and the window's box
 * counts the same; a member with no Slack person, written by name when the
 * job runs, can still lengthen it, which the consumer checks again. The
 * line that names the agent that sent it (`sentByAgent`) counts too.
 */
export const slackLengthOf = (text: string, sentByAgent: string | null = null) =>
  withAgentLineForSlack(
    zekeTextToSlack(text, {
      person: () => ({ kind: "slack", slackUserId: lengthStandInSlackUser, name: "" }),
    }),
    sentByAgent,
  ).length;

/**
 * `slackText` (as {@link zekeTextToSlack} wrote it) with the line below it that names the agent
 * that sent the message as its author, or as it is when they sent it themselves. The name never
 * notifies anyone, whoever posts it: a file share's comment takes no `parse=none`.
 */
export const withAgentLineForSlack = (slackText: string, sentByAgent: string | null): string => {
  if (sentByAgent === null) return slackText;
  const line = quietSlackBroadcasts(escapeForSlack(slackAgentLine(sentByAgent)));
  return slackText.trim() === "" ? line : `${slackText}\n${line}`;
};

/**
 * `text`, read back from Slack ({@link slackTextToZeke}), without the line
 * {@link withAgentLineForSlack} put below it: as that line reads after the same way there and
 * back, or as it is written in Zeke.
 */
export const withoutSlackAgentLine = (text: string, agent: string): string => {
  const end = text.trimEnd();
  const readBack = slackTextToZeke(withAgentLineForSlack("", agent), { person: () => undefined });
  for (const line of [readBack, slackAgentLine(agent)]) {
    if (end === line) return "";
    if (end.endsWith(`\n${line}`)) return end.slice(0, -line.length - 1);
  }
  return text;
};

/**
 * {@link zekeTextToSlack} with whether its fallback gave the result: the
 * whole text escaped as plain text, for a result that held a token the
 * converter did not write. Tests prove no text they try ever needs it.
 */
export const convertZekeText = (
  text: string,
  context: ZekeTextContext,
): { readonly text: string; readonly fallback: boolean } => {
  const converter = new ZekeConverter(context);
  const written = blocksWithSpacing(text)
    .map(({ block, afterBlankLine }) => (afterBlankLine ? "\n" : "") + converter.block(block))
    .join("\n");
  const allowed = new Set(converter.tokens);
  const found = slackTokensIn(written);
  if (found.length <= converter.tokens.length && found.every((token) => allowed.has(token))) {
    return { text: written, fallback: false };
  }
  // No known text gets here: everything escaped, so nothing is a token.
  return { text: escapeForSlack(plainMessageText(text, () => undefined)), fallback: true };
};

/** An emoji's code points in hex, joined by `-`, without variation selectors: as `slackEmojiNames` keys them. */
const emojiCodesOf = (emoji: string) =>
  Array.from(emoji.replaceAll("\uFE0F", "").replaceAll("\uFE0E", ""), (character) =>
    (character.codePointAt(0) ?? 0).toString(16).toUpperCase(),
  ).join("-");

let slackNamesByCodes: ReadonlyMap<string, string> | undefined;

/** Each emoji's first standard Slack name, built once on first use. */
const slackNamesByCodesOf = () => {
  if (slackNamesByCodes === undefined) {
    const byCodes = new Map<string, string>();
    for (const [name, hexcode] of Object.entries(slackEmojiNames)) {
      if (!byCodes.has(hexcode)) {
        byCodes.set(hexcode, name);
      }
    }
    slackNamesByCodes = byCodes;
  }
  return slackNamesByCodes;
};

/**
 * The standard Slack name of an emoji in Zeke's form, as `reactions.add`
 * and `reactions.remove` take it (`thumbsup`, `wave::skin-tone-3`,
 * https://docs.slack.dev/reference/methods/reactions.add), or `null` for
 * an emoji Slack has no standard name for (newer than its list): the
 * reverse of {@link emojiOfSlackName}.
 */
export const slackNameOfEmoji = (emoji: string): string | null => {
  const byCodes = slackNamesByCodesOf();
  const direct = byCodes.get(emojiCodesOf(emoji));
  if (direct !== undefined) {
    return direct;
  }
  for (const [tone, modifier] of Object.entries(skinTones)) {
    if (emoji.includes(modifier)) {
      const base = byCodes.get(emojiCodesOf(emoji.replace(modifier, "")));
      return base === undefined ? null : `${base}::${tone}`;
    }
  }
  return null;
};
