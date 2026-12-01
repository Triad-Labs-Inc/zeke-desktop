import { slackAuthorizeAddress, slackOAuthCallbackPath } from "@zeke/shared";

/**
 * The OAuth side of connecting Slack: the scopes, Slack's authorize
 * address, and the redirect address. Only user scopes are asked for, and
 * no `scope=`, so the app has no bot
 * (https://docs.slack.dev/authentication/installing-with-oauth).
 */

/**
 * The user scopes Zeke always asks for: `oauth_config.scopes.user` in
 * `apps/server/slack/manifest.yaml` is these plus
 * {@link slackReadMarkScopes} (a test holds them equal).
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
 * The scopes of read marks (`conversations.mark`), and only of them. They
 * are broad (they also allow archiving, renaming, inviting and removing
 * people), so they are optional scopes in the settings file
 * (`user_optional`): each person may decline them on Slack's page and
 * still connects, with read marks off
 * (https://docs.slack.dev/authentication/installing-with-oauth#optional-scopes).
 *
 * One switch, `SLACK_READ_MARKS` (`slackSetUp.ts`), keeps the settings
 * file and the authorize address in step for a server that never wants
 * them: `off` stops asking for them, and the guide says to delete them
 * from the settings file at the same time. Slack's documents do not say
 * what asking for a scope missing from the app's settings does, so the
 * address never asks for one the guide says to delete.
 */
export const slackReadMarkScopes = ["channels:write", "groups:write"] as const;

/** The scopes the authorize address asks for, with or without read marks'. */
export const slackUserScopesToAsk = (askReadMarks: boolean): ReadonlyArray<string> =>
  askReadMarks ? [...slackRequiredUserScopes, ...slackReadMarkScopes] : slackRequiredUserScopes;

/**
 * Whether the scopes a person granted (Slack's comma-separated list, as
 * `slack_accounts.scopes` keeps it) allow read marks: both of
 * {@link slackReadMarkScopes}. A person who declined them is connected all
 * the same; read marks stay off for them.
 */
export const grantsReadMarks = (grantedScopes: string) => {
  const granted = grantedSet(grantedScopes);
  return slackReadMarkScopes.every((scope) => granted.has(scope));
};

/**
 * Whether the scopes a person granted let their token see people's emails
 * (`users:read.email`): a read with a token that cannot says nothing about
 * them, so it keeps the stored ones.
 */
export const grantsEmails = (grantedScopes: string) =>
  grantedSet(grantedScopes).has("users:read.email");

const grantedSet = (grantedScopes: string) =>
  new Set(grantedScopes.split(",").map((scope) => scope.trim()));

/**
 * The redirect address, from the server's public origin only, never from
 * a request: the authorize step and `oauth.v2.access` must name the same
 * one, and it must be the one in the app's settings.
 */
export const slackRedirectUri = (publicOrigin: string) =>
  `${publicOrigin}${slackOAuthCallbackPath}`;

/**
 * Slack's authorize address for one attempt, asking for `scopes` (user
 * scopes only). `team` names the Slack workspace to sign in to, for
 * connecting one's own account to the one connected already: Slack treats
 * it "as a hint rather than a guarantee", so the finish checks the team
 * again.
 */
export const slackAuthorizeUrl = (input: {
  readonly clientId: string;
  readonly state: string;
  readonly redirectUri: string;
  readonly scopes: ReadonlyArray<string>;
  readonly team?: string | null;
}) => {
  const url = new URL(slackAuthorizeAddress);
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("user_scope", input.scopes.join(","));
  url.searchParams.set("state", input.state);
  url.searchParams.set("redirect_uri", input.redirectUri);
  if (input.team !== undefined && input.team !== null) {
    url.searchParams.set("team", input.team);
  }
  return url.toString();
};
