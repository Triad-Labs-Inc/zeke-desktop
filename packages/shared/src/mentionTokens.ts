/**
 * How a mention is written in the text of a message, in a file that
 * imports nothing, so the server, the desktop main process and the window
 * all read it the same way without bundling Effect.
 *
 * A message's text keeps one token per mention, in Slack's shapes:
 *
 * - `<@USER_ID>`: a person, by their user id, so a renamed person shows
 *   their current name (in a message from Slack, also someone only in
 *   Slack, by their Slack person's id: `slackText.ts`);
 * - `<!channel>`: everyone in the channel;
 * - `<!here>`: everyone in the channel who is online.
 *
 * The text is stored as sent, tokens included, and its length counts them
 * as they are written. A token is only a claim: the server decides what a
 * message mentions from its own rows when it is sent (`messages.mentions`
 * and `message_mentions` in `@zeke/db`). A `<@id>` that names nobody in the
 * workspace stays in the text and mentions nobody; `<!channel>` and
 * `<!here>` mention nobody in a conversation. Where in a text a token
 * counts at all (not in code, not after a backslash) is one rule,
 * `countedMentions` in `messageMarkdown.ts`; `mentionClaims.ts` reads a
 * text's claims through it.
 *
 * Reading never backtracks: {@link tokenAt} looks at most the longest
 * token's length ahead of a `<`.
 */

/** What one token names. */
export type MentionToken =
  | { readonly kind: "person"; readonly userId: string }
  | { readonly kind: "channel" }
  | { readonly kind: "here" };

/** `<!channel>`: everyone in the channel. */
export const channelToken = "<!channel>";

/** `<!here>`: everyone in the channel who is online. */
export const hereToken = "<!here>";

/** The most people one message may mention; the server refuses more. */
export const maxMentionedPeople = 50;

/**
 * The characters a user id in a token may hold, and its longest length.
 * Better Auth's ids are letters and digits; `_` and `-` leave room for
 * another id shape without changing the grammar.
 */
const userIdCharacter = /^[A-Za-z0-9_-]$/;
const longestUserId = 64;
/** A whole user id, as {@link userIdCharacter} and {@link longestUserId} say. */
const tokenUserIdPattern = new RegExp(`^[A-Za-z0-9_-]{1,${longestUserId}}$`);

/**
 * Whether `userId` is one a person's token can hold whole: 1 to 64
 * letters, digits, `_` and `-`, so its token reads back as that person
 * alone. For an id from outside the window's own data, such as a paste.
 */
export const isTokenUserId = (userId: string) => tokenUserIdPattern.test(userId);

/** The token of a person: a user id of letters, digits, `_` and `-`, which {@link tokenAt} reads back. */
export const personToken = (userId: string) => `<@${userId}>`;

/**
 * The token that starts at `index` of `text`, with where it ends
 * (exclusive), or `undefined` when none does.
 */
export const tokenAt = (
  text: string,
  index: number,
): { readonly token: MentionToken; readonly end: number } | undefined => {
  if (text[index] !== "<") {
    return undefined;
  }
  if (text.startsWith(channelToken, index)) {
    return { token: { kind: "channel" }, end: index + channelToken.length };
  }
  if (text.startsWith(hereToken, index)) {
    return { token: { kind: "here" }, end: index + hereToken.length };
  }
  if (text[index + 1] !== "@") {
    return undefined;
  }
  const limit = Math.min(text.length, index + 2 + longestUserId);
  let end = index + 2;
  while (end < limit && userIdCharacter.test(text[end] ?? "")) {
    end += 1;
  }
  if (end === index + 2 || text[end] !== ">") {
    return undefined;
  }
  return { token: { kind: "person", userId: text.slice(index + 2, end) }, end: end + 1 };
};
