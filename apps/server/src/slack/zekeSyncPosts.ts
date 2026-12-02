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
 * `LinkedChannel.zekeSyncBot`): never one with a person's `user`; else its
 * `bot_id`, its bot user as `user`, or our app's `app_id` on a bot's
 * message (with a `bot_id`). A person's own post made through our app is
 * never ours by its `app_id` alone.
 */
export const isZekeSyncPost = (bot: LinkedChannel["zekeSyncBot"], sender: SlackSender) => {
  if (bot === null) {
    return false;
  }
  if (sender.user !== null && sender.user !== bot.botUserId) {
    return false;
  }
  return (
    (bot.botId !== null && sender.botId === bot.botId) ||
    (bot.botUserId !== null && sender.user === bot.botUserId) ||
    (bot.appId !== null && sender.botId !== null && sender.appId === bot.appId)
  );
};

/**
 * Whether a bot post's event shows the name the post carried
 * (`sent_username`): only a different name tells them apart, so a name
 * either side does not know matches.
 */
export const showsSentName = (sentUsername: string | null, sender: SlackSender) =>
  sentUsername === null || sender.username === null || sender.username === sentUsername;
