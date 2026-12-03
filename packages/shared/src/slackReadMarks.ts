/**
 * Read marks, Zeke to Slack: the scopes they need, how often they go, and
 * the words the window uses for whether they are on, for the server, the
 * database's check and the window. This file imports nothing, so the window
 * can use it without pulling in Effect.
 *
 * Slack sends no event when someone reads a channel there
 * (`channel_marked` and `group_marked` are RTM events only,
 * https://docs.slack.dev/reference/events/channel_marked), so for the
 * other direction the desktop app asks: every {@link slackReadsIntervalMinutes},
 * and when the person opens or comes back to Zeke, it asks the server to
 * read the person's own cursor in Slack (`POST …/slack/account/reads`) for
 * at most {@link slackReadsPerRun} linked channels that show unread for
 * them, and the server moves their read position forward to match.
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

/**
 * How often the desktop app asks the server to read the person's cursors
 * in Slack while it runs (reads from Slack, `slackReadsFromSlack.ts` in
 * `@zeke/db`): unread in Zeke is at most this far behind a read in Slack.
 */
export const slackReadsIntervalMinutes = 5;

/**
 * The fewest seconds between two asks for one workspace that a window's
 * focus starts: coming back to Zeke often asks at most once a minute.
 */
export const slackReadsFocusSpacingSeconds = 60;

/**
 * The server's own limit on those asks: the workspace's room takes one
 * per person per this many seconds (`slackReadsLimit` in the server's
 * `live/windowLimits.ts`). A few seconds shorter than
 * {@link slackReadsFocusSpacingSeconds}, so an app asking exactly at its
 * spacing, a little early by the room's clock or after a slow answer, is
 * never refused; an app or a script that asks faster still is.
 */
export const slackReadsRoomWindowSeconds = 50;

/**
 * The most channels one ask reads from Slack for one person: one
 * `conversations.info` each, Tier 3 (50+ a minute) for the whole app in a
 * Slack workspace, which live events and read marks share.
 */
export const slackReadsPerRun = 20;
