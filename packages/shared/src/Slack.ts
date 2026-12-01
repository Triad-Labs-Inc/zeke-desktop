import { Schema } from "effect";
import { slackFinishCodeMaxLength } from "./desktopSlackLinks.ts";
import { WorkspaceId, workspacePath } from "./Workspaces.ts";

/**
 * Connecting a Zeke workspace to a Slack workspace through the Slack app
 * "Zeke Sync": what the server and the desktop app exchange. The steps:
 *
 * 1. The app `POST`s `workspaceSlackConnectPath` with
 *    {@link StartSlackConnectRequest}, as an owner or admin
 *    (`canManageSlack`), and opens the {@link SlackConnectStarted}'s
 *    address in the system browser.
 * 2. Slack sends the browser to {@link slackOAuthCallbackPath}. The server
 *    exchanges Slack's code, keeps the result pending, and shows a one-time
 *    finish code, opening the app at `<scheme>://slack#code=<code>`
 *    (`desktopSlackLinks.ts`).
 * 3. The app `POST`s {@link slackConnectFinishPath} with the code and its
 *    own session; only the person who started may finish. The answer is
 *    {@link SlackConnectFinished}.
 *
 * `GET workspaceSlackPath` answers the workspace's {@link SlackConnection}
 * for any member; `POST workspaceSlackDisconnectPath` disconnects it.
 * Neither ever carries a token.
 */

/** The server path of a workspace's Slack connection: `GET` answers it for any member. */
export const workspaceSlackPath = (workspaceId: string) => `${workspacePath(workspaceId)}/slack`;

/** `POST` starts connecting the workspace to Slack (owners and admins). */
export const workspaceSlackConnectPath = (workspaceId: string) =>
  `${workspaceSlackPath(workspaceId)}/connect`;

/** `POST` disconnects the workspace from Slack (owners and admins). */
export const workspaceSlackDisconnectPath = (workspaceId: string) =>
  `${workspaceSlackPath(workspaceId)}/disconnect`;

/** `POST` finishes a connection with the finish code, with the starter's own session. */
export const slackConnectFinishPath = "/api/slack/connect/finish";

/** Where Slack sends the browser back after the person approves: the app's redirect URL. */
export const slackOAuthCallbackPath = "/api/slack/oauth/callback";

/** Where Slack sends its events: the app's request URL. */
export const slackEventsPath = "/api/slack/events";

/**
 * What a connection is for. `workspace` connects the Zeke workspace (and
 * the connecting admin's own account with it); connecting one's own
 * account alone comes later, as another value.
 */
export const SlackConnectPurpose = Schema.Literals(["workspace"]);

export type SlackConnectPurpose = typeof SlackConnectPurpose.Type;

/** The JSON body of `POST workspaceSlackConnectPath`. */
export const StartSlackConnectRequest = Schema.Struct({
  purpose: SlackConnectPurpose,
  /** Which app the server's page opens at the end: `development` for a development run. */
  desktopBuild: Schema.Literals(["installed", "development"]),
});

export type StartSlackConnectRequest = typeof StartSlackConnectRequest.Type;

/** Slack's authorize address: the only address a started connection may open. */
export const slackAuthorizeAddress = "https://slack.com/oauth/v2/authorize";

/**
 * Whether `value` is Slack's authorize address with a query: `https`, the
 * host `slack.com` with no port or credentials, the path
 * {@link slackAuthorizeAddress} names, and no fragment. The desktop app
 * opens nothing else in the browser, whatever a server answers.
 */
export const isSlackAuthorizeUrl = (value: string) => {
  if (!URL.canParse(value)) {
    return false;
  }
  const url = new URL(value);
  return (
    `${url.origin}${url.pathname}` === slackAuthorizeAddress &&
    url.username === "" &&
    url.password === "" &&
    url.hash === "" &&
    url.search !== ""
  );
};

/**
 * `POST workspaceSlackConnectPath`: the Slack address to open in the
 * system browser, and the attempt's id. The id is no secret (it finishes
 * nothing without the finish code): the server's page puts it in the link
 * that opens the app (`desktopSlackLinks.ts`), so the app knows which of
 * the connections it started a code belongs to.
 */
export const SlackConnectStarted = Schema.TaggedStruct("SlackConnectStarted", {
  authorizeUrl: Schema.String.check(
    Schema.makeFilter((value: string) =>
      isSlackAuthorizeUrl(value) ? undefined : "Not Slack's authorize address.",
    ),
  ),
  attemptId: Schema.String.check(Schema.isUUID()),
});

export type SlackConnectStarted = typeof SlackConnectStarted.Type;

/**
 * A finish code as people paste it. Decoding trims the spaces around it.
 * Its shape is not checked further: a code the server does not know gets
 * the same answer whatever it looks like.
 */
export const SlackFinishCode = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(slackFinishCodeMaxLength),
);

/** The JSON body of `POST slackConnectFinishPath`. */
export const FinishSlackConnectRequest = Schema.Struct({ code: SlackFinishCode });

export type FinishSlackConnectRequest = typeof FinishSlackConnectRequest.Type;

/** Whether a Zeke workspace's link to its Slack workspace is in use. */
export const SlackWorkspaceStatus = Schema.Literals(["connected", "disconnected"]);

export type SlackWorkspaceStatus = typeof SlackWorkspaceStatus.Type;

/**
 * The fields of a workspace's Slack connection, without its tag: the
 * server's answer and the desktop window's view are both made of them.
 */
export const slackConnectionFields = {
  /**
   * Whether this server has the Slack app set up (its secrets). Without
   * it nothing else is ever set and nobody can connect.
   */
  available: Schema.Boolean,
  /** The Slack workspace this one was last connected to, or `null` for never. */
  workspace: Schema.NullOr(
    Schema.Struct({
      teamName: Schema.String,
      status: SlackWorkspaceStatus,
      /** Who connected it, or `null` once that user is deleted. */
      connectedByName: Schema.NullOr(Schema.String),
      connectedAt: Schema.DateTimeUtcFromString,
      /**
       * Who ended it, once disconnected: an owner or admin, or Slack (the
       * app was uninstalled there). `null` while connected.
       */
      disconnectedBy: Schema.NullOr(Schema.Literals(["admin", "slack"])),
    }),
  ),
  /**
   * The person's own Slack account in this workspace, or `null` for none.
   * `revoked`: Slack ended its token (the person or an admin removed the
   * app's access there); it stays so the person can be told.
   */
  account: Schema.NullOr(
    Schema.Struct({
      status: Schema.Literals(["connected", "revoked"]),
      /**
       * Why a revoked account stopped working: `slack` (Slack ended its
       * token) or `unreadable` (this server can no longer decrypt it: the
       * token key changed). `null` while connected.
       */
      revokedReason: Schema.NullOr(Schema.Literals(["slack", "unreadable"])),
      connectedAt: Schema.DateTimeUtcFromString,
    }),
  ),
};

/** `GET workspaceSlackPath`: the workspace's Slack connection as this member sees it. */
export const SlackConnection = Schema.TaggedStruct("SlackConnection", slackConnectionFields);

export type SlackConnection = typeof SlackConnection.Type;

/** `POST slackConnectFinishPath`: which workspace it connected, and its connection now. */
export const SlackConnectFinished = Schema.TaggedStruct("SlackConnectFinished", {
  workspaceId: WorkspaceId,
  connection: SlackConnection,
});

export type SlackConnectFinished = typeof SlackConnectFinished.Type;

/**
 * This server has no Slack app set up: its four Slack secrets are not
 * set. Nobody can connect until they are.
 */
export class SlackNotSetUp extends Schema.TaggedError<
  SlackNotSetUp,
  { readonly brand: unique symbol }
>()("SlackNotSetUp", { message: Schema.String }) {}

/**
 * The finish code is unknown, used, expired, or was started by someone
 * else. One answer for all of them, so nobody learns which.
 */
export class SlackConnectNotFound extends Schema.TaggedError<
  SlackConnectNotFound,
  { readonly brand: unique symbol }
>()("SlackConnectNotFound", { message: Schema.String }) {}

/**
 * That Slack workspace is connected to another Zeke workspace already: a
 * Slack workspace connects to one Zeke workspace at a time, since its
 * events are routed by it.
 */
export class SlackTeamTaken extends Schema.TaggedError<
  SlackTeamTaken,
  { readonly brand: unique symbol }
>()("SlackTeamTaken", { message: Schema.String }) {}

/**
 * This Zeke workspace is connected to another Slack workspace: disconnect
 * it first.
 */
export class SlackAlreadyConnected extends Schema.TaggedError<
  SlackAlreadyConnected,
  { readonly brand: unique symbol }
>()("SlackAlreadyConnected", { message: Schema.String }) {}

/**
 * The person already has as many connections approved at Slack and
 * waiting to finish as a start allows: finish one, or wait until they
 * expire.
 */
export class SlackTooManyAttempts extends Schema.TaggedError<
  SlackTooManyAttempts,
  { readonly brand: unique symbol }
>()("SlackTooManyAttempts", { message: Schema.String }) {}
