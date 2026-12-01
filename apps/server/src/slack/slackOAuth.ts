import { slackOAuthCallbackPath } from "@zeke/shared";
import { generateInviteCode, hashInviteCode } from "../inviteCodes.ts";

/**
 * The OAuth side of connecting Slack: the scopes, Slack's authorize
 * address, and the redirect address. Only user scopes are asked for, and
 * no `scope=`, so the app has no bot
 * (https://docs.slack.dev/authentication/installing-with-oauth).
 */

/**
 * The user scopes Zeke asks for: the same list as `oauth_config.scopes.user`
 * in `apps/server/slack/manifest.yaml` (a test holds the two equal).
 * `channels:write` and `groups:write` are there only for read marks; they
 * are optional in the manifest, so a person may leave them out.
 */
export const slackUserScopes = [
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
  "channels:write",
  "groups:write",
] as const;

/** Slack's authorize address. */
const slackAuthorizeBase = "https://slack.com/oauth/v2/authorize";

/**
 * The redirect address, from the server's public origin only, never from
 * a request: the authorize step and `oauth.v2.access` must name the same
 * one, and it must be the one in the app's settings.
 */
export const slackRedirectUri = (publicOrigin: string) =>
  `${publicOrigin}${slackOAuthCallbackPath}`;

/** Slack's authorize address for one attempt. */
export const slackAuthorizeUrl = (input: {
  readonly clientId: string;
  readonly state: string;
  readonly redirectUri: string;
}) => {
  const url = new URL(slackAuthorizeBase);
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("user_scope", slackUserScopes.join(","));
  url.searchParams.set("state", input.state);
  url.searchParams.set("redirect_uri", input.redirectUri);
  return url.toString();
};

/** A one-time value (the state sent to Slack, the finish code): 32 random bytes, base64url. */
export const generateOneTimeValue = generateInviteCode;

/** The SHA-256 of a one-time value, as stored: never the value itself. */
export const hashOneTimeValue = hashInviteCode;
