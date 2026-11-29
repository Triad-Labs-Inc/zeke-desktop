import { countedMentions } from "./messageMarkdown.ts";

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
