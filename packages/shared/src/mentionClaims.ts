import {
  blocksWithSpacing,
  countedMentions,
  type MessageBlock,
  type MessageInline,
} from "./messageMarkdown.ts";
import { excerptOf } from "./messageText.ts";

/**
 * What a message's text claims to mention, and its tokens written as
 * words, both through `countedMentions` (`messageMarkdown.ts`), the one
 * rule of where a token counts: never in code, after a backslash or in a
 * refused link, exactly where the window shows no mention. Imports no
 * Effect, so the window uses it too. The server decides from its own rows
 * what a claim is worth (`mentions.ts` in `@zeke/db`).
 */

/** What a text claims, or a message mentions: people (each once), and the two broadcasts. */
export interface MentionClaims {
  readonly userIds: ReadonlyArray<string>;
  readonly channel: boolean;
  readonly here: boolean;
}

/** Whether `claims` names nobody and neither broadcast. */
export const mentionsNothing = (claims: MentionClaims) =>
  claims.userIds.length === 0 && !claims.channel && !claims.here;

/** The claims of the tokens of `text` that count, each person once, in order. */
export const mentionClaimsOf = (text: string): MentionClaims => {
  const userIds = new Set<string>();
  let channel = false;
  let here = false;
  for (const { token } of countedMentions(text)) {
    if (token.kind === "person") {
      userIds.add(token.userId);
    } else if (token.kind === "channel") {
      channel = true;
    } else {
      here = true;
    }
  }
  return { userIds: [...userIds], channel, here };
};

/**
 * `text` with every token that counts written as people read it, as plain
 * text: a person as `@` and the name `nameOf` gives (`@unknown` when it
 * gives none), the broadcasts as `@channel` and `@here`. For places that
 * show text plainly, such as a reply's excerpt of its parent. A token the
 * excerpt cut in half (`<@ab` at the very end) is dropped. Line breaks
 * read as `\n`.
 */
export const plainMentionText = (
  text: string,
  nameOf: (userId: string) => string | undefined,
): string => {
  const source = text.replace(/\r\n?/g, "\n");
  let written = "";
  let from = 0;
  for (const { token, start, end } of countedMentions(source)) {
    written += source.slice(from, start);
    written +=
      token.kind === "person"
        ? `@${nameOf(token.userId) ?? "unknown"}`
        : token.kind === "channel"
          ? "@channel"
          : "@here";
    from = end;
  }
  written += source.slice(from);
  return written.replace(/<[@!][A-Za-z0-9_-]*$/, "");
};

/**
 * `text` as plain text with its formatting taken away, for places that
 * can show nothing else, such as a system notification: what
 * `parseMessage` reads, with each marker left out (`**bold**` is `bold`,
 * a code block its code, a quote its lines), a link as its label, a
 * bulleted item as `• item` and a numbered one as `1. item`, one per line,
 * and each mention written as {@link plainMentionText} writes it. Blocks
 * are joined with a line break, and one blank line where the text had
 * one or more between them. Never HTML: the caller shows the result as
 * text.
 */
export const plainMessageText = (
  text: string,
  nameOf: (userId: string) => string | undefined,
): string => {
  const plainInlines = (pieces: ReadonlyArray<MessageInline>): string => {
    let written = "";
    for (const piece of pieces) {
      switch (piece.kind) {
        case "text":
          written += piece.text;
          break;
        case "code":
          written += piece.code;
          break;
        case "mention":
          written +=
            piece.mention.kind === "person"
              ? `@${nameOf(piece.mention.userId) ?? "unknown"}`
              : piece.mention.kind === "channel"
                ? "@channel"
                : "@here";
          break;
        // Bold, italics, strikethrough and a link's label. The parser
        // caps how deeply they nest, so this recursion stays shallow.
        default:
          written += plainInlines(piece.children);
      }
    }
    return written;
  };
  const plainBlock = (block: MessageBlock): string => {
    if (block.kind === "code-block") {
      return block.code;
    }
    if (block.kind === "list") {
      return block.items
        .map((item, index) =>
          block.ordered
            ? `${block.start + index}. ${plainInlines(item)}`
            : `• ${plainInlines(item)}`,
        )
        .join("\n");
    }
    // A paragraph or a quote.
    return plainInlines(block.children);
  };
  return blocksWithSpacing(text)
    .map(({ block, afterBlankLine }) => (afterBlankLine ? "\n" : "") + plainBlock(block))
    .join("\n");
};

/**
 * The characters that can start Zeke formatting or a token inside a line,
 * or end one (a trailing `\` escapes what follows).
 */
const markdownCharacters = /[\\`*_~[\]<>]/g;

/**
 * `text` as words that read as themselves wherever they are written: each
 * character that could format it, start or end a token, or escape its
 * neighbour after a backslash. The one escape of a name written into a
 * message's Markdown (Slack's converter, {@link writtenExcerptOf}).
 */
export const plainWords = (text: string) =>
  text.replace(markdownCharacters, (character) => `\\${character}`);

/** The Slack names of the people only in Slack a message mentions, by their Slack person's id. */
export type SlackNames = ReadonlyMap<string, string>;

/** No one only in Slack. */
export const noSlackNames: SlackNames = new Map();

/** The people of a message's mentions, as far as {@link slackNamesOf} reads them. */
interface MentionedPeople {
  readonly people: ReadonlyArray<{
    readonly userId: string;
    readonly name: string;
    readonly slack?: true | undefined;
  }>;
}

/** The Slack names of the people only in Slack (`slack`) that `mentions` names. */
export const slackNamesOf = (mentions: MentionedPeople | null): SlackNames => {
  const inSlack = (mentions?.people ?? []).filter((person) => person.slack === true);
  return inSlack.length === 0
    ? noSlackNames
    : new Map(inSlack.map((person) => [person.userId, person.name] as const));
};

/** A token cut off by the excerpt's end (`<@0a1b` with no `>`). */
const halfToken = /<[@!][A-Za-z0-9_-]*$/;

/**
 * A reply's excerpt of its parent's `text`, the one way every place builds
 * it (the server's read, and the desktop app's run, thread and send
 * queue): first cut as the server cuts it (`excerptOf`, Postgres'
 * `left()`; `cut` says whether the parent's own text was longer), then
 * each token that counts of someone only in Slack (`slackNames`) written
 * as `@` and their name: the window reads an excerpt with the people at
 * hand only, which never hold them. The name is written as
 * {@link plainWords} writes it, and its `@` after a backslash where the
 * text has a `<` just before it, so it can never make a token or change
 * how its neighbours read; an unfinished token at the very end (one the
 * cut left half written, here or in Postgres before the server passes it
 * in, so the local `cut` cannot tell) is dropped, so no part of an id
 * shows. With no Slack name, the excerpt is
 * `excerptOf`'s exactly, so excerpts the server answered before stay as
 * they were.
 *
 * The server's read passes the excerpt Postgres already cut, which
 * `excerptOf` keeps whole, and takes `cut` from Postgres.
 */
export const writtenExcerptOf = (
  text: string,
  slackNames: SlackNames,
): { readonly excerpt: string; readonly cut: boolean } => {
  const { excerpt, cut } = excerptOf(text);
  if (slackNames.size === 0) {
    return { excerpt, cut };
  }
  return { excerpt: writtenSlackNamesOf(excerpt, slackNames), cut };
};

/**
 * {@link writtenExcerptOf}'s writing of the Slack names, over a part of a
 * message's text cut elsewhere (a search hit's window, `searchExcerptOf`):
 * each token that counts of someone in `slackNames` written as `@` and
 * their name, and an unfinished token at the very end dropped.
 */
export const writtenSlackNamesOf = (text: string, slackNames: SlackNames): string => {
  if (slackNames.size === 0) {
    return text;
  }
  // Line breaks read as `\n`, as `countedMentions` counts them.
  const source = text.replace(/\r\n?/g, "\n");
  let written = "";
  let from = 0;
  for (const { token, start, end } of countedMentions(source)) {
    const name = token.kind === "person" ? slackNames.get(token.userId) : undefined;
    if (name !== undefined) {
      const at = source[start - 1] === "<" ? "\\@" : "@";
      written += `${source.slice(from, start)}${at}${plainWords(name)}`;
      from = end;
    }
  }
  return written + source.slice(from).replace(halfToken, "");
};

/** What a reply's excerpt of its parent is built from ({@link writtenExcerptOf}). */
export interface ParentText {
  readonly text: string;
  readonly slackNames: SlackNames;
}

/** A parent with no text (deleted, or not on this computer): an empty excerpt. */
export const noParentText: ParentText = { text: "", slackNames: noSlackNames };

/** What a reply's excerpt is built from, of a parent message: its text and Slack names. */
export const parentTextOf = (message: {
  readonly text: string;
  readonly mentions: MentionedPeople | null;
}): ParentText => ({ text: message.text, slackNames: slackNamesOf(message.mentions) });

/** {@link writtenExcerptOf} of a {@link ParentText}. */
export const excerptOfParent = (parent: ParentText) =>
  writtenExcerptOf(parent.text, parent.slackNames);
