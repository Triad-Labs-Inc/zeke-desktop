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
 * Invisible marks that change how the text around them reads: the soft
 * hyphen, the Arabic letter mark, the Mongolian vowel separator,
 * zero-width spaces, the direction marks and overrides, the word joiner
 * and its kin, the byte order mark, and the tag characters. The
 * zero-width joiner (U+200D) stays inside a name: emoji are made with it.
 */
const invisible =
  /[\u00ad\u061c\u180e\u200b\u200c\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;

/**
 * The `username` a bot post carries for a member named `name` (their Zeke
 * name, `users.name`): that name as it reads, with no way to put Slack
 * formatting in it. Each character Slack reads specially becomes a
 * look-alike ({@link lookAlikes}), controls and invisible marks go, runs
 * of white space become one space, and the result is cut at
 * {@link slackBotUsernameMaxLength} characters (whole code points, with
 * no joiner left at the end). A
 * name with nothing left is {@link slackBotUsernameFallback}. Slack's App
 * label beside the name tells it from a Slack person of the same name, so
 * nothing is added to it.
 */
export const slackBotUsername = (name: string): string => {
  const plain = spacedControls(name.normalize("NFC"))
    .replace(invisible, "")
    .replace(/[<>&@*_~`]/g, (character) => lookAlikes[character] ?? "")
    .replace(/\s+/gu, " ")
    .trim();
  // A cut may end on a joiner, whose emoji then lost its other half.
  const cut = Array.from(plain)
    .slice(0, slackBotUsernameMaxLength)
    .join("")
    .replace(/\u200d+$/u, "")
    .trim();
  return cut === "" ? slackBotUsernameFallback : cut;
};
