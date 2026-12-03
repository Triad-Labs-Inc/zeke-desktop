import {
  blocksWithSpacing,
  countedMentions,
  type MessageBlock,
  type MessageInline,
} from "./messageMarkdown.ts";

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

/** The people of a message's mentions, as far as {@link withSlackNamesWritten} reads them. */
interface MentionedPeople {
  readonly people: ReadonlyArray<{
    readonly userId: string;
    readonly name: string;
    readonly slack?: true | undefined;
  }>;
}

/**
 * `text` with each token that counts of someone only in Slack whom
 * `mentions` names (`slack`) written as `@` and their Slack name, for the
 * one place that shows a message's text without its mentions: a reply's
 * excerpt of its parent, which the window reads with the people at hand
 * only. A `<` in the name is written `‹`, so a name can never make a
 * token there. Every other token stays as it is. `text` itself when
 * `mentions` names nobody only in Slack.
 */
export const withSlackNamesWritten = (text: string, mentions: MentionedPeople | null): string => {
  const names = new Map(
    (mentions?.people ?? [])
      .filter((person) => person.slack === true)
      .map((person) => [person.userId, person.name] as const),
  );
  if (names.size === 0) {
    return text;
  }
  // Line breaks read as `\n`, as `countedMentions` counts them.
  const source = text.replace(/\r\n?/g, "\n");
  let written = "";
  let from = 0;
  for (const { token, start, end } of countedMentions(source)) {
    const name = token.kind === "person" ? names.get(token.userId) : undefined;
    if (name !== undefined) {
      written += `${source.slice(from, start)}@${name.replaceAll("<", "‹")}`;
      from = end;
    }
  }
  return written + source.slice(from);
};
