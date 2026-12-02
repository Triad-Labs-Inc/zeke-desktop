/**
 * The Zeke Sync bot in linked Slack channels: the scope that lets a person
 * add it to a private channel, and where it stands in each linked channel,
 * for the server, the database and the window. This file imports nothing,
 * so the window can use it without pulling in Effect.
 *
 * The bot joins a linked public channel by itself (`conversations.join`
 * with its own token). It cannot join a private one: someone in the
 * channel invites it (`conversations.invite`) with their own token, and
 * only the person who acts (who links the channel, approves Zeke Sync, or
 * presses "Add Zeke Sync"), never a bystander. With nobody to do it, the
 * Channels tab asks for it to be done in Slack by hand.
 */

/**
 * The user scope that lets a person add the bot to a private channel
 * (`conversations.invite`, and nothing else:
 * https://docs.slack.dev/reference/scopes/groups.write.invites). An
 * optional scope (`user_optional`), asked for whenever `SLACK_BOT=on`.
 */
export const slackBotInviteScopes = ["groups:write.invites"] as const;

/**
 * Whether the scopes a person granted (Slack's comma-separated list, as
 * `slack_accounts.scopes` keeps it) let them invite the bot to a private
 * channel: `groups:write.invites`, or `groups:write` (read marks' scope,
 * which `conversations.invite` takes too:
 * https://docs.slack.dev/reference/methods/conversations.invite).
 */
export const grantsBotInvites = (grantedScopes: string) => {
  const granted = new Set(grantedScopes.split(",").map((scope) => scope.trim()));
  return granted.has("groups:write.invites") || granted.has("groups:write");
};

/**
 * Where the bot stands in a linked channel, as the Channels tab shows it:
 * `in`; `adding` (Zeke is putting it there, or tries again within the
 * hour); `add-by-hand` (Zeke could not: a private channel with nobody to
 * invite it, or Slack refused); `removed` (someone took it out in Slack:
 * only an owner's or admin's "Add Zeke Sync" puts it back).
 */
export const slackBotChannelStates = ["in", "adding", "add-by-hand", "removed"] as const;

export type SlackBotChannelState = (typeof slackBotChannelStates)[number];

/**
 * Who a post to Slack is made as (`slack_outbound.poster`): the author's
 * own connected Slack account (`person`), or the Zeke Sync bot under the
 * author's Zeke name (`bot`), for someone with no connected account.
 * Decided once, in the write's transaction, and kept on the job.
 */
export const slackPosters = ["person", "bot"] as const;

export type SlackPoster = (typeof slackPosters)[number];

/**
 * The most characters of a name a bot post carries as its `username`.
 * Slack's pages for `chat.postMessage` and `files.completeUploadExternal`
 * give no limit for it
 * (https://docs.slack.dev/reference/methods/chat.postMessage); 80 is
 * Slack's limit for a person's own display name
 * (https://docs.slack.dev/reference/methods/users.profile.set), so a name
 * never shows longer than a person's could.
 */
export const slackBotUsernameMaxLength = 80;

/** What a bot post is named when the member's name has nothing left to show. */
export const slackBotUsernameFallback = "Zeke member";

/**
 * Characters that mean something in Slack's text, each written as a
 * look-alike that means nothing there: `<`, `>` and `&` (Slack's escapes
 * and its `<@U…>`, `<!channel>` and link tokens), `@` (a mention typed by
 * name), and mrkdwn's `*`, `_`, `~` and `` ` ``.
 */
const lookAlikes: Readonly<Record<string, string>> = {
  "<": "‹",
  ">": "›",
  "&": "＆",
  "@": "＠",
  "*": "＊",
  _: "＿",
  "~": "～",
  "`": "｀",
};

/** Controls (a line break, a tab), as code points: each reads as a space. */
const isControl = (codePoint: number) =>
  codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f);

/** `text` with each control written as a space. */
const spacedControls = (text: string) =>
  Array.from(text, (character) =>
    isControl(character.codePointAt(0) ?? 0) ? " " : character,
  ).join("");

/**
 * Marks that show nothing, or change how the text around them reads: the
 * soft hyphen, the combining grapheme joiner, the Arabic letter mark, the
 * Hangul fillers (U+115F, U+1160, U+3164, U+FFA0), the Khmer inherent
 * vowels (U+17B4, U+17B5), the Mongolian vowel separator, zero-width
 * spaces, the direction marks and overrides, the word joiner and its kin,
 * the blank Braille pattern, the variation selectors (but U+FE0F after an
 * emoji: see {@link withoutInvisible}), the byte order mark, the object
 * replacement character, and the tag characters. The zero-width joiner
 * (U+200D) stays inside a name: emoji are made with it.
 */
const invisibleRanges: ReadonlyArray<readonly [number, number]> = [
  [0x00ad, 0x00ad],
  [0x034f, 0x034f],
  [0x061c, 0x061c],
  [0x115f, 0x1160],
  [0x17b4, 0x17b5],
  [0x180e, 0x180e],
  [0x200b, 0x200c],
  [0x200e, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x2069],
  [0x2800, 0x2800],
  [0x3164, 0x3164],
  [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff],
  [0xffa0, 0xffa0],
  [0xfffc, 0xfffc],
  [0xe0000, 0xe007f],
  [0xe0100, 0xe01ef],
];

const isInvisible = (codePoint: number) =>
  invisibleRanges.some(([low, high]) => codePoint >= low && codePoint <= high);

/** An emoji, as the character before an emoji presentation selector. */
const emojiCharacter = /^\p{Extended_Pictographic}$/u;

/**
 * `text` without its invisible marks. The emoji presentation selector
 * (U+FE0F) stays right after an emoji, inside a joined emoji too, so ❤️
 * and 👨‍❤️‍👨 read as typed; anywhere else it goes.
 */
const withoutInvisible = (text: string) => {
  let kept = "";
  let previous = "";
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    const presentation = codePoint === 0xfe0f && emojiCharacter.test(previous);
    if (presentation || !isInvisible(codePoint)) {
      kept += character;
      previous = character;
    }
  }
  return kept;
};

/** Something a name shows: a letter, a digit, a mark of punctuation or a symbol (an emoji). */
const showsSomething = /[\p{L}\p{N}\p{P}\p{S}]/u;

/**
 * The `username` a bot post carries for a member named `name` (their Zeke
 * name, `users.name`): that name as it reads, with no way to put Slack
 * formatting in it. Each character Slack reads specially becomes a
 * look-alike ({@link lookAlikes}), controls and invisible marks go, runs
 * of white space become one space, and the result is cut at
 * {@link slackBotUsernameMaxLength} UTF-16 code units, which is the
 * stricter of that many code units or code points (whole code points,
 * with no joiner left at either end). A name with nothing visible left
 * (no letter, digit, punctuation or symbol: only marks, say) is
 * {@link slackBotUsernameFallback}. Slack's App label beside the name
 * tells it from a Slack person of the same name, so nothing is added to
 * it.
 */
export const slackBotUsername = (name: string): string => {
  const plain = withoutInvisible(spacedControls(name.normalize("NFC")))
    .replace(/[<>&@*_~`]/g, (character) => lookAlikes[character] ?? "")
    .replace(/\s+/gu, " ")
    .trim();
  // At most so many UTF-16 code units, which also caps the code points
  // (each is one or two units), never splitting a pair; a joiner at
  // either end (a cut may end on one) joins nothing.
  let kept = "";
  for (const character of plain) {
    if (kept.length + character.length > slackBotUsernameMaxLength) {
      break;
    }
    kept += character;
  }
  const cut = kept.replace(/^[\u200d\s]+|[\u200d\s]+$/gu, "");
  return showsSomething.test(cut) ? cut : slackBotUsernameFallback;
};
