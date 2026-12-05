import { grantedScopeSet } from "./slackDms.ts";

/**
 * Creating Slack Connect shared channels from Zeke: the incremental bot
 * scopes required, scope checks for both user and bot tokens, and the
 * external invite lifecycle statuses shared by the server, database layer,
 * and desktop window. This file imports no runtime Effect modules so the
 * desktop renderer can import it cleanly.
 *
 * `conversations.inviteShared` is bot-token-only (`xoxb-`) in Slack's API
 * and requires `conversations.connect:write`, with the bot in the channel.
 * Subscribing to `shared_channel_invite_declined` additionally requires
 * `conversations.connect:manage` in Slack's app manifest. Creating a channel
 * as the Zeke Sync bot fallback additionally requires `channels:manage`
 * (public) and `groups:write` (private). All four are requested incrementally
 * only when an owner or admin opts in to shared channels (`sharedChannels: true`
 * on workspace OAuth).
 */

/**
 * The incremental bot scopes requested when an owner or admin enables
 * Slack Connect shared channels in Settings › Slack.
 */
export const slackSharedChannelBotScopes = [
  "conversations.connect:write",
  "conversations.connect:manage",
  "channels:manage",
  "groups:write",
] as const;

/**
 * Lifecycle status of an external Slack Connect invite sent from Zeke:
 *
 * - `pending`: invite sent, waiting for the external recipient to accept.
 * - `accepted`: recipient accepted (or Slack reported `channel_shared`).
 * - `declined`: recipient organization declined the invite.
 */
export const slackSharedInviteStatuses = ["pending", "accepted", "declined"] as const;

export type SlackSharedInviteStatus = (typeof slackSharedInviteStatuses)[number];

/**
 * Whether the Zeke Sync bot's granted scopes include `conversations.connect:write`,
 * required for `conversations.inviteShared`.
 */
export const grantsSharedChannelInvite = (grantedBotScopes: string): boolean =>
  grantedScopeSet(grantedBotScopes).has("conversations.connect:write");

/**
 * Whether the Zeke Sync bot's granted scopes include every scope in
 * {@link slackSharedChannelBotScopes} (both invite and Zeke Sync fallback
 * channel creation).
 */
export const grantsSharedChannelBotScopes = (grantedBotScopes: string): boolean => {
  const granted = grantedScopeSet(grantedBotScopes);
  return slackSharedChannelBotScopes.every((scope) => granted.has(scope));
};

/**
 * Whether the Zeke Sync bot's granted scopes let it call `conversations.create`
 * for a channel of the given visibility (`groups:write` for private,
 * `channels:manage` for public).
 */
export const grantsBotChannelCreate = (
  grantedBotScopes: string,
  visibility: "public" | "private",
): boolean => {
  const granted = grantedScopeSet(grantedBotScopes);
  return visibility === "private" ? granted.has("groups:write") : granted.has("channels:manage");
};

/**
 * Whether a member's own Slack account scopes let them call
 * `conversations.create` for a channel of the given visibility
 * (`groups:write` for private — which also grants `conversations.invite` to
 * add the Zeke Sync bot — and `channels:write` for public).
 */
export const grantsUserChannelCreate = (
  grantedUserScopes: string,
  visibility: "public" | "private",
): boolean => {
  const granted = grantedScopeSet(grantedUserScopes);
  return visibility === "private" ? granted.has("groups:write") : granted.has("channels:write");
};
