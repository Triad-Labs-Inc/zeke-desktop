/**
 * Read marks, Zeke to Slack: the scopes they need, how often they go, and
 * the words the window uses for whether they are on, for the server, the
 * database's check and the window. This file imports nothing, so the window
 * can use it without pulling in Effect.
 *
 * Only Zeke marks Slack: Slack sends no event when someone reads a channel
 * there (`channel_marked` and `group_marked` are RTM events only,
 * https://docs.slack.dev/reference/events/channel_marked), so reading in
 * Slack does not clear Zeke's unread.
 */

/**
 * The user scopes `conversations.mark` needs for public and private
 * channels (https://docs.slack.dev/reference/methods/conversations.mark).
 * They are broad: they also allow archiving, renaming, inviting and
 * removing people (https://docs.slack.dev/reference/scopes/channels.write),
 * which Zeke never does. Both are optional scopes, so a person may decline
 * them and still connect.
 */
export const slackReadMarkScopes = ["channels:write", "groups:write"] as const;

/**
 * Whether the scopes a person granted (Slack's comma-separated list, as
 * `slack_accounts.scopes` keeps it) allow read marks: both of
 * {@link slackReadMarkScopes}.
 */
export const grantsReadMarks = (grantedScopes: string) => {
  const granted = new Set(grantedScopes.split(",").map((scope) => scope.trim()));
  return slackReadMarkScopes.every((scope) => granted.has(scope));
};

/**
 * How long after a read the first mark waits: Slack asks clients to "set a
 * timer before making the call", and suggests 5 seconds
 * (https://docs.slack.dev/reference/methods/conversations.mark).
 */
export const slackReadMarkDelaySeconds = 5;

/**
 * The fewest seconds between two marks of one person in one channel.
 * `conversations.mark` and the `conversations.info` read before it are
 * Tier 3 (50+ a minute), counted for the whole app in a Slack workspace
 * whoever's token calls, and live events read `conversations.info` too: a
 * minute keeps everyone's marks well inside that, and Slack's unread dot
 * is at most a minute behind what the person read in Zeke.
 */
export const slackReadMarkSpacingSeconds = 60;

/**
 * Whether read marks are on for the person's own Slack account, as
 * Settings › Slack says it: `on`; `server-off`, this server does not ask
 * for their scopes (`SLACK_READ_MARKS=off`); `not-granted`, the person
 * declined them when connecting; `refused`, Slack answered `missing_scope`
 * to a mark.
 */
export const slackReadMarkStates = ["on", "server-off", "not-granted", "refused"] as const;

export type SlackReadMarkState = (typeof slackReadMarkStates)[number];
