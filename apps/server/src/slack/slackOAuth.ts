import { slackAuthorizeAddress, slackOAuthCallbackPath } from "@zeke/shared/Server";
import { slackBotInviteScopes } from "@zeke/shared/slackBot";
import { grantedScopeSet, slackDmReadScopes, slackDmWriteScopes } from "@zeke/shared/slackDms";
import { grantsReadMarks, slackReadMarkScopes } from "@zeke/shared/slackReadMarks";
import {
  grantsBotChannelCreate,
  grantsSharedChannelBotScopes,
  grantsSharedChannelInvite,
  grantsUserChannelCreate,
  slackSharedChannelBotScopes,
} from "@zeke/shared/slackSharedChannels";

/**
 * The OAuth side of connecting Slack: the scopes, Slack's authorize
 * address, and the redirect address
 * (https://docs.slack.dev/authentication/installing-with-oauth). User
 * scopes (`user_scope=`) are always asked for. The bot's scopes (`scope=`)
 * are asked for only when an owner or admin connects the workspace (or
 * approves Zeke Sync) on a server with `SLACK_BOT=on` (`slackSetUp.ts`):
 * a person's own connection never installs the bot, and with
 * `SLACK_BOT=off` the address is exactly what it was before the bot.
 */

/**
 * The user scopes Zeke always asks for: `oauth_config.scopes.user` in
 * `apps/server/slack/manifest.yaml` is these plus
 * {@link slackReadMarkScopes}, {@link slackBotInviteScopes} and
 * {@link slackEmojiScopes} (a test holds them equal).
 */
export const slackRequiredUserScopes = [
  "channels:read",
  "groups:read",
  "channels:history",
  "groups:history",
  "chat:write",
  "reactions:read",
  "reactions:write",
  "files:read",
  "files:write",
  "users:read",
  "users:read.email",
  "team:read",
] as const;

/**
 * The scopes of read marks (`conversations.mark`), and only of them, from
 * `@zeke/shared/slackReadMarks`. They are broad (they also allow
 * archiving, renaming, inviting and removing people), so they are optional
 * scopes in the settings file (`user_optional`): each person may decline
 * them on Slack's page and still connects, with read marks off
 * (https://docs.slack.dev/authentication/installing-with-oauth#optional-scopes).
 *
 * One switch, `SLACK_READ_MARKS` (`slackSetUp.ts`), keeps the settings
 * file and the authorize address in step for a server that never wants
 * them: `off` stops asking for them and stops every mark, and the guide
 * says to delete them from the settings file at the same time. Slack's
 * documents do not say what asking for a scope missing from the app's
 * settings does, so the address never asks for one the guide says to
 * delete.
 */
export { grantsReadMarks, slackReadMarkScopes };

/**
 * The user scope that lets a person add the bot to a private channel
 * (`conversations.invite`, and nothing else), from `@zeke/shared/slackBot`,
 * for a private linked channel, with the token of the person who acts. An
 * optional scope (`user_optional`), asked for whenever `SLACK_BOT=on`,
 * whatever `SLACK_READ_MARKS` says.
 */
export { slackBotInviteScopes };

/**
 * The user scope that reads the Slack workspace's custom emoji
 * (`emoji.list`, https://docs.slack.dev/reference/scopes/emoji.read), for
 * an owner's or admin's import (`CustomEmoji.ts` in `@zeke/shared`). An
 * optional scope (`user_optional`) asked for only by the importing
 * person's own connection (`emoji: true` on the connect request), so
 * nobody else connects again, and a Slack app whose settings lack it
 * breaks nothing but that connection.
 */
export const slackEmojiScopes = ["emoji:read"] as const;

/** Whether the scopes a person granted let their token read the workspace's emoji. */
export const grantsEmojiRead = (grantedScopes: string) =>
  slackEmojiScopes.every((scope) => grantedScopeSet(grantedScopes).has(scope));

/**
 * The user scopes the authorize address asks for, with or without read
 * marks', the bot's invite, the emoji's, and personal DMs'.
 */
export const slackUserScopesToAsk = (
  askReadMarks: boolean,
  askBotInvites = false,
  askEmoji = false,
  askDms = false,
): ReadonlyArray<string> => [
  ...slackRequiredUserScopes,
  ...(askReadMarks ? slackReadMarkScopes : []),
  ...(askBotInvites ? slackBotInviteScopes : []),
  ...(askEmoji ? slackEmojiScopes : []),
  ...(askDms ? slackDmReadScopes : []),
  ...(askDms && askReadMarks ? slackDmWriteScopes : []),
];

/**
 * The bot's scopes (`oauth_config.scopes.bot` in the settings file; a test
 * holds them equal): posting for people with no connected account, under
 * their Zeke name and picture (`chat:write`, `chat:write.customize`,
 * `files:write`), joining a linked public channel (`channels:join`), and
 * reading the linked channels it is in (`channels:read`, `groups:read`,
 * `channels:history`, `groups:history`, `files:read`) and their authors
 * (`users:read`, for `users.info` and `bots.info`; never
 * `users:read.email`: the bot reads no email).
 */
export const slackBotScopes = [
  "chat:write",
  "chat:write.customize",
  "channels:join",
  "files:write",
  "files:read",
  "channels:read",
  "groups:read",
  "channels:history",
  "groups:history",
  "users:read",
] as const;

export {
  grantsBotChannelCreate,
  grantsSharedChannelBotScopes,
  grantsSharedChannelInvite,
  grantsUserChannelCreate,
  slackSharedChannelBotScopes,
};

/**
 * The bot scopes the authorize address asks for when `SLACK_BOT=on`:
 * {@link slackBotScopes} normally, plus {@link slackSharedChannelBotScopes}
 * only when an owner or admin opts in to shared channels (or reconnects a
 * workspace that already enabled them). `oauth_config.scopes.bot` in
 * `apps/server/slack/manifest.yaml` equals `slackBotScopesToAsk(true)`
 * (held equal by a test).
 */
export const slackBotScopesToAsk = (askSharedChannels = false): ReadonlyArray<string> => [
  ...slackBotScopes,
  ...(askSharedChannels ? slackSharedChannelBotScopes : []),
];

/**
 * The bot events (`settings.event_subscriptions.bot_events` in the
 * settings file; a test holds them equal): the bot's own membership of the
 * linked channels, their messages where no connected person is, Slack Connect
 * shared-channel events, and the app events. `tokens_revoked` and
 * `app_uninstalled` are app events, listed here and among the user events
 * (`slackUserEvents`), so a workspace with no bot still hears them.
 */
export const slackBotEvents = [
  "member_joined_channel",
  "member_left_channel",
  "channel_left",
  "group_left",
  "message.channels",
  "message.groups",
  "channel_shared",
  "shared_channel_invite_accepted",
  "shared_channel_invite_declined",
  "tokens_revoked",
  "app_uninstalled",
] as const;

/**
 * Whether the scopes a person granted let their token see people's emails
 * (`users:read.email`): a read with a token that cannot says nothing about
 * them, so it keeps the stored ones.
 */
export const grantsEmails = (grantedScopes: string) =>
  grantedScopeSet(grantedScopes).has("users:read.email");

/**
 * The redirect address, from the server's public origin only, never from
 * a request: the authorize step and `oauth.v2.access` must name the same
 * one, and it must be the one in the app's settings.
 */
export const slackRedirectUri = (publicOrigin: string) =>
  `${publicOrigin}${slackOAuthCallbackPath}`;

/**
 * Slack's authorize address for one attempt, asking for the user scopes
 * `scopes`, and for the bot's `botScopes` (`scope=`) only when given and
 * not empty. `team` names the Slack workspace to sign in to, for
 * connecting one's own account to the one connected already, or for
 * approving Zeke Sync in it: Slack treats it "as a hint rather than a
 * guarantee", so the finish checks the team again.
 */
export const slackAuthorizeUrl = (input: {
  readonly clientId: string;
  readonly state: string;
  readonly redirectUri: string;
  readonly scopes: ReadonlyArray<string>;
  readonly botScopes?: ReadonlyArray<string>;
  readonly team?: string | null;
}) => {
  const url = new URL(slackAuthorizeAddress);
  url.searchParams.set("client_id", input.clientId);
  if (input.botScopes !== undefined && input.botScopes.length > 0) {
    url.searchParams.set("scope", input.botScopes.join(","));
  }
  url.searchParams.set("user_scope", input.scopes.join(","));
  url.searchParams.set("state", input.state);
  url.searchParams.set("redirect_uri", input.redirectUri);
  if (input.team !== undefined && input.team !== null) {
    url.searchParams.set("team", input.team);
  }
  return url.toString();
};
