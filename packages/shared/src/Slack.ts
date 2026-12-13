import { Schema } from "effect";
import { appBuilds } from "./desktopSignIn.ts";
import { slackFinishCodeMaxLength } from "./desktopSlackLinks.ts";
import { slackMembersFilters, slackPeopleTabs } from "./slackPeopleLimits.ts";
import { slackReadMarkStates } from "./slackReadMarks.ts";
export {
  slackMembersFilters,
  slackPeopleCursorMaxLength,
  slackPeoplePageSize,
  slackPeopleQueryMaxLength,
  slackPeopleReloadMaxSize,
  slackPeopleTabs,
} from "./slackPeopleLimits.ts";
export {
  slackChannelsCursorMaxLength,
  slackChannelsPageSize,
  slackChannelsQueryMaxLength,
  slackChannelsReloadMaxSize,
} from "./slackChannelLimits.ts";
import { slackBotChannelStates } from "./slackBot.ts";
import { slackLinkAttentions, slackUnlinkReasons } from "./slackChannelLimits.ts";
import { slackAutoSyncHeldReasons } from "./slackAutoSync.ts";
import { slackDmRevokedReasons, slackDmSyncStates } from "./slackDms.ts";
import {
  Channel,
  ChannelId,
  ChannelName,
  ChannelVisibility,
  SlackHistory,
  SlackSharedInvite,
} from "./Channels.ts";
import { InviteEmail } from "./Invites.ts";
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
 *
 * A member's own Slack account takes the same three steps with `purpose`
 * `own`: any member, guests included, once the workspace is connected,
 * and only with an account of the connected Slack workspace.
 * `POST workspaceSlackAccountDisconnectPath` disconnects it.
 *
 * The people Zeke read from Slack: `GET workspaceSlackPeoplePath` pages
 * them ({@link SlackPeoplePage}), for everyone but guests: every person
 * not deleted, or with `?tab=` (desktop 0.1.11) the Members tab's roster
 * (the connected Slack workspace's own active members, no guest) or the
 * Apps tab's apps and bots;
 * `PUT workspaceSlackPersonMatchPath` matches one to a member by hand or
 * undoes a match ({@link MatchSlackPersonRequest}), and
 * `POST workspaceSlackRefreshPath` reads them from Slack again, both for
 * owners and admins. No answer ever carries an email.
 *
 * The Slack workspace's channels: `GET workspaceSlackChannelsPath` pages
 * them ({@link SlackChannelsPage}), for everyone but guests, each with its
 * link to a Zeke channel and whether that link needs attention;
 * `GET workspaceSlackLinkChoicesPath` answers where one may be linked
 * ({@link SlackLinkChoices}), `POST workspaceSlackLinksPath` links it
 * ({@link LinkSlackChannelRequest}) and `DELETE workspaceSlackLinkPath`
 * unlinks it, all for owners and admins; a link and an unlink answer the
 * row as it is then. Refresh reads the channels from Slack again too. No answer
 * carries a Slack id: a channel's `id` is Zeke's own.
 *
 * "Auto-sync new channels" (`slackAutoSync.ts` in `@zeke/db` says the
 * rules): the connection's `workspace.autoSync` says whether it is on and
 * whether this member may change it, which `PUT workspaceSlackAutoSyncPath`
 * does ({@link SetSlackAutoSyncRequest}, owners and admins, answering the
 * connection). `GET workspaceSlackAutoSyncPath` answers the held channels
 * and those auto-sync linked ({@link SlackAutoSyncList}, owners and
 * admins), each a {@link SlackChannel} whose `autoSync` says which, and
 * `POST workspaceSlackAutoSyncChannelPath` decides for one
 * ({@link SlackAutoSyncAction}, owners and admins): link a held one to the
 * Zeke channel it clashed with or create it under another name, dismiss
 * it, or Undo an auto-synced one. A server before auto-sync leaves the keys out
 * and has neither path.
 *
 * The Zeke Sync bot in the linked channels (only on a server with
 * `SLACK_BOT=on`, once approved): each linked row says where the bot
 * stands (`bot`), and `POST workspaceSlackLinkBotPath` ("Add Zeke Sync",
 * owners and admins) tries to put it there again, answering
 * {@link SlackLinkBotAdded}. A server with `SLACK_BOT=off` leaves the
 * keys out and answers that path 404 for any signed-in member of the
 * workspace.
 */

/** The server path of a workspace's Slack connection: `GET` answers it for any member. */
export const workspaceSlackPath = (workspaceId: string) => `${workspacePath(workspaceId)}/slack`;

/** `POST` starts connecting the workspace to Slack (owners and admins). */
export const workspaceSlackConnectPath = (workspaceId: string) =>
  `${workspaceSlackPath(workspaceId)}/connect`;

/** `POST` disconnects the workspace from Slack (owners and admins). */
export const workspaceSlackDisconnectPath = (workspaceId: string) =>
  `${workspaceSlackPath(workspaceId)}/disconnect`;

/** `POST` disconnects the person's own Slack account in the workspace (any member). */
export const workspaceSlackAccountDisconnectPath = (workspaceId: string) =>
  `${workspaceSlackPath(workspaceId)}/account/disconnect`;

/**
 * `POST` reads the person's own cursor in Slack for the linked channels
 * that show unread for them, and moves their read positions forward to
 * match (any member with their own Slack connected; anyone else gets
 * {@link SlackReadsChecked} with nothing checked). The server picks the
 * channels (`slackReadsFromSlack.ts` in `@zeke/db`); the body is empty.
 * Answers {@link SlackReadsChecked}. A server before it answers 404 with
 * no tag.
 */
export const workspaceSlackAccountReadsPath = (workspaceId: string) =>
  `${workspaceSlackPath(workspaceId)}/account/reads`;

/** `POST` reads the workspace's people from Slack again (owners and admins). */
export const workspaceSlackRefreshPath = (workspaceId: string) =>
  `${workspaceSlackPath(workspaceId)}/refresh`;

/**
 * `GET` pages the people Zeke read from Slack, with `?query=` (part of a
 * name) and `?cursor=` (the last page's `nextCursor`). Everyone but guests.
 * `?tab=` ({@link SlackPeopleTab}) lists one tab's people, and for
 * `members` `?filter=` ({@link SlackMembersFilter}) narrows it; with no
 * `tab` it lists every person not deleted, as before them (desktop 0.1.10
 * and earlier). A server before them ignores both.
 */
export const workspaceSlackPeoplePath = (workspaceId: string) =>
  `${workspaceSlackPath(workspaceId)}/people`;

/**
 * `GET` answers the Slack picture of someone only in Slack, or of a Slack
 * app, by their id (`slackPictures.ts` says why only the server fetches
 * it): owners, admins and members get any Slack person's, a guest only
 * that of someone who wrote or reacted in a channel the guest is in
 * (`findSlackPersonPicture` in `@zeke/db`). One image of at most
 * `slackPictureMaxBytes`, PNG, JPEG, GIF or WebP by its first bytes; 404
 * `SlackPersonNotFound` for a person who is not there, has no picture,
 * whose picture Slack did not give, or whom a guest may not see: one
 * answer for all.
 */
export const workspaceSlackPersonPicturePath = (workspaceId: string, personId: string) =>
  `${workspaceSlackPeoplePath(workspaceId)}/${encodeURIComponent(personId)}/picture`;

/** `PUT` matches one Slack person to a member, or undoes it (owners and admins). */
export const workspaceSlackPersonMatchPath = (workspaceId: string, personId: string) =>
  `${workspaceSlackPeoplePath(workspaceId)}/${encodeURIComponent(personId)}/match`;

/**
 * `GET` pages the Slack channels Zeke read, with `?query=` (part of a
 * name) and `?cursor=` (the last page's `nextCursor`). Everyone but guests.
 */
export const workspaceSlackChannelsPath = (workspaceId: string) =>
  `${workspaceSlackPath(workspaceId)}/channels`;

/** `POST` links a Slack channel to a Zeke channel (owners and admins). */
export const workspaceSlackLinksPath = (workspaceId: string) =>
  `${workspaceSlackPath(workspaceId)}/links`;

/**
 * `GET` answers the Zeke channels an owner or admin may link the Slack
 * channel `?slackChannelId=` (the Channels tab's row) to
 * ({@link SlackLinkChoices}).
 */
export const workspaceSlackLinkChoicesPath = (workspaceId: string, slackChannelId: string) =>
  `${workspaceSlackPath(workspaceId)}/link-choices?${new URLSearchParams({ slackChannelId }).toString()}`;

/** `DELETE` turns one link off (owners and admins). */
export const workspaceSlackLinkPath = (workspaceId: string, linkId: string) =>
  `${workspaceSlackLinksPath(workspaceId)}/${encodeURIComponent(linkId)}`;

/**
 * `POST` puts the Zeke Sync bot in the link's Slack channel ("Add Zeke
 * Sync", owners and admins): a public channel's join with the bot's token,
 * or a private one's invite with the person's own token. The one way back
 * for a bot someone took out in Slack. 404 for any signed-in member of the
 * workspace on a server with `SLACK_BOT=off`.
 */
export const workspaceSlackLinkBotPath = (workspaceId: string, linkId: string) =>
  `${workspaceSlackLinkPath(workspaceId, linkId)}/bot`;

/**
 * "Auto-sync new channels": `PUT` turns it on or off
 * ({@link SetSlackAutoSyncRequest}, owners and admins), `GET` answers the
 * held and auto-synced channels ({@link SlackAutoSyncList}, owners and
 * admins).
 */
export const workspaceSlackAutoSyncPath = (workspaceId: string) =>
  `${workspaceSlackPath(workspaceId)}/auto-sync`;

/**
 * `POST` decides for one held or auto-synced Slack channel, by the
 * Channels tab's `id` ({@link SlackAutoSyncAction}, owners and admins).
 */
export const workspaceSlackAutoSyncChannelPath = (workspaceId: string, slackChannelRowId: string) =>
  `${workspaceSlackAutoSyncPath(workspaceId)}/${encodeURIComponent(slackChannelRowId)}`;

/**
 * Slack DM sync workspace policy: `PUT` flips the workspace's
 * "Let people sync their Slack DMs" switch ({@link SetSlackAllowDmSyncRequest},
 * owners and admins, answering {@link SlackConnection}).
 */
export const workspaceSlackDmsPath = (workspaceId: string) =>
  `${workspaceSlackPath(workspaceId)}/dms`;

/**
 * `POST` turns DM sync on for the signed-in person (any member, guests
 * included, using their own connected Slack account). Answers the
 * connection, or 409 {@link SlackDmScopesMissing} when their Slack account
 * needs the DM scopes first (`dms: true` on `POST workspaceSlackConnectPath`).
 */
export const workspaceSlackDmsStartPath = (workspaceId: string) =>
  `${workspaceSlackDmsPath(workspaceId)}/start`;

/**
 * `POST` turns DM sync off for the signed-in person
 * ({@link StopSlackDmSyncRequest}, keeping copies by default or removing
 * copies for DMs nobody else syncs). Answers the connection.
 */
export const workspaceSlackDmsStopPath = (workspaceId: string) =>
  `${workspaceSlackDmsPath(workspaceId)}/stop`;

/**
 * `POST` stops Slack DM sync for the signed-in person on one conversation
 * (`channelId`), keeping all synced messages in Zeke. Answers {@link SlackDmLinkUpdated}.
 */
export const workspaceSlackDmStopPath = (workspaceId: string, channelId: string) =>
  `${workspaceSlackDmsPath(workspaceId)}/${encodeURIComponent(channelId)}/stop`;

/**
 * `POST` resumes Slack DM sync for the signed-in person on one conversation
 * (`channelId`) after a previous per-DM stop. Answers {@link SlackDmLinkUpdated}.
 */
export const workspaceSlackDmResumePath = (workspaceId: string, channelId: string) =>
  `${workspaceSlackDmsPath(workspaceId)}/${encodeURIComponent(channelId)}/resume`;

/**
 * Slack Connect shared channels:
 * - `PUT`: owners and admins turn shared channels on or off for the workspace
 *   ({@link SetSlackSharedChannelsRequest}, answering {@link SlackConnection}).
 * - `POST`: owners and admins create a new Slack Connect shared channel and
 *   send its external invite ({@link CreateSlackSharedChannelRequest},
 *   answering {@link SlackSharedChannelCreated}).
 * 404 on a server with `SLACK_BOT=off`.
 */
export const workspaceSlackSharedChannelsPath = (workspaceId: string) =>
  `${workspaceSlackPath(workspaceId)}/shared-channels`;

/** `POST` finishes a connection with the finish code, with the starter's own session. */
export const slackConnectFinishPath = "/api/slack/connect/finish";

/** Where Slack sends the browser back after the person approves: the app's redirect URL. */
export const slackOAuthCallbackPath = "/api/slack/oauth/callback";

/** Where Slack sends its events: the app's request URL. */
export const slackEventsPath = "/api/slack/events";

/**
 * What a connection is for. `workspace` connects the Zeke workspace (and
 * the connecting admin's own account with it); `own` connects only the
 * person's own account, once the workspace is connected.
 */
export const SlackConnectPurpose = Schema.Literals(["workspace", "own"]);

export type SlackConnectPurpose = typeof SlackConnectPurpose.Type;

/** The JSON body of `POST workspaceSlackConnectPath`. */
export const StartSlackConnectRequest = Schema.Struct({
  purpose: SlackConnectPurpose,
  /**
   * Which app the server's page opens at the end, by its name in
   * `appLinkScheme`: `development` for a desktop development run, `mobile`
   * or `mobile-development` for the mobile app. The name predates the
   * mobile app.
   */
  desktopBuild: Schema.Literals(appBuilds),
  /**
   * Also ask Slack for `emoji:read` (an optional scope), for an owner's or
   * admin's import of the workspace's custom emoji (`CustomEmoji.ts`):
   * only the importing person's connection asks, so nobody else connects
   * again. Ignored for anyone else, and by a server from before it.
   */
  emoji: Schema.optionalKey(Schema.Boolean),
  /**
   * Also ask Slack for the optional DM scopes (`im:read`, `mpim:read`,
   * `im:history`, `mpim:history`, plus `im:write` and `mpim:write` when
   * `SLACK_READ_MARKS` is not `off`), for this person's own DM sync
   * (`purpose: "own"` only): nobody else reconnects. Ignored for a
   * `workspace` connection, and by a server from before it.
   */
  dms: Schema.optionalKey(Schema.Boolean),
  /**
   * Also ask Slack for the incremental Slack Connect bot scopes
   * (`conversations.connect:write`, `conversations.connect:manage`,
   * `channels:manage`, `groups:write`) on a `workspace` connection
   * (`SLACK_BOT=on`), and enable shared channels once finished with those
   * scopes. Ignored for `own`, when `SLACK_BOT=off`, and by a server from
   * before it.
   */
  sharedChannels: Schema.optionalKey(Schema.Boolean),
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

/** The Zeke Sync bot of a workspace's Slack connection: never approved, ready, or its token gone. */
export const slackBotStates = ["none", "ready", "revoked"] as const;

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
      /**
       * The Zeke Sync bot, which posts for people with no connected Slack
       * account: `none` (never approved), `ready`, or `revoked` (its token
       * went: Slack ended it, this server can no longer read it, or the
       * connection ended), and who approved it, while ready (left out once
       * that user is deleted). Left out entirely by a server with
       * `SLACK_BOT=off`, and by one before the bot: then nothing may
       * promise the bot. Optional, so such an answer still reads.
       */
      bot: Schema.optionalKey(
        Schema.Struct({
          state: Schema.Literals(slackBotStates),
          approvedByName: Schema.optionalKey(Schema.String),
        }),
      ),
      /**
       * Whether this member may approve Zeke Sync in Slack ("Approve Zeke
       * Sync in Slack", which connects the workspace again to the same
       * Slack workspace, asking for the bot): an owner or admin of a
       * connected workspace on a server with `SLACK_BOT=on`. Left out
       * otherwise.
       */
      canApproveBot: Schema.optionalKey(Schema.Literal(true)),
      /**
       * "Auto-sync new channels", while connected: whether it is on, and
       * whether this member may turn it off or on (an owner or admin).
       * Left out by a server before it, and while disconnected.
       */
      autoSync: Schema.optionalKey(
        Schema.Struct({
          on: Schema.Boolean,
          canChange: Schema.optionalKey(Schema.Literal(true)),
        }),
      ),
      /**
       * "Let people sync their Slack DMs", while connected: whether members
       * may turn DM sync on for themselves, and whether this member may
       * change it (an owner or admin). Left out by a server before it, and
       * while disconnected.
       */
      dmSync: Schema.optionalKey(
        Schema.Struct({
          allowed: Schema.Boolean,
          canChange: Schema.optionalKey(Schema.Literal(true)),
        }),
      ),
      /**
       * "Shared channels (Slack Connect)", while connected on a server with
       * `SLACK_BOT=on`: whether shared channels are enabled for this workspace,
       * whether the Zeke Sync bot currently holds the required Slack Connect
       * scopes, and whether this member may change the setting (an owner or
       * admin). Left out when `SLACK_BOT=off`, while disconnected, and by a
       * server before it.
       */
      sharedChannels: Schema.optionalKey(
        Schema.Struct({
          enabled: Schema.Boolean,
          hasScopes: Schema.Boolean,
          canChange: Schema.optionalKey(Schema.Literal(true)),
        }),
      ),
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
      /**
       * Whether Zeke marks Slack read as this person when they read a
       * linked channel in Zeke (`slackReadMarkStates`). Optional, so an
       * answer from a server before read marks still reads.
       */
      readMarks: Schema.optionalKey(Schema.Literals(slackReadMarkStates)),
      /**
       * Whether this connected account granted a scope that invites the
       * Zeke Sync bot to a private channel it is in (`grantsBotInvites`),
       * so linking one adds the bot. Only from a server with
       * `SLACK_BOT=on`; left out otherwise.
       */
      invitesBot: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  /**
   * The people Zeke read from the Slack workspace, or `null` while it was
   * never connected. Optional, so an answer from a server before it still
   * reads.
   */
  people: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        /** When Zeke last finished reading them, or `null` before the first read finished. */
        readAt: Schema.NullOr(Schema.DateTimeUtcFromString),
        /** How many the People tab lists; `null` for a guest, who does not see it. */
        count: Schema.NullOr(Schema.Int),
        /**
         * How many the Members tab lists (its roster) and the Apps tab, each
         * `null` for a guest. Optional: a server before them leaves them out.
         */
        members: Schema.optionalKey(Schema.NullOr(Schema.Int)),
        apps: Schema.optionalKey(Schema.NullOr(Schema.Int)),
        /** Whether one of them is matched to the person asking (by email, their own account or an admin). */
        ownPersonFound: Schema.Boolean,
      }),
    ),
  ),
  /**
   * The Slack channels Zeke read, or `null` while it was never connected:
   * how many the Channels tab lists, `null` for a guest, who does not see
   * it. Optional, so an answer from a server before it still reads.
   */
  channels: Schema.optionalKey(Schema.NullOr(Schema.Struct({ count: Schema.NullOr(Schema.Int) }))),
  /**
   * This member's own Slack DM sync state and progress (`null` while the
   * workspace is not connected). Optional, so an answer from a server
   * before it still reads.
   */
  dmSync: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        state: Schema.Literals(slackDmSyncStates),
        revokedReason: Schema.NullOr(Schema.Literals(slackDmRevokedReasons)),
        hasScopes: Schema.Boolean,
        discovering: Schema.Boolean,
        totalConversations: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
        syncedConversations: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
        removingConversations: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      }),
    ),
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
 * `POST workspaceSlackAccountReadsPath`: how many channels the server read
 * from Slack, and in how many the read position moved (each move also
 * tells the person's apps `ChannelRead`).
 */
export const SlackReadsChecked = Schema.TaggedStruct("SlackReadsChecked", {
  checked: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  moved: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export type SlackReadsChecked = typeof SlackReadsChecked.Type;

/**
 * How a Slack person is matched to a member: by the same email, because
 * the member connected that person's Slack account, or by an admin's hand.
 */
export const SlackMatchKind = Schema.Literals(["email", "account", "admin"]);

export type SlackMatchKind = typeof SlackMatchKind.Type;

/** A Slack person's id in Zeke: the row's own UUID, never a Slack id. */
export const SlackPersonId = Schema.String.check(Schema.isUUID());

/**
 * One person Zeke read from Slack, as the People tab shows them. Never
 * their email, and no Slack id: `id` is Zeke's own.
 */
export const SlackPerson = Schema.Struct({
  id: Schema.String,
  /** Their Slack name: the display name, else the full name, else Slack's handle. */
  name: Schema.String,
  /** `app` for a Slack app or bot, shown with a square picture and a tag. */
  kind: Schema.Literals(["person", "app"]),
  /** For someone of another company (a shared channel), that company's name when Slack said it. */
  company: Schema.NullOr(Schema.String),
  /** Whether they are of another company: never matched to a member. */
  external: Schema.Boolean,
  /** The member they are matched to, or `null` for "Not in Zeke". */
  match: Schema.NullOr(
    Schema.Struct({ userId: Schema.String, name: Schema.String, how: SlackMatchKind }),
  ),
  /** An owner or admin said "Not in Zeke" for them: nothing matches them by itself. */
  pinned: Schema.Boolean,
  /**
   * Matched to no member, with a live Zeke invite link an owner or admin
   * made for them from their row ("Invited"). Optional: a server before it
   * leaves it out.
   */
  invited: Schema.optionalKey(Schema.Boolean),
  /**
   * Whether Slack marks this person as a Slack guest (single- or
   * multi-channel). Optional: a server before it leaves it out.
   */
  isGuest: Schema.optionalKey(Schema.Boolean),
  /**
   * Whether Zeke has a confirmed Slack email on file for this person (so an
   * owner or admin can email them an invite). Sent only to owners and admins.
   */
  hasEmail: Schema.optionalKey(Schema.Boolean),
  /**
   * The newest live email invite id for this Slack person while unmatched
   * (so an owner or admin can resend it). Sent only to owners and admins.
   */
  emailInviteId: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export type SlackPerson = typeof SlackPerson.Type;

/**
 * The people tab a page lists (`?tab=`): the connected Slack workspace's
 * own active members and Slack guests (`members`: no app, no one of another
 * company, no unjoined invitee, no one deactivated) or its apps and bots
 * (`apps`).
 */
export const SlackPeopleTab = Schema.Literals(slackPeopleTabs);

export type SlackPeopleTab = typeof SlackPeopleTab.Type;

/**
 * The Members tab's filter (`?filter=`): everyone on it, those matched to
 * a member (`inZeke`), those with a live invite link made for them and no
 * match (`invited`), or the rest (`notInZeke`).
 */
export const SlackMembersFilter = Schema.Literals(slackMembersFilters);

export type SlackMembersFilter = typeof SlackMembersFilter.Type;

/**
 * Which people tab a search is of: Members with its filter, or Apps, which
 * has none. The desktop app's IPC and view carry it whole.
 */
export const SlackPeopleShow = Schema.Union([
  Schema.Struct({ tab: Schema.Literal("members"), filter: SlackMembersFilter }),
  Schema.Struct({ tab: Schema.Literal("apps") }),
]);

export type SlackPeopleShow = typeof SlackPeopleShow.Type;

/** How many the Members tab's filter holds for each choice, over the whole roster. */
export const SlackMembersCounts = Schema.Struct({
  all: Schema.Int,
  inZeke: Schema.Int,
  invited: Schema.Int,
  notInZeke: Schema.Int,
});

export type SlackMembersCounts = typeof SlackMembersCounts.Type;

/** `GET workspaceSlackPeoplePath`: one page of people, by name. */
export const SlackPeoplePage = Schema.TaggedStruct("SlackPeoplePage", {
  people: Schema.Array(SlackPerson),
  /** The cursor of the next page, or `null` for the last one. */
  nextCursor: Schema.NullOr(Schema.String),
  /** Every member matched to someone, so a match picker offers only the others. */
  matchedUserIds: Schema.Array(Schema.String),
  /**
   * The tab the page lists, as the request named it: left out for a
   * request with no `tab`, and by a server before tabs, which then lists
   * every person whatever was asked.
   */
  tab: Schema.optionalKey(SlackPeopleTab),
  /** On the Members tab's first page: how many each filter choice holds. */
  counts: Schema.optionalKey(SlackMembersCounts),
});

export type SlackPeoplePage = typeof SlackPeoplePage.Type;

/** A member's user id in a request: never empty, never a NUL (Postgres refuses one). */
const RequestUserId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(255),
  Schema.makeFilter((value: string) => (value.includes("\u0000") ? "No NUL." : undefined)),
);

/**
 * The JSON body of `PUT workspaceSlackPersonMatchPath`, an owner's or
 * admin's choice: a member (`member`), "Not in Zeke" (`notInZeke`, which
 * nothing overrides by itself), or "Match automatically" (`automatic`,
 * which takes their earlier choice away so the person's own Slack account
 * or email matches them again). A choice that changes nothing is
 * answered and writes nothing: choosing the member already matched keeps
 * how they were matched.
 */
export const MatchSlackPersonRequest = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("member"), userId: RequestUserId }),
  Schema.Struct({ kind: Schema.Literal("notInZeke") }),
  Schema.Struct({ kind: Schema.Literal("automatic") }),
]);

export type MatchSlackPersonRequest = typeof MatchSlackPersonRequest.Type;

/**
 * `PUT workspaceSlackPersonMatchPath`: the person as they are now, and
 * every member matched to someone after the choice (a member it took the
 * person from may be matched to someone else at once). `matchedUserIds`
 * is missing from a server before it, so an app then loads the people
 * again.
 */
export const SlackPersonMatched = Schema.TaggedStruct("SlackPersonMatched", {
  person: SlackPerson,
  matchedUserIds: Schema.optional(Schema.Array(Schema.String)),
});

export type SlackPersonMatched = typeof SlackPersonMatched.Type;

/** Why a linked channel needs attention (`slackChannelLimits.ts` has the words). */
export const SlackLinkAttention = Schema.Literals(slackLinkAttentions);

/** Why Zeke turned a channel's link off (`slackChannelLimits.ts` has the words). */
export const SlackUnlinkReason = Schema.Literals(slackUnlinkReasons);

/**
 * One Slack channel Zeke read, as the Channels tab shows it. No Slack id:
 * `id` is Zeke's own, and it is what a link names.
 */
export const SlackChannel = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  isPrivate: Schema.Boolean,
  /** Shared with another company (Slack Connect): the tab tags it. */
  isShared: Schema.Boolean,
  isArchived: Schema.Boolean,
  /** How many people are in it in Slack, when Slack said. */
  memberCount: Schema.NullOr(Schema.Int),
  /** Its active link, or `null` for "Not linked". */
  link: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      /**
       * The Zeke channel, or `null` when the person asking cannot see it
       * (a private channel they are not in).
       */
      channel: Schema.NullOr(
        Schema.Struct({ id: ChannelId, name: Schema.String, visibility: ChannelVisibility }),
      ),
      /** Why it needs attention, or `null` for none. */
      attention: Schema.NullOr(SlackLinkAttention),
      /** How its history copy stands, or `null` for none; missing from a server before it. */
      history: Schema.optionalKey(Schema.NullOr(SlackHistory)),
      /**
       * Where the Zeke Sync bot stands in the Slack channel
       * (`@zeke/shared/slackBot`). Only from a server with `SLACK_BOT=on`
       * whose Zeke Sync is approved (its bot ready); left out otherwise,
       * and by a server before it, so nothing promises the bot.
       */
      bot: Schema.optionalKey(Schema.Literals(slackBotChannelStates)),
      /**
       * Whether the person asking may press "Add Zeke Sync" for it: an
       * owner or admin, the bot not in it, and for a private channel their
       * own connected Slack account in it with a scope that invites
       * (`grantsBotInvites`). Left out otherwise.
       */
      canAddBot: Schema.optionalKey(Schema.Literal(true)),
      /**
       * Latest Slack Connect external invite sent from Zeke for this link, or
       * `null` for none; missing from a server before it.
       */
      sharedInvite: Schema.optionalKey(Schema.NullOr(SlackSharedInvite)),
    }),
  ),
  /**
   * With no link: why Zeke turned its link off, or `null` when nobody did
   * (never linked, or unlinked by an admin or a disconnect).
   */
  unlinkedReason: Schema.NullOr(SlackUnlinkReason),
  /**
   * What auto-sync did with it, while there is something to say: `held`,
   * waiting for an owner or admin because a Zeke channel has its name
   * (`name`, "#name already exists in Zeke"; `canLink` when "Link to it"
   * may work for the person asking: that channel is theirs to see, of the
   * same visibility, in no other link), or `synced`, linked by auto-sync
   * while that link is on ("New from Slack", linked automatically at `at`;
   * `canUndo` while an owner or admin may still remove it: nothing was
   * written in it from Zeke). `at` is ISO 8601. Left out otherwise, and
   * by a server before auto-sync. `canLink` and `canUndo` come only in
   * {@link SlackAutoSyncList} (each costs a statement), never on the
   * Channels tab's pages.
   */
  autoSync: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({
        state: Schema.Literal("held"),
        reason: Schema.Literals(slackAutoSyncHeldReasons),
        name: Schema.String,
        at: Schema.String,
        canLink: Schema.optionalKey(Schema.Literal(true)),
        /**
         * For a private Slack channel "Link to it" may link: the people
         * of the Zeke channel who are not in the Slack channel (by their
         * own connected account, or a match by their account or email)
         * and would newly see its copied Slack history: how many, the
         * first names (`slackAutoSyncNewlySeeNamesMax`), and the `key`
         * of that set, which the link must send back
         * (`confirmNewlySee`). Left out when nobody would.
         */
        wouldNewlySee: Schema.optionalKey(
          Schema.Struct({
            count: Schema.Number,
            names: Schema.Array(Schema.String),
            key: Schema.String,
          }),
        ),
      }),
      Schema.Struct({
        state: Schema.Literal("synced"),
        at: Schema.String,
        canUndo: Schema.optionalKey(Schema.Literal(true)),
      }),
    ]),
  ),
});

export type SlackChannel = typeof SlackChannel.Type;

/** `GET workspaceSlackChannelsPath`: one page of Slack channels, by name. */
export const SlackChannelsPage = Schema.TaggedStruct("SlackChannelsPage", {
  channels: Schema.Array(SlackChannel),
  /** The cursor of the next page, or `null` for the last one. */
  nextCursor: Schema.NullOr(Schema.String),
});

export type SlackChannelsPage = typeof SlackChannelsPage.Type;

/**
 * Where a linked Slack channel appears in Zeke: a new channel named after
 * it, or a channel that exists.
 */
export const SlackLinkTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("new") }),
  Schema.Struct({ kind: Schema.Literal("existing"), channelId: Schema.String }),
]);

export type SlackLinkTarget = typeof SlackLinkTarget.Type;

/**
 * The JSON body of `POST workspaceSlackLinksPath`. `slackChannelId` is the
 * `id` of a {@link SlackChannel}, Zeke's own, never Slack's.
 */
export const LinkSlackChannelRequest = Schema.Struct({
  slackChannelId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  target: SlackLinkTarget,
});

export type LinkSlackChannelRequest = typeof LinkSlackChannelRequest.Type;

/** `POST workspaceSlackLinksPath`: the Zeke channel the Slack channel is linked to. */
export const SlackChannelLinked = Schema.TaggedStruct("SlackChannelLinked", {
  linkId: Schema.String,
  channelId: ChannelId,
  /** Whether that channel was made with the link. */
  created: Schema.Boolean,
  /**
   * The Channels tab's row as it is after the link, for the person who
   * linked, or `null` when the tab no longer lists it for them. Missing
   * from a server before it: the app loads the tab again instead.
   */
  channel: Schema.optionalKey(Schema.NullOr(SlackChannel)),
});

export type SlackChannelLinked = typeof SlackChannelLinked.Type;

/**
 * `DELETE workspaceSlackLinkPath`: the channel that is no longer synced,
 * and stays; `null` when the person who unlinked cannot see it (a private
 * channel they are not in).
 */
export const SlackChannelUnlinked = Schema.TaggedStruct("SlackChannelUnlinked", {
  channelId: Schema.NullOr(ChannelId),
  /** The Channels tab's row as it is after the unlink, as {@link SlackChannelLinked} says. */
  channel: Schema.optionalKey(Schema.NullOr(SlackChannel)),
});

export type SlackChannelUnlinked = typeof SlackChannelUnlinked.Type;

/**
 * `POST workspaceSlackLinkBotPath`: the Channels tab's row as it is after
 * the try, for the person who pressed, or `null` when the tab no longer
 * lists it for them. Its `bot` says how the try went.
 */
export const SlackLinkBotAdded = Schema.TaggedStruct("SlackLinkBotAdded", {
  channel: Schema.NullOr(SlackChannel),
});

export type SlackLinkBotAdded = typeof SlackLinkBotAdded.Type;

/** A Zeke channel the link dialog offers, with how many people are in it. */
export const SlackLinkChoice = Schema.Struct({
  id: ChannelId,
  name: Schema.String,
  visibility: Schema.Literals(["public", "private"]),
  memberCount: Schema.Number,
});

export type SlackLinkChoice = typeof SlackLinkChoice.Type;

/**
 * `GET workspaceSlackLinkChoicesPath`: the named channels the person is in
 * that may take the link, by name: in no active link, private ones only
 * for a private Slack channel.
 */
export const SlackLinkChoices = Schema.TaggedStruct("SlackLinkChoices", {
  channels: Schema.Array(SlackLinkChoice),
});

export type SlackLinkChoices = typeof SlackLinkChoices.Type;

/** The JSON body of `PUT workspaceSlackAutoSyncPath`. */
export const SetSlackAutoSyncRequest = Schema.Struct({ on: Schema.Boolean });

export type SetSlackAutoSyncRequest = typeof SetSlackAutoSyncRequest.Type;

/** `GET workspaceSlackAutoSyncPath`: the held channels, and those auto-sync linked, newest first. */
export const SlackAutoSyncList = Schema.TaggedStruct("SlackAutoSyncList", {
  held: Schema.Array(SlackChannel),
  synced: Schema.Array(SlackChannel),
  /**
   * How many held private channels the list leaves out because the
   * person asking is not in them in Slack (nobody but who is in them may
   * decide them), for "1 held private channel you aren't in". Left out
   * for none, and by a server before it.
   */
  heldPrivateUnseen: Schema.optionalKey(Schema.Number),
});

export type SlackAutoSyncList = typeof SlackAutoSyncList.Type;

/**
 * The JSON body of `POST workspaceSlackAutoSyncChannelPath`: for a held
 * channel, `link` ("Link to it": the Zeke channel of its name, merged by
 * time), `create` (a new channel under `name`, which must be free) or
 * `skip` (dismissed, never synced by itself); for an auto-synced one,
 * `undo` (the channel and what it copied leave Zeke, and that Slack
 * channel never syncs by itself again).
 */
export const SlackAutoSyncAction = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("link"),
    /**
     * For a held private channel whose link would let people of the Zeke
     * channel newly see its Slack history: the `key` of the held row's
     * `wouldNewlySee` the person confirmed. Refused
     * ({@link SlackLinkWidensAccess}) when missing, or when the set no
     * longer matches.
     */
    confirmNewlySee: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ kind: Schema.Literal("create"), name: ChannelName }),
  Schema.Struct({ kind: Schema.Literal("skip") }),
  Schema.Struct({ kind: Schema.Literal("undo") }),
]);

export type SlackAutoSyncAction = typeof SlackAutoSyncAction.Type;

/**
 * `POST workspaceSlackAutoSyncChannelPath`: the Zeke channel a `link` or
 * `create` linked (`null` for `skip` and `undo`), and the Channels tab's
 * row after it, `null` when the tab no longer lists it for the person.
 */
export const SlackAutoSyncDone = Schema.TaggedStruct("SlackAutoSyncDone", {
  channelId: Schema.NullOr(ChannelId),
  channel: Schema.NullOr(SlackChannel),
});

export type SlackAutoSyncDone = typeof SlackAutoSyncDone.Type;

/** No such held or auto-synced channel to decide for: decided already, or not theirs to see. */
export class SlackAutoSyncNotFound extends Schema.TaggedError<
  SlackAutoSyncNotFound,
  { readonly brand: unique symbol }
>()("SlackAutoSyncNotFound", { message: Schema.String }) {}

/** Undo refused: someone wrote in the channel from Zeke, or its link changed: it stays. */
export class SlackAutoSyncKept extends Schema.TaggedError<
  SlackAutoSyncKept,
  { readonly brand: unique symbol }
>()("SlackAutoSyncKept", { message: Schema.String }) {}

/**
 * "Link to it" on a held private channel: people of the Zeke channel who
 * are not in the Slack channel would newly see its Slack history, and the
 * request did not confirm that set (`confirmNewlySee`), or it changed
 * since: `count` is how many would now.
 */
export class SlackLinkWidensAccess extends Schema.TaggedError<
  SlackLinkWidensAccess,
  { readonly brand: unique symbol }
>()("SlackLinkWidensAccess", { message: Schema.String, count: Schema.Number }) {}

/** "Link to it": a public Slack channel links only to a public channel there. */
export class SlackLinkNotPublic extends Schema.TaggedError<
  SlackLinkNotPublic,
  { readonly brand: unique symbol }
>()("SlackLinkNotPublic", { message: Schema.String }) {}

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

/**
 * The workspace is not connected to Slack: an owner or admin connects it
 * before anyone connects their own account or the people are read.
 */
export class SlackNotConnected extends Schema.TaggedError<
  SlackNotConnected,
  { readonly brand: unique symbol }
>()("SlackNotConnected", { message: Schema.String }) {}

/** That Slack account is in another Slack workspace than the one connected here. */
export class SlackOtherTeam extends Schema.TaggedError<
  SlackOtherTeam,
  { readonly brand: unique symbol }
>()("SlackOtherTeam", { message: Schema.String }) {}

/**
 * No such Slack person to match: unknown here, or one never matched (an
 * app, or someone of another company). One answer for all.
 */
export class SlackPersonNotFound extends Schema.TaggedError<
  SlackPersonNotFound,
  { readonly brand: unique symbol }
>()("SlackPersonNotFound", { message: Schema.String }) {}

/** That member is matched to another Slack person already: undo that match first. */
export class SlackMatchTaken extends Schema.TaggedError<
  SlackMatchTaken,
  { readonly brand: unique symbol }
>()("SlackMatchTaken", { message: Schema.String }) {}

/**
 * No such Slack channel to link: unknown here, of another Slack workspace,
 * deleted, archived, or no longer seen in Slack. One answer for all.
 */
export class SlackChannelNotFound extends Schema.TaggedError<
  SlackChannelNotFound,
  { readonly brand: unique symbol }
>()("SlackChannelNotFound", { message: Schema.String }) {}

/** That Slack channel, or that Zeke channel, is linked already: turn that link off first. */
export class SlackLinkTaken extends Schema.TaggedError<
  SlackLinkTaken,
  { readonly brand: unique symbol }
>()("SlackLinkTaken", { message: Schema.String }) {}

/** A private Slack channel links only to a private Zeke channel. */
export class SlackLinkNotPrivate extends Schema.TaggedError<
  SlackLinkNotPrivate,
  { readonly brand: unique symbol }
>()("SlackLinkNotPrivate", { message: Schema.String }) {}

/** No such link to turn off: it was turned off already, or never existed. */
export class SlackLinkNotFound extends Schema.TaggedError<
  SlackLinkNotFound,
  { readonly brand: unique symbol }
>()("SlackLinkNotFound", { message: Schema.String }) {}

/** The JSON body of `PUT workspaceSlackDmsPath` (owners and admins). */
export const SetSlackAllowDmSyncRequest = Schema.Struct({ allowed: Schema.Boolean });

export type SetSlackAllowDmSyncRequest = typeof SetSlackAllowDmSyncRequest.Type;

/** The JSON body of `POST workspaceSlackDmsStopPath`. */
export const StopSlackDmSyncRequest = Schema.Struct({ removeCopies: Schema.Boolean });

export type StopSlackDmSyncRequest = typeof StopSlackDmSyncRequest.Type;

/** Answered by `POST workspaceSlackDmStopPath` and `POST workspaceSlackDmResumePath`. */
export const SlackDmLinkUpdated = Schema.TaggedStruct("SlackDmLinkUpdated", {
  changed: Schema.Boolean,
});

export type SlackDmLinkUpdated = typeof SlackDmLinkUpdated.Type;

/** Optional JSON body of `POST workspaceSlackAccountDisconnectPath`. */
export const DisconnectOwnSlackRequest = Schema.Struct({
  removeCopies: Schema.optionalKey(Schema.Boolean),
});

export type DisconnectOwnSlackRequest = typeof DisconnectOwnSlackRequest.Type;

/** An owner or admin turned off Slack DM sync for this workspace. */
export class SlackDmSyncDisabled extends Schema.TaggedError<
  SlackDmSyncDisabled,
  { readonly brand: unique symbol }
>()("SlackDmSyncDisabled", { message: Schema.String }) {}

/**
 * The person's connected Slack account has not granted the DM scopes yet:
 * start personal OAuth with `dms: true`.
 */
export class SlackDmScopesMissing extends Schema.TaggedError<
  SlackDmScopesMissing,
  { readonly brand: unique symbol }
>()("SlackDmScopesMissing", { message: Schema.String }) {}

/**
 * Previous Slack DM copies are still being removed for this person: wait
 * until removal completes before turning DM sync back on.
 */
export class SlackDmSyncRemoving extends Schema.TaggedError<
  SlackDmSyncRemoving,
  { readonly brand: unique symbol }
>()("SlackDmSyncRemoving", { message: Schema.String }) {}

/** The JSON body of `PUT workspaceSlackSharedChannelsPath` (owners and admins). */
export const SetSlackSharedChannelsRequest = Schema.Struct({ enabled: Schema.Boolean });

export type SetSlackSharedChannelsRequest = typeof SetSlackSharedChannelsRequest.Type;

/**
 * The JSON body of `POST workspaceSlackSharedChannelsPath` (owners and admins):
 * creates a new Slack channel (private by default), sends a Slack Connect invite
 * to `recipientEmail`, and links it to a new Zeke channel immediately.
 */
export const CreateSlackSharedChannelRequest = Schema.Struct({
  name: ChannelName,
  visibility: Schema.optionalKey(ChannelVisibility),
  recipientEmail: InviteEmail,
  externalLimited: Schema.optionalKey(Schema.Boolean),
});

export type CreateSlackSharedChannelRequest = typeof CreateSlackSharedChannelRequest.Type;

/** `POST workspaceSlackSharedChannelsPath`: the new linked Zeke channel and its link id. */
export const SlackSharedChannelCreated = Schema.TaggedStruct("SlackSharedChannelCreated", {
  channel: Channel,
  linkId: Schema.String,
});

export type SlackSharedChannelCreated = typeof SlackSharedChannelCreated.Type;

/** Shared channels (Slack Connect) are turned off for this workspace. */
export class SlackSharedChannelsDisabled extends Schema.TaggedError<
  SlackSharedChannelsDisabled,
  { readonly brand: unique symbol }
>()("SlackSharedChannelsDisabled", { message: Schema.String }) {}

/**
 * The Zeke Sync bot is not approved or lacks the required Slack Connect scopes:
 * re-approve Zeke Sync with `sharedChannels: true`.
 */
export class SlackSharedChannelsScopesMissing extends Schema.TaggedError<
  SlackSharedChannelsScopesMissing,
  { readonly brand: unique symbol }
>()("SlackSharedChannelsScopesMissing", { message: Schema.String }) {}

/** Slack Connect requires a paid Slack plan (`paid_only` / `free_team_not_allowed`). */
export class SlackSharedChannelPlanRequired extends Schema.TaggedError<
  SlackSharedChannelPlanRequired,
  { readonly brand: unique symbol }
>()("SlackSharedChannelPlanRequired", { message: Schema.String }) {}

/** Slack policy or workspace restrictions refused creating or sharing the channel. */
export class SlackSharedChannelRestricted extends Schema.TaggedError<
  SlackSharedChannelRestricted,
  { readonly brand: unique symbol }
>()("SlackSharedChannelRestricted", { message: Schema.String }) {}

/** Slack refused the external invite email address (invalid or same workspace). */
export class SlackSharedChannelInvalidEmail extends Schema.TaggedError<
  SlackSharedChannelInvalidEmail,
  { readonly brand: unique symbol }
>()("SlackSharedChannelInvalidEmail", { message: Schema.String }) {}

/** Slack rate-limited creating or inviting the shared channel: try again shortly. */
export class SlackSharedChannelTryLater extends Schema.TaggedError<
  SlackSharedChannelTryLater,
  { readonly brand: unique symbol }
>()("SlackSharedChannelTryLater", { message: Schema.String }) {}

/** Slack refused creating or sharing the channel for another reason. */
export class SlackSharedChannelFailed extends Schema.TaggedError<
  SlackSharedChannelFailed,
  { readonly brand: unique symbol }
>()("SlackSharedChannelFailed", { message: Schema.String }) {}
