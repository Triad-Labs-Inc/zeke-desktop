import type { LinkedChannel } from "@zeke/db";

/**
 * How a message Slack sends is known for a post of the workspace's own
 * Zeke Sync bot, in one place for the two that ask: the consumer's read
 * for a bot post whose answer was lost (`slackOutbound.ts`) and the live
 * queue's echoes (`slackInbound.ts`). Which of these ids Slack puts on a
 * bot post with a `username` and an `icon_url` is untried, so any one
 * counts.
 */

/** What of a Slack message says who sent it, read loosely (missing, `null` or not a string: none). */
export interface SlackSender {
  readonly user: string | null;
  readonly botId: string | null;
  readonly appId: string | null;
  readonly username: string | null;
}

/** A Slack field as a string, else `null`. */
const stringOf = (value: unknown, key: string): string | null => {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const field: unknown = Reflect.get(value, key);
  return typeof field === "string" ? field : null;
};

/** Who sent a message object as Slack gives it. */
export const senderOf = (message: unknown): SlackSender => ({
  user: stringOf(message, "user"),
  botId: stringOf(message, "bot_id"),
  appId: stringOf(message, "app_id"),
  username: stringOf(message, "username"),
});

/**
 * Whether a message is a post of `bot` (the workspace's Zeke Sync bot,
 * `LinkedChannel.zekeSyncBot`): its `bot_id`, its bot user as `user`, or
 * our app's `app_id` on a bot's message (with a `bot_id`).
 *
 * - With our bot user known, a message whose `user` is someone else is
 *   never ours: a person's own post made through our app may carry our
 *   `app_id`.
 * - With our bot user unknown, a message with a `user` is ours only by
 *   our `bot_id`, never by our `app_id`: a person's own post may carry
 *   the app's id, but never the bot's.
 */
export const isZekeSyncPost = (bot: LinkedChannel["zekeSyncBot"], sender: SlackSender) => {
  if (bot === null) {
    return false;
  }
  const byBotId = bot.botId !== null && sender.botId === bot.botId;
  if (sender.user !== null) {
    return bot.botUserId === null ? byBotId : sender.user === bot.botUserId;
  }
  return byBotId || (bot.appId !== null && sender.botId !== null && sender.appId === bot.appId);
};

/**
 * Whether a bot post's event shows the name the post carried
 * (`sent_username`): only a different name tells them apart, so a name
 * either side does not know matches.
 */
export const showsSentName = (sentUsername: string | null, sender: SlackSender) =>
  sentUsername === null || sender.username === null || sender.username === sentUsername;
