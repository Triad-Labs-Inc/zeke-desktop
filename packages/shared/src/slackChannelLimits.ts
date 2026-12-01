/**
 * The Channels tab's limits and its words about a link that needs
 * attention (Settings › Slack › Channels), for the server, the main
 * process and the window. This file imports nothing, so the window can
 * use it without pulling in Effect.
 */

/** The most Slack channels one page holds. */
export const slackChannelsPageSize = 50;

/**
 * The most Slack channels a page holds when the request asks (`limit`):
 * the main process asks again for every row the tab shows after a change,
 * so the pages loaded with Show more stay. Ten pages; a longer list starts
 * again from there.
 */
export const slackChannelsReloadMaxSize = 500;

/** The longest search a page takes. */
export const slackChannelsQueryMaxLength = 100;

/** The longest cursor a page takes back; the server's are far shorter. */
export const slackChannelsCursorMaxLength = 1024;

/**
 * Why a linked channel needs attention, worked out by the server from its
 * rows: the Slack channel was deleted, it is archived, Zeke can no longer
 * see it in Slack, Zeke could not read its newest message when it was
 * linked (the hourly sweep tries again), or nobody who connected their
 * own Slack account is in it (so Slack sends Zeke none of its messages).
 */
export const slackLinkAttentions = [
  "deleted",
  "archived",
  "unreadable",
  "not-read",
  "no-member",
] as const;

export type SlackLinkAttention = (typeof slackLinkAttentions)[number];

/** The one line under "Needs attention": why, and what to do. */
export const slackLinkAttentionLines: Record<SlackLinkAttention, string> = {
  deleted: "It was deleted in Slack. Turn the link off; its messages stay in Zeke.",
  archived: "It is archived in Slack. Unarchive it there, or turn the link off.",
  unreadable: "Zeke can't read it in Slack. Ask someone who connected their Slack to join it.",
  "not-read": "Zeke could not read this channel in Slack yet. It tries again every hour.",
  "no-member":
    "Nobody who connected their Slack is in it. Ask someone who has connected to join it in Slack.",
};

/**
 * Why Zeke, not an admin, turned a channel's link off, for the Channels
 * tab to say: the Slack channel became private while linked to a public
 * Zeke channel, where anyone could have joined and read it
 * (`now-private`). Stored on the link (`slack_links.unlinked_reason`). A
 * link turned off because Slack gave its channel the id of another linked
 * one keeps no reason: the tab shows the link that stayed on that row.
 */
export const slackUnlinkReasons = ["now-private"] as const;

export type SlackUnlinkReason = (typeof slackUnlinkReasons)[number];

/** The one line the tab shows an owner or admin under a channel Zeke unlinked. */
export const slackUnlinkReasonLines: Record<SlackUnlinkReason, string> = {
  "now-private":
    "This channel became private in Slack, so it stopped syncing. Link it to a private channel to sync it again.",
};

/**
 * The longest text Zeke posts to Slack, counted as JavaScript string
 * length (UTF-16 code units, never fewer than Slack's characters):
 * `chat.update` refuses a longer `text` (`msg_too_long`: "The `text` field
 * cannot exceed 4,000 characters",
 * https://docs.slack.dev/reference/methods/chat.update), and
 * `chat.postMessage` may split a longer one into several messages
 * (https://docs.slack.dev/reference/methods/chat.postMessage), which one
 * Zeke message could never map to. A message written in a channel synced
 * with Slack is refused past it (by its own text, before the conversion),
 * and a conversion that comes out longer is not posted.
 */
export const slackTextMaxLength = 4000;
