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
