import type { SlackReadMarkState } from "@zeke/shared/slackReadMarks";
import {
  applySlackChannelEvent,
  type ChannelAccess,
  findSlackAutoSync,
  endsAutoSyncUndo,
  type ClaimedSlackRevoke,
  claimSlackTokensToRevoke,
  countSlackChannels,
  type Database,
  disconnectOwnSlackAccount,
  disconnectSlackWorkspace,
  type EncryptedSlackToken,
  ensureSlackIcon,
  endSlackConnectAttempt,
  findReadySlackBotOfTeam,
  findSlackAccountToken,
  findSlackBotTarget,
  findSlackBotToken,
  findSlackJobAuthorName,
  findSlackJobToken,
  findSlackChannelRow,
  findSlackConnectFinish,
  findSlackLinkToRead,
  findSlackConnection,
  findSlackPeopleSummary,
  findSlackPersonPicture,
  findWorkspaceMember,
  finishSlackConnect,
  holdSlackConnectResult,
  linkSlackChannel,
  listSlackLinkChoices,
  listDueSlackChannelsReads,
  listDueSlackPeopleReads,
  listSlackChannels,
  listSlackPeople,
  listSlackBotTargets,
  listSlackBotTargetsDue,
  listSlackLinksToRead,
  listSlackReadTokens,
  listStuckSlackHistoryCopies,
  listStuckSlackFiles,
  type FileObjects,
  markSlackAccountDead,
  type ModeratorSlackDelete,
  markSlackLinkBoundaryFailed,
  pauseSlackLinkBoundaryReads,
  markSlackAppUninstalled,
  markSlackBotDead,
  markSlackBotNotInChannel,
  markSlackTokensRevoked,
  matchSlackPerson,
  queueSlackTokenRevoke,
  releaseSlackBotsOfDisconnected,
  requestSlackChannelsRefresh,
  requestSlackPeopleRefresh,
  saveSlackLinkBoundary,
  saveSlackPersonFromEvent,
  settleSlackTokenRevoke,
  slackBotCheckStart,
  type SlackChannelEvent,
  type SlackLinkMade,
  type SlackLinkToRead,
  type SlackJob,
  type SlackReadMarkKey,
  type SlackReadToken,
  type SlackBotGrant,
  type SlackBotTarget,
  type SlackConnectionDetails,
  type SlackPeopleListing,
  type SlackPeopleSummary,
  slackRevokeGiveUpDays,
  spendSlackConnectState,
  startSlackConnectAttempt,
  sweepSlackConnectAttempts,
  unlinkSlackChannel,
  type WorkspaceMember,
} from "@zeke/db";
import {
  ChannelNameTaken,
  ChannelNotFound,
  type ChannelVisibility,
  type DesktopBuild,
  type InvalidWorkspaceRequest,
  type LinkSlackChannelRequest,
  MemberNotFound,
  SlackAccountNeeded,
  SlackAlreadyConnected,
  SlackChannelNotFound,
  type SlackChannel,
  type SlackChannelsPage,
  type SlackLinkChoices,
  type SlackConnection,
  SlackConnectNotFound,
  type SlackConnectStarted,
  type SlackDmScopesMissing,
  type SlackDmSyncDisabled,
  type SlackDmSyncRemoving,
  type SlackEmojiImport,
  type SlackEmojiScopeMissing,
  type SlackEmojiTryLater,
  type SlackNotConnected,
  type SlackNotSetUp,
  SlackLinkNotFound,
  type SlackLinkNotPrivate,
  type SlackLinkNotPublic,
  type SlackLinkTaken,
  SlackMatchTaken,
  type SlackAutoSyncAction,
  type SlackAutoSyncList,
  SlackOtherTeam,
  type MatchSlackPersonRequest,
  type SlackPeoplePage,
  type SlackPerson,
  SlackPersonNotFound,
  SlackTeamTaken,
  SlackTooManyAttempts,
  type StartSlackConnectRequest,
  WorkspaceActionNotAllowed,
  type WorkspaceNotFound,
  type WorkspacesUnavailable,
} from "@zeke/shared";
import { canImportSlackEmoji, canManageSlack } from "@zeke/shared/workspacePermissions";
import { grantsBotInvites, slackBotUsername } from "@zeke/shared/slackBot";
import { slackIconPath } from "@zeke/shared/slackIcons";
import { Context, DateTime, Duration, Effect, Option, Redacted, Result } from "effect";
import type { SignedInUser } from "./Auth.ts";
import { decodePeopleCursor, encodePeopleCursor } from "./slack/peopleCursor.ts";
import {
  linkNotPrivate,
  linkNotPublic,
  linkTaken,
  notConnected,
  notSetUp,
  slackChannelNotFound,
  zekeChannelNotFound,
} from "./slack/slackRefusals.ts";
import {
  type AutoSyncActed,
  type AutoSyncActFailure,
  makeSlackAutoSync,
  mergeChanges,
} from "./slack/slackAutoSync.ts";
import {
  defaultPeopleReadSettings,
  makePeopleReader,
  type PeopleReadOutcome,
  type PeopleReadSettings,
} from "./slack/peopleRead.ts";
import {
  type ChannelsReadSettings,
  defaultChannelsReadSettings,
  makeChannelsReader,
} from "./slack/slackChannelsRead.ts";
import { decodeChannelsCursor, encodeChannelsCursor } from "./slack/channelsCursor.ts";
import {
  makeSlackApi,
  type SlackCallFailure,
  slackFailureName,
  type SlackPostIdentity,
  SlackMissingScope,
  SlackNotInChannel,
  SlackRateLimited,
  SlackRefused,
  SlackTokenRevoked,
  SlackUnavailable,
} from "./slack/slackApi.ts";
import { generateOneTimeValue, hashOneTimeValue } from "./oneTimeValues.ts";
import {
  grantsEmojiRead,
  grantsReadMarks,
  slackAuthorizeUrl,
  slackBotScopes,
  slackRedirectUri,
  slackUserScopesToAsk,
} from "./slack/slackOAuth.ts";
import { isSlackSigned } from "./slack/slackSignature.ts";
import {
  decryptToken,
  encryptToken,
  importTokenKey,
  type TokenKey,
  type TokenOwner,
  type UserTokenOwner,
} from "./slack/slackTokens.ts";
import {
  databaseFailures,
  runOn,
  workspaceActionNotAllowed,
  workspacesUnavailable,
  writeFailures,
} from "./Workspaces.ts";
import { toPersonInput } from "./slack/slackUsers.ts";
import { Rooms } from "./Rooms.ts";
import { RoutingNotes } from "./RoutingNotes.ts";
import { makeSlackInbox } from "./slack/slackInbox.ts";
import { makeBotMembership } from "./slack/slackBotMembership.ts";
import { makeModeratorSlackDelete } from "./slack/slackModeratorDeletes.ts";
import {
  defaultHistorySettings,
  type HistorySettings,
  type HistoryStepResult,
  makeSlackHistory,
} from "./slack/slackHistory.ts";
import { type InboxResult, makeSlackInbound } from "./slack/slackInbound.ts";
import { makeSlackOutbound, type OutboundResult } from "./slack/slackOutbound.ts";
import {
  makeSlackReadMarks,
  type ReadMarkResult,
  type ReadsFromSlack,
} from "./slack/slackReadMarks.ts";
import type { SlackWork } from "./slack/slackWork.ts";
import { type FileCopyTiming, type FileStepResult, makeSlackFiles } from "./slack/slackFiles.ts";
import {
  makeSlackFileDownloads,
  type SlackFileDownload,
  type SlackFileDownloadFailure,
  type SlackFileDownloadTiming,
} from "./slack/slackFileDownloads.ts";
import { makeReadAsBot } from "./slack/slackBotReads.ts";
import { type SlackFileReaderSource, slackFileReaderSources } from "./slack/slackFileReaders.ts";
import { FileStore, fileKeys } from "./FileStore.ts";
import { MessageFiles } from "./MessageFiles.ts";
import { deleteFileObjects } from "./files/fileRemoval.ts";
import type { Picture } from "./otherSiteFetch.ts";
import { makeSlackIcons } from "./slack/slackIcons.ts";
import { noPictureCache, type PictureCache } from "./pictureCache.ts";
import type { LinkPreviews } from "./LinkPreviews.ts";
import { type EmojiImportStepResult, makeSlackEmojiImport } from "./slack/slackEmojiImport.ts";
import { asksDmScopes, dmSyncDisabled, makeSlackDmSync } from "./slack/slackDmSync.ts";
import {
  type DmPromotionStepResult,
  makeSlackDmDiscovery,
  type UnseenDmOutcome,
} from "./slack/slackDmDiscovery.ts";
import { type DmRemovalStepResult, makeSlackDmRemoval } from "./slack/slackDmRemoval.ts";
import type { SlackDmPromotionTarget, SlackDmRemovalTarget } from "./slack/slackDmRules.ts";
import { tellCustomEmojiChanged } from "./tellRooms.ts";

/**
 * What a server with the Slack app set up holds: the app's three secrets,
 * the token key's 32 bytes, and whether it asks for the optional scopes of
 * read marks (`slackSetUp.ts` reads them).
 */
export interface SlackSetUp {
  readonly clientId: Redacted.Redacted;
  readonly clientSecret: Redacted.Redacted;
  readonly signingSecret: Redacted.Redacted;
  readonly tokenKeyBytes: Uint8Array;
  readonly askReadMarks: boolean;
  /** `SLACK_BOT=on`: the bot's scopes are asked for and Zeke Sync can be approved. */
  readonly botOn: boolean;
}

/**
 * How Slack's return to the callback page ended, for the page to say:
 *
 * - `ready`: the connection is held; the page shows `finishCode` and the
 *   Zeke workspace's name, and opens the app of `desktopBuild` with the
 *   code and the attempt's id.
 * - `expired`: the state is unknown, spent or expired (or the attempt's
 *   person left meanwhile).
 * - `refused`: the person cancelled at Slack, or Slack refused the code.
 * - `unavailable`: Slack or the database could not be reached.
 * - `not-set-up`: this server has no Slack app.
 */
export type SlackCallbackOutcome =
  | {
      readonly kind: "ready";
      readonly finishCode: string;
      readonly attemptId: string;
      readonly desktopBuild: DesktopBuild;
      /** The Zeke workspace the code connects, so a person can tell it is not theirs. */
      readonly workspaceName: string;
      /** What the code connects: the workspace, or the reader's own Slack account in it. */
      readonly purpose: "workspace" | "own";
    }
  | { readonly kind: "expired" | "refused" | "unavailable" | "not-set-up" };

const connectNotFound = new SlackConnectNotFound({
  message: "This code does not work. Start connecting Slack again.",
});

const teamTaken = new SlackTeamTaken({
  message: "That Slack workspace is connected to another Zeke workspace.",
});

const alreadyConnected = new SlackAlreadyConnected({
  message: "This workspace is connected to another Slack workspace. Disconnect it first.",
});

const accountInUse = new WorkspaceActionNotAllowed({
  message: "That Slack account is already connected for another person in this workspace.",
});

const tooManyAttempts = new SlackTooManyAttempts({
  message:
    "Several Slack connections are waiting to finish. Finish one, or start again in ten minutes.",
});

const otherTeam = new SlackOtherTeam({
  message: "That Slack account is in a different Slack workspace.",
});

const personNotFound = new SlackPersonNotFound({ message: "No such person from Slack." });

/** No such person, no picture, or one Zeke will not serve: one answer for all. */
const noPicture = new SlackPersonNotFound({ message: "No picture of that person from Slack." });

const matchTaken = new SlackMatchTaken({
  message: "That member is matched to another person from Slack. Undo that match first.",
});

const matchMemberNotFound = new MemberNotFound({
  message: "That person is not a member of this workspace.",
});

const linkNotFound = new SlackLinkNotFound({ message: "That channel is no longer linked." });

const channelNameTaken = new ChannelNameTaken({
  message: "Every name Zeke tried for the new channel is taken. Link an existing channel instead.",
});

/**
 * A workspace whose room hears `SlackChanged`, and whether the change
 * touched what the channel list says of a channel's link (a link made or
 * turned off, a linked channel renamed or given a new id): only then do
 * the apps load their channels again.
 */
export interface SlackChange {
  readonly workspaceId: string;
  readonly linksChanged: boolean;
  /**
   * People whose channels changed with it (auto-sync put them in a new
   * channel): their routing notes are read again, for the workspace, as
   * after any channel write (`tellSlackChange`).
   */
  readonly notesFor?: ReadonlyArray<string>;
  /**
   * The private channels whose people changed with it (a channel
   * auto-sync made following Slack's members): everyone in them hears
   * their people list changed.
   */
  readonly peopleChangedIn?: ReadonlyArray<string>;
}

/**
 * Slack's `channel_created` (https://docs.slack.dev/reference/events/channel_created):
 * a public channel was created. Only Slack's answer to `conversations.info`
 * says what it is.
 */
export interface SlackChannelCreated {
  readonly kind: "created";
  readonly slackChannelId: string;
  /** Who the event says created it: their connected account asks first, and is in it. */
  readonly creatorSlackUserId?: string;
}

/**
 * How long a read of Slack's people runs after a request (a connect, a
 * Refresh): within the 10 seconds `Rooms.inBackground` gives work after a
 * request. The hourly sweep goes on with what is left.
 */
const backgroundReadBudget = Duration.seconds(8);

/** How long the sweep reads each workspace's people, and how many workspaces a run takes. */
const sweepReadBudget = Duration.seconds(30);
const sweepReadsPerRun = 10;

/**
 * How many links with no boundary yet one sweep reads, oldest first: one
 * `conversations.history` call each (more only when a token fails).
 */
const sweepLinksPerRun = 20;

/**
 * How many connected accounts one boundary read tries, inside the link's
 * request or the sweep: each try is a call to Slack, and a link request
 * should not wait on dozens. The sweep tries again the next hour.
 */
export const boundaryReadersAtMost = 3;

/**
 * The accounts one boundary read tries, from `candidates` in their order
 * of preference: at most {@link boundaryReadersAtMost}, starting `turn`
 * places in and wrapping round, so the sweep's next hour tries others
 * than the hour before when there are more.
 */
export const boundaryReadersOf = <T>(candidates: ReadonlyArray<T>, turn: number) => {
  const start = candidates.length === 0 ? 0 : (turn * boundaryReadersAtMost) % candidates.length;
  return [...candidates.slice(start), ...candidates.slice(0, start)].slice(
    0,
    boundaryReadersAtMost,
  );
};

/** How long a try to revoke a token waits before the next, after its `tries`-th failure. */
export const revokeRetrySeconds = (tries: number) =>
  Math.min(60 * 2 ** Math.max(tries - 1, 0), 6 * 60 * 60);

/** The longest `state` or `code` the callback reads from the address; Slack's are far shorter. */
const callbackValueMaxLength = 1024;

/**
 * How many linked channels the bot is put in after Zeke Sync is approved,
 * within the background's time after the request: a join or an invite
 * each. The sweep takes the public ones left, and marks the private ones
 * for a person to add.
 */
const approvalTargetsAtMost = 20;

/** How many linked channels one hourly sweep puts the bot in. */
const sweepBotTargetsPerRun = 20;

/** The most history copies one hourly sweep sends the history queue again. */
const historySweepCopies = 50;

/** The most messages whose Slack files one hourly sweep sends the file copy again. */
const filesSweepMessages = 100;

/** The name shown when Slack named no workspace in either answer. */
const unnamedTeam = "Your Slack workspace";

/** The answer's shape from our rows. */
const toConnection = (input: {
  readonly available: boolean;
  readonly readMarksOn: boolean;
  readonly details: SlackConnectionDetails;
  readonly people: SlackPeopleSummary | null;
  readonly channelCount: number | null | undefined;
  /** With `SLACK_BOT=on`: whether this member may approve the bot. `null` leaves the bot out. */
  readonly botView: { readonly canApprove: boolean } | null;
  /** "Auto-sync new channels" while connected, and whether this member may change it; `null` leaves it out. */
  readonly autoSync: { readonly on: boolean; readonly canChange: boolean } | null;
  /** Whether this member may change workspace-level Slack switches (`canManageSlack`). */
  readonly canManage: boolean;
}): SlackConnection => {
  const { available, readMarksOn, details, people, channelCount, botView, autoSync, canManage } =
    input;
  return {
    _tag: "SlackConnection",
    available,
    channels: channelCount === undefined ? null : { count: channelCount },
    ...(details.dmSync === null ? {} : { dmSync: details.dmSync }),
    people:
      people === null
        ? null
        : {
            readAt: people.readAt === null ? null : DateTime.fromDateUnsafe(people.readAt),
            count: people.count,
            members: people.members,
            apps: people.apps,
            ownPersonFound: people.ownPersonFound,
          },
    workspace:
      details.workspace === null
        ? null
        : {
            teamName: details.workspace.teamName,
            status: details.workspace.status,
            connectedByName: details.workspace.connectedByName,
            connectedAt: DateTime.fromDateUnsafe(details.workspace.connectedAt),
            disconnectedBy: details.workspace.disconnectedBy,
            ...(autoSync === null
              ? {}
              : {
                  autoSync: {
                    on: autoSync.on,
                    ...(autoSync.canChange ? { canChange: true as const } : {}),
                  },
                }),
            ...(details.workspace.status === "connected"
              ? {
                  dmSync: {
                    allowed: details.workspace.allowDmSync,
                    ...(canManage ? { canChange: true as const } : {}),
                  },
                }
              : {}),
            // Only with `SLACK_BOT=on`: with it off nothing may promise the bot.
            ...(botView === null
              ? {}
              : {
                  bot: {
                    state: details.workspace.botState,
                    ...(details.workspace.botApprovedByName === null
                      ? {}
                      : { approvedByName: details.workspace.botApprovedByName }),
                  },
                  ...(botView.canApprove && details.workspace.status === "connected"
                    ? { canApproveBot: true }
                    : {}),
                }),
          },
    account:
      details.account === null
        ? null
        : {
            status: details.account.status,
            revokedReason: details.account.revokedReason,
            connectedAt: DateTime.fromDateUnsafe(details.account.connectedAt),
            readMarks: readMarkStateOf(readMarksOn, details.account),
            // Only with `SLACK_BOT=on`: the link dialog says a private
            // channel's link adds the bot only when it can.
            ...(botView !== null &&
            details.account.status === "connected" &&
            grantsBotInvites(details.account.scopes)
              ? { invitesBot: true }
              : {}),
          },
  };
};

/** Whether read marks are on for an account, as Settings › Slack says it. */
const readMarkStateOf = (
  readMarksOn: boolean,
  account: NonNullable<SlackConnectionDetails["account"]>,
): SlackReadMarkState => {
  if (!readMarksOn) {
    return "server-off";
  }
  if (!grantsReadMarks(account.scopes)) {
    return "not-granted";
  }
  return account.readMarksRefused ? "refused" : "on";
};

/** Logs a failed Slack call by its tag only (never a token, name or id). */
const logSlackFailure = (what: string, failure: SlackCallFailure) =>
  Effect.logWarning(`${what} failed at Slack: ${slackFailureName(failure)}.`);

/**
 * What the callback page says for a failed Slack call: `unavailable` when
 * trying again later can help, `refused` otherwise. Every kind is named,
 * so a new kind of failure does not compile until it is placed here.
 */
const callbackOutcomeOf = (failure: SlackCallFailure): "unavailable" | "refused" => {
  if (failure instanceof SlackUnavailable || failure instanceof SlackRateLimited) {
    return "unavailable";
  }
  if (
    failure instanceof SlackRefused ||
    failure instanceof SlackTokenRevoked ||
    failure instanceof SlackMissingScope ||
    failure instanceof SlackNotInChannel
  ) {
    return "refused";
  }
  return failure satisfies never;
};

/** A failed query of the callback, logged by category: the page says try later. */
const callbackQueryFailed = (what: string) =>
  Effect.logWarning(`A Slack connection query failed: ${what}`).pipe(
    Effect.as({ kind: "unavailable" } as const),
  );

/**
 * The Slack bridge's server side: a workspace's connection and the steps
 * that make and end it (`slackConnections.ts` in `@zeke/db` says the
 * rules), Slack's signed events, and the sweep. `Server.ts` picks the
 * implementation, and tests provide their own Slack (`test/fakeSlack.ts`).
 * Failed queries are logged by category only (`databaseFailures`), failed
 * Slack calls by tag.
 */
export class Slack extends Context.Service<
  Slack,
  {
    /** Whether this server has the Slack app set up. */
    readonly available: boolean;

    /** The workspace's connection and the member's own account. */
    readonly connection: (
      member: WorkspaceMember,
    ) => Effect.Effect<SlackConnection, WorkspacesUnavailable>;

    /**
     * Starts connecting: the workspace (an owner or admin only), or the
     * member's own account (anyone, once the workspace is connected).
     * Answers Slack's authorize address, with a new state whose hash only
     * is stored.
     */
    readonly startConnect: (
      member: WorkspaceMember,
      request: StartSlackConnectRequest,
    ) => Effect.Effect<
      SlackConnectStarted,
      | SlackNotSetUp
      | SlackNotConnected
      | SlackDmSyncDisabled
      | SlackTooManyAttempts
      | WorkspaceNotFound
      | WorkspaceActionNotAllowed
      | WorkspacesUnavailable
    >;

    /**
     * Slack sent the browser back: spends the state, exchanges the code,
     * and holds the connection for the starter's finish. Never fails: the
     * outcome is for the page to say.
     */
    readonly completeCallback: (input: {
      readonly code: string | null;
      readonly state: string | null;
      readonly error: string | null;
    }) => Effect.Effect<SlackCallbackOutcome>;

    /**
     * Finishes with the finish code, for the session's own person only,
     * still an owner or admin of the attempt's workspace (any member, for
     * their own account). Answers which workspace and its connection now.
     * A refused finish ends the attempt, and its token is queued and
     * revoked at Slack in the background.
     */
    readonly finish: (
      user: SignedInUser,
      code: string,
    ) => Effect.Effect<
      {
        readonly workspaceId: string;
        readonly connection: SlackConnection;
        /**
         * For a workspace connection, the first read of Slack's people,
         * for the route to run in the background; nothing otherwise.
         */
        readonly readPeople: Effect.Effect<PeopleReadOutcome>;
        /**
         * The read of Slack's channels the connection made due (which
         * channels this account is in), for the route to run in the
         * background.
         */
        readonly readChannels: Effect.Effect<ReadonlyArray<SlackChange>>;
        /**
         * After Zeke Sync was approved (`SLACK_BOT=on`): the bot put in
         * the workspace's linked channels, for the route to run in the
         * background; nothing otherwise.
         */
        readonly addBot: Effect.Effect<ReadonlyArray<SlackChange>>;
        /**
         * Zeke Sync was approved with this finish (`SLACK_BOT=on` only):
         * the channel list's `botPosts` changes with it.
         */
        readonly botApproved: boolean;
      },
      | SlackNotSetUp
      | SlackConnectNotFound
      | SlackTeamTaken
      | SlackAlreadyConnected
      | SlackNotConnected
      | SlackOtherTeam
      | WorkspaceActionNotAllowed
      | WorkspacesUnavailable
    >;

    /**
     * Disconnects the workspace: an owner or admin only. Its tokens leave
     * our rows at once for the revocation queue, and are revoked at Slack
     * in the background.
     */
    readonly disconnect: (
      member: WorkspaceMember,
    ) => Effect.Effect<void, WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable>;

    /**
     * Revokes at Slack, in the background, the queued tokens `ids` names
     * (a member's leaving or removal queues theirs: `leaveWorkspace`,
     * `removeWorkspaceMember`), each apart from the others. Returns at once
     * and never fails; the hourly sweep tries again what is left.
     */
    readonly revokeQueuedSoon: (ids: ReadonlyArray<string>) => Effect.Effect<void>;

    /**
     * Disconnects the member's own Slack account. Its token leaves our
     * rows at once for the revocation queue, and is revoked at Slack in
     * the background.
     */
    readonly disconnectOwn: (
      member: WorkspaceMember,
      options?: { readonly removeCopies?: boolean },
    ) => Effect.Effect<void, WorkspaceNotFound | WorkspacesUnavailable>;

    /** One page of the people read from Slack: everyone but guests. */
    readonly people: (
      member: WorkspaceMember,
      input: {
        readonly query: string;
        readonly cursor: string | null;
        readonly limit: number;
        /** `everyone` for a request with no `tab` (desktop 0.1.10 and earlier). */
        readonly listing: SlackPeopleListing;
      },
    ) => Effect.Effect<
      SlackPeoplePage,
      InvalidWorkspaceRequest | WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;

    /**
     * The Slack picture of the workspace's Slack person `personId`, for
     * an owner, admin or member, or for a guest when the person wrote or
     * reacted in a channel the guest is in (`findSlackPersonPicture`;
     * `slackPictures.ts` in `@zeke/shared` says why only the server
     * fetches it): fetched from Slack's picture hosts
     * alone (`SlackApi.picture`), each time it is asked; the desktop app
     * keeps it in memory for the run. `SlackPersonNotFound` for no such
     * person, no picture, a picture Zeke will not serve, or one the
     * member may not see.
     */
    readonly picture: (
      member: WorkspaceMember,
      personId: string,
    ) => Effect.Effect<Picture, SlackPersonNotFound | WorkspacesUnavailable>;

    /**
     * An owner's or admin's choice for a Slack person: a member, "Not in
     * Zeke" or "Match automatically". Answers the person, whether
     * anything changed (a choice that changes nothing writes nothing), and
     * every member matched to someone after it.
     */
    readonly matchPerson: (
      member: WorkspaceMember,
      input: { readonly personId: string; readonly choice: MatchSlackPersonRequest },
    ) => Effect.Effect<
      {
        readonly person: SlackPerson;
        readonly changed: boolean;
        readonly matchedUserIds: ReadonlyArray<string>;
      },
      | SlackPersonNotFound
      | SlackMatchTaken
      | MemberNotFound
      | WorkspaceNotFound
      | WorkspaceActionNotAllowed
      | WorkspacesUnavailable
    >;

    /**
     * Refresh from Slack: owners and admins, while connected. Answers the
     * reads of the people and the channels to run in the background.
     */
    readonly refreshPeople: (member: WorkspaceMember) => Effect.Effect<
      {
        readonly readPeople: Effect.Effect<PeopleReadOutcome>;
        readonly readChannels: Effect.Effect<ReadonlyArray<SlackChange>>;
      },
      SlackNotConnected | WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;

    /** One page of the Slack channels Zeke read: everyone but guests. */
    readonly channels: (
      member: WorkspaceMember,
      input: { readonly query: string; readonly cursor: string | null; readonly limit: number },
    ) => Effect.Effect<
      SlackChannelsPage,
      InvalidWorkspaceRequest | WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;

    /**
     * Links a Slack channel to a new or an existing Zeke channel: owners
     * and admins, and for a private Slack channel only one whose own
     * connected account is in it. Once the link has committed, reads the
     * Slack channel's newest message, with the token of someone connected
     * who can read it, for the link's boundary between history and live
     * messages; a read that fails leaves the link needing attention for
     * the hourly sweep (`slackLinks.ts` says why the read comes after).
     */
    readonly link: (
      member: WorkspaceMember,
      request: LinkSlackChannelRequest,
    ) => Effect.Effect<
      SlackLinkMade & {
        /** The tab's row after the link, `null` if not listed for them, `undefined` if unread. */
        readonly channel: SlackChannel | null | undefined;
      },
      | SlackNotSetUp
      | SlackChannelNotFound
      | SlackLinkTaken
      | SlackLinkNotPrivate
      | SlackLinkNotPublic
      | ChannelNotFound
      | ChannelNameTaken
      | WorkspaceNotFound
      | WorkspaceActionNotAllowed
      | WorkspacesUnavailable
    >;

    /**
     * "Add Zeke Sync": puts the bot in the link's Slack channel again,
     * owners and admins only, even one someone took it out of in Slack (a
     * private channel with the member's own token, if they can invite).
     * Answers the tab's row after the try, or `None` on a server with
     * `SLACK_BOT=off` (asked first, before the role) or no ready bot: the
     * route answers 404 for any signed-in member of the workspace.
     */
    readonly addBot: (
      member: WorkspaceMember,
      linkId: string,
    ) => Effect.Effect<
      Option.Option<{ readonly channel: SlackChannel | null }>,
      SlackLinkNotFound | WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;

    /** `SLACK_BOT=on`: the bot's routes and keys exist. */
    readonly botOn: boolean;

    /**
     * The picture of a Zeke Sync bot post's icon token
     * (`GET /api/slack/icons/<token>`, `slack/slackIcons.ts`), or `None`:
     * with `SLACK_BOT=off`, before anything is read, and for a token of
     * another shape, unknown or retired, of a member removed, without a
     * picture, or one Google did not give within the rules. Fails only
     * when the database cannot answer.
     */
    readonly icon: (token: string) => Effect.Effect<Option.Option<Picture>, WorkspacesUnavailable>;

    /** Turns a link off, keeping its channel: owners and admins. */
    readonly unlink: (
      member: WorkspaceMember,
      linkId: string,
    ) => Effect.Effect<
      {
        readonly channelId: string;
        readonly visibility: ChannelVisibility;
        readonly seenByActor: boolean;
        /** The tab's row after the unlink, as `link` answers it. */
        readonly channel: SlackChannel | null | undefined;
      },
      SlackLinkNotFound | WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;

    /**
     * The Zeke channels an owner or admin may link the Slack channel (the
     * tab's row) to, read when the link dialog opens.
     */
    readonly linkChoices: (
      member: WorkspaceMember,
      slackChannelId: string,
    ) => Effect.Effect<
      SlackLinkChoices,
      SlackChannelNotFound | WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;

    /**
     * "Auto-sync new channels" on or off: owners and admins of a
     * connected workspace. Answers whether it changed.
     */
    readonly setAutoSync: (
      member: WorkspaceMember,
      on: boolean,
    ) => Effect.Effect<
      { readonly changed: boolean },
      SlackNotConnected | WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;

    /**
     * The held channels and those auto-sync linked: owners and admins.
     * Settles the workspace first, answering the change that made.
     */
    readonly autoSyncList: (
      member: WorkspaceMember,
    ) => Effect.Effect<
      { readonly list: SlackAutoSyncList; readonly changes: ReadonlyArray<SlackChange> },
      WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;

    /**
     * After a message was sent from Zeke in a channel synced with Slack:
     * when that ended Undo of a channel auto-sync made, the workspace's
     * room hears it (the tab's `canUndo`). Never fails; one indexed
     * statement unless the channel is one auto-sync made.
     */
    readonly zekeWroteIn: (access: ChannelAccess) => Effect.Effect<ReadonlyArray<SlackChange>>;

    /**
     * An owner's or admin's decision for the held or auto-synced Slack
     * channel `slackChannelRowId` (the tab's row): a held one linked to
     * the channel of its name or created under another name, as a link
     * does (its boundary read, the bot added, its history queued), or
     * dismissed; an auto-synced one removed (Undo: its files' bytes and
     * then its messages go after the answer, the sweep finishing).
     */
    readonly autoSyncAct: (
      member: WorkspaceMember,
      slackChannelRowId: string,
      action: SlackAutoSyncAction,
    ) => Effect.Effect<AutoSyncActed, AutoSyncActFailure>;

    /**
     * One of Slack's channel events for the workspace connected to
     * `teamId`, then, when it named a channel Zeke does not know, a read
     * of the channels within the background's time; a `channel_created`
     * asks Slack about that one channel (`conversations.info`). Then
     * auto-sync links what it would. Answers that workspace when what its
     * Channels tab or a linked channel shows changed.
     */
    readonly channelChanged: (
      teamId: string,
      event: SlackChannelEvent | SlackChannelCreated,
      /** The envelope's `event_time`, in seconds, or `null` when it had none. */
      eventTime: number | null,
    ) => Effect.Effect<ReadonlyArray<SlackChange>, WorkspacesUnavailable>;

    /**
     * Slack's `user_change` and `team_join`: saves the person for the
     * workspace connected to `teamId`. Answers that workspace when what
     * its People tab shows changed.
     */
    readonly personChanged: (
      teamId: string,
      user: unknown,
    ) => Effect.Effect<ReadonlyArray<string>, WorkspacesUnavailable>;

    /**
     * Runs `call` with the member's own Slack token: the one way any call
     * to Slack as a person starts. `None` when the member has no connected
     * account. A token that no longer decrypts, or that Slack answers is
     * dead, turns the account `revoked` (`markSlackAccountDead`), the
     * workspace too for its last token, with a fixed log line, and the
     * workspace's room is told; the call then fails with
     * `SlackTokenRevoked`.
     */
    readonly withAccountToken: <A>(
      member: WorkspaceMember,
      call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
    ) => Effect.Effect<Option.Option<A>, SlackCallFailure | WorkspacesUnavailable>;

    /**
     * Runs `call` with the workspace's Zeke Sync bot token: the one way any
     * call to Slack as the bot starts, acting for nobody. `None` without
     * a connected workspace whose bot is ready, with `SLACK_BOT=off`
     * (the switch is checked here, for every call as the bot), or without
     * the Slack app set up. A token that no longer decrypts, or that Slack answers is
     * dead, turns the bot `revoked` (`markSlackBotDead`) and queues the
     * token, with a fixed log line, and the room is told; the workspace
     * stays connected, and the call fails with `SlackTokenRevoked`.
     */
    readonly withBotToken: <A, E = SlackCallFailure>(
      workspaceId: string,
      call: (token: Redacted.Redacted) => Effect.Effect<A, E>,
    ) => Effect.Effect<Option.Option<A>, E | SlackTokenRevoked | WorkspacesUnavailable>;

    /**
     * An owner's or admin's delete of someone else's message in a channel
     * synced with Slack, done in Slack first, in the request, as the plan
     * of `deleteMessage` in `@zeke/db` says (`slack/slackModeratorDeletes.ts`
     * says the answers). Zeke then deletes it with `deletedInSlack`.
     */
    readonly deleteForModerator: (
      member: WorkspaceMember,
      plan: ModeratorSlackDelete,
    ) => Effect.Effect<void, WorkspaceActionNotAllowed | WorkspacesUnavailable>;

    /** Whether a request to the events address is Slack's (`slackSignature.ts`). */
    readonly isSigned: (input: {
      readonly timestamp: string | undefined;
      readonly signature: string | undefined;
      readonly body: Uint8Array;
    }) => Effect.Effect<boolean>;

    /**
     * Slack's `tokens_revoked`: answers the Zeke workspaces it changed (a
     * workspace's last token takes every link with it).
     */
    readonly tokensRevoked: (
      teamId: string,
      slackUserIds: ReadonlyArray<string>,
      botUserIds?: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<SlackChange>, WorkspacesUnavailable>;

    /** Slack's `app_uninstalled`: answers the Zeke workspace it disconnected, if any. */
    readonly appUninstalled: (
      teamId: string,
    ) => Effect.Effect<string | undefined, WorkspacesUnavailable>;

    /**
     * The hourly sweep: deletes expired attempts (queueing the tokens of
     * those approved and never finished), then revokes what the queue
     * holds that is due, at most `revokesPerClaim` a run, and gives up on
     * tokens queued `slackRevokeGiveUpDays` ago; then goes on with the
     * reads of Slack's people still due (each read a day after the last
     * one too), the reads of Slack's channels still due, auto-sync for the
     * workspaces with it on and the removals an Undo started, and the links
     * whose boundary is not read yet. Answers the workspaces that changed,
     * for their rooms to be told. Logs a failure; never fails.
     */
    readonly sweep: Effect.Effect<ReadonlyArray<SlackChange>>;

    /**
     * A signed `message`, `reaction_added` or `reaction_removed` event of
     * Slack team `teamId` about Slack channel `slackChannelId`, with its
     * envelope as Slack sent it: stored in `slack_inbox` only when that
     * channel has an active link (a second delivery adds nothing, nor
     * does the same message under another `event_id`, by `dedupeKey`:
     * `slackEventDedupeKey` in `slackRoutes.ts`) and handed to the live
     * queue. Answers `"stored"` when enqueued, `"duplicate"` when already
     * settled, `"unlinked"` when no active link exists, and `"failed"` only
     * when the database failed, for the route to ask Slack to send it again.
     */
    readonly receiveEvent: (input: {
      readonly teamId: string;
      readonly slackChannelId: string;
      readonly dedupeKey: string | null;
      readonly eventId: string;
      readonly eventType: string;
      readonly eventTime: number;
      readonly payload: unknown;
    }) => Effect.Effect<"stored" | "duplicate" | "unlinked" | "failed">;

    /**
     * Discovers and links an unseen Slack DM (`im_created`, `message.im`, or
     * `message.mpim`) on demand using an opted-in participant's own token.
     * Answers `"retry"` on transient failures so the route returns 503.
     */
    readonly discoverUnseenDm: (input: {
      readonly teamId: string;
      readonly slackChannelId: string;
      readonly candidateSlackUserIds: ReadonlyArray<string>;
      readonly afterLinked?: Effect.Effect<boolean>;
    }) => Effect.Effect<UnseenDmOutcome>;

    /**
     * The live queue's consumer (`slack/slackInbound.ts`): works one batch
     * of stored events and answers when each queue message should come back.
     */
    readonly takeEvents: (
      rowIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<InboxResult>>;

    /**
     * The jobs Zeke's writes in channels synced with Slack left
     * (`slack/slackOutbound.ts`), as the live queue's consumer: works one
     * batch's and answers when each queue message should come back.
     */
    readonly takeOutbound: (
      jobIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<OutboundResult>>;

    /**
     * Hands the jobs a Zeke write just saved (`slackJobId`) to the live
     * queue. Never fails: a job not sent waits for the hourly sweep.
     */
    readonly sendToSlack: (jobIds: ReadonlyArray<string>) => Effect.Effect<void>;

    /**
     * The person's read position in a channel moved and the mark route's
     * statement said it may need a read mark in Slack: hands the live
     * queue one message of ids (`slack/slackReadMarks.ts`). Never fails;
     * nothing goes while read marks are off on this server.
     */
    readonly markReadInSlack: (key: SlackReadMarkKey) => Effect.Effect<void>;

    /**
     * Reads from Slack for the member (`POST …/slack/account/reads`): reads
     * their own cursor in at most `slackReadsPerRun` linked channels that
     * show unread for them, and moves their read positions forward to
     * match (`slack/slackReadMarks.ts`). Answers how many channels it
     * checked and where it moved, for the route to tell the person's apps;
     * nothing on a server without Slack set up. `admit` counts the ask in
     * the room, run only once there is a channel to ask Slack about: no
     * means nothing is asked.
     */
    readonly readFromSlack: (
      member: WorkspaceMember,
      admit: Effect.Effect<boolean>,
    ) => Effect.Effect<ReadsFromSlack, WorkspacesUnavailable>;

    /**
     * The read marks for Slack of one live queue batch, as its consumer:
     * answers when each one's queue message should come back.
     */
    readonly takeReadMarks: (
      keys: ReadonlyArray<SlackReadMarkKey>,
    ) => Effect.Effect<ReadonlyArray<ReadMarkResult>>;

    /**
     * The hourly sweep of the inbox: sends the queue the rows that have not
     * moved for a while, and deletes the rows done with three days ago,
     * each bounded (`slack/slackInbox.ts`), then sends again the read marks
     * whose queue message was lost. Logs a failure; never fails.
     */
    readonly sweepInbox: Effect.Effect<void>;

    /**
     * One pass of the rewrite of Slack people's messages whose match
     * changed (`rewriteSlackAuthors` in `@zeke/db`) for the workspace,
     * the live queue's work: tells each channel it changed
     * `MessagesChanged`, and sends the queue another pass while more
     * waits. Logs a failure; never fails.
     */
    readonly rewriteAuthors: (workspaceId: string) => Effect.Effect<void>;

    /**
     * The history queue's consumer (`slack/slackHistory.ts`): one step of
     * the history copy `copyId`, answering what the queue does next.
     */
    readonly takeHistoryStep: (copyId: string) => Effect.Effect<HistoryStepResult>;

    /**
     * The file copy's step on the history queue (`slack/slackFiles.ts`):
     * copies the next Slack file of message `messageId`, answering what
     * the queue does next.
     */
    readonly takeFileStep: (messageId: string) => Effect.Effect<FileStepResult>;

    /**
     * A step of a post's uploads to Slack on the history queue
     * (`slack/slackOutbound.ts`): uploads the next file of job `jobId`,
     * answering what the queue does next.
     */
    readonly takeUploadStep: (jobId: string) => Effect.Effect<FileStepResult>;

    /**
     * Slack's `file_deleted` or `file_unshared` for one of team `teamId`'s
     * files (`slack/slackFiles.ts`'s `removedInSlack`): the file leaves the
     * Zeke messages that show it. For the events request's background;
     * never fails.
     */
    readonly fileRemovedInSlack: (input: {
      readonly teamId: string;
      readonly slackFileId: string;
      readonly kind: "deleted" | "unshared";
    }) => Effect.Effect<void>;

    /**
     * The bytes of the Slack file left in Slack at `position` of message
     * `messageId`, for the person whose `access` it is, read from Slack
     * with a connected account's token and stored nowhere
     * (`slack/slackFileDownloads.ts`): its body as Slack's file host
     * streams it, its exact size and its stored name.
     */
    readonly downloadFile: (
      access: ChannelAccess,
      input: { readonly messageId: string; readonly position: number },
    ) => Effect.Effect<SlackFileDownload, SlackFileDownloadFailure>;

    /**
     * The hourly sweep of history copies: sends the history queue the
     * copies still to do that have not moved for a while, at most
     * {@link historySweepCopies}, and the messages whose Slack files have
     * waited a while, at most {@link filesSweepMessages}; then picks up
     * messages of files alone a Worker from before files skipped
     * (`slackHistory.ts`'s `pickUp`). Logs a failure; never fails.
     */
    readonly sweepHistory: Effect.Effect<void>;

    /**
     * Where the member stands for importing the connected Slack
     * workspace's custom emoji, and the workspace's last import
     * (`slack/slackEmojiImport.ts`).
     */
    readonly emojiImport: (
      member: WorkspaceMember,
    ) => Effect.Effect<SlackEmojiImport, WorkspacesUnavailable>;

    /**
     * Starts an import of Slack's custom emoji, owners and admins only, with
     * their own Slack account's `emoji:read`; one running is answered as it
     * is.
     */
    readonly startEmojiImport: (
      member: WorkspaceMember,
    ) => Effect.Effect<
      SlackEmojiImport,
      | SlackEmojiScopeMissing
      | SlackEmojiTryLater
      | SlackNotSetUp
      | SlackNotConnected
      | WorkspaceActionNotAllowed
      | WorkspaceNotFound
      | WorkspacesUnavailable
    >;

    /** One step of an import, for the history queue's consumer. Never fails. */
    readonly takeEmojiImportStep: (importId: string) => Effect.Effect<EmojiImportStepResult>;

    /** Owners and admins: turn "Let people sync their Slack DMs" on or off for the workspace. */
    readonly setAllowDmSync: (
      member: WorkspaceMember,
      allowed: boolean,
    ) => Effect.Effect<
      { readonly changed: boolean; readonly linksChanged: boolean },
      SlackNotConnected | WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;

    /** Any active member: turn DM sync on for themselves using their own Slack account. */
    readonly startDmSync: (
      member: WorkspaceMember,
    ) => Effect.Effect<
      { readonly activated: boolean },
      | SlackNotConnected
      | SlackDmSyncDisabled
      | SlackAccountNeeded
      | SlackDmScopesMissing
      | SlackDmSyncRemoving
      | WorkspaceNotFound
      | WorkspacesUnavailable
    >;

    /** Any active member: turn DM sync off for themselves, keeping or removing copies. */
    readonly stopDmSync: (
      member: WorkspaceMember,
      options: { readonly removeCopies: boolean },
    ) => Effect.Effect<
      { readonly changed: boolean; readonly linksChanged: boolean; readonly removing: boolean },
      WorkspaceNotFound | WorkspacesUnavailable
    >;

    /** Runs one batched DM copy removal step for the history queue. Never fails. */
    readonly takeDmRemovalStep: (
      target: SlackDmRemovalTarget,
    ) => Effect.Effect<DmRemovalStepResult>;

    /** Runs one bounded DM participant promotion continuation for the history queue. Never fails. */
    readonly takeDmPromotionStep: (
      target: SlackDmPromotionTarget,
    ) => Effect.Effect<DmPromotionStepResult>;
  }
>()("@zeke/server/Slack") {
  /** For a server without a database: nothing is set up, and nothing can be read. */
  static readonly unavailable = Slack.of({
    available: false,
    connection: () => Effect.fail(workspacesUnavailable),
    startConnect: () => Effect.fail(notSetUp),
    completeCallback: () => Effect.succeed({ kind: "not-set-up" }),
    finish: () => Effect.fail(notSetUp),
    disconnect: () => Effect.fail(workspacesUnavailable),
    revokeQueuedSoon: () => Effect.void,
    disconnectOwn: () => Effect.fail(workspacesUnavailable),
    people: () => Effect.fail(workspacesUnavailable),
    picture: () => Effect.fail(workspacesUnavailable),
    matchPerson: () => Effect.fail(workspacesUnavailable),
    refreshPeople: () => Effect.fail(workspacesUnavailable),
    channels: () => Effect.fail(workspacesUnavailable),
    link: () => Effect.fail(workspacesUnavailable),
    addBot: () => Effect.fail(workspacesUnavailable),
    botOn: false,
    icon: () => Effect.succeed(Option.none()),
    unlink: () => Effect.fail(workspacesUnavailable),
    linkChoices: () => Effect.fail(workspacesUnavailable),
    setAutoSync: () => Effect.fail(workspacesUnavailable),
    autoSyncList: () => Effect.fail(workspacesUnavailable),
    autoSyncAct: () => Effect.fail(workspacesUnavailable),
    zekeWroteIn: () => Effect.succeed([]),
    channelChanged: () => Effect.fail(workspacesUnavailable),
    personChanged: () => Effect.fail(workspacesUnavailable),
    withAccountToken: () => Effect.fail(workspacesUnavailable),
    withBotToken: () => Effect.fail(workspacesUnavailable),
    deleteForModerator: () => Effect.fail(workspacesUnavailable),
    isSigned: () => Effect.succeed(false),
    tokensRevoked: () => Effect.fail(workspacesUnavailable),
    appUninstalled: () => Effect.fail(workspacesUnavailable),
    sweep: Effect.succeed([]),
    receiveEvent: () => Effect.succeed("failed" as const),
    discoverUnseenDm: () => Effect.succeed("not_applicable" as const),
    takeEvents: (rowIds) =>
      Effect.succeed(rowIds.map((rowId) => ({ rowId, retryInSeconds: null }))),
    takeOutbound: (jobIds) =>
      Effect.succeed(jobIds.map((jobId) => ({ jobId, retryInSeconds: null }))),
    sendToSlack: () => Effect.void,
    markReadInSlack: () => Effect.void,
    readFromSlack: () => Effect.succeed({ checked: 0, moved: [] }),
    takeReadMarks: (keys) => Effect.succeed(keys.map((key) => ({ key, retryInSeconds: null }))),
    sweepInbox: Effect.void,
    rewriteAuthors: () => Effect.void,
    takeHistoryStep: () => Effect.succeed({ kind: "ended" }),
    takeFileStep: () => Effect.succeed({ kind: "ended" }),
    takeUploadStep: () => Effect.succeed({ kind: "ended" }),
    fileRemovedInSlack: () => Effect.void,
    downloadFile: () => Effect.fail(workspacesUnavailable),
    sweepHistory: Effect.void,
    emojiImport: () => Effect.fail(workspacesUnavailable),
    startEmojiImport: () => Effect.fail(workspacesUnavailable),
    takeEmojiImportStep: () => Effect.succeed({ kind: "ended" }),
    setAllowDmSync: () => Effect.fail(workspacesUnavailable),
    startDmSync: () => Effect.fail(workspacesUnavailable),
    stopDmSync: () => Effect.fail(workspacesUnavailable),
    takeDmRemovalStep: () => Effect.succeed({ kind: "done" }),
    takeDmPromotionStep: () => Effect.succeed({ kind: "done" }),
  });

  /**
   * For a server with a database. `setUp` is `undefined` when the Slack
   * app's secrets are not set: the connection still reads (as not
   * available), and nobody can connect. `fetch` reaches Slack. `rooms`
   * runs work after the current request (`Rooms.inBackground`) and tells
   * a workspace's room `SlackChanged` for a change no route made (a token
   * found dead), and the consumer's writes. `peopleRead` paces reads of
   * Slack's people (tests make it instant).
   */
  static readonly fromDatabase = (
    database: Database["Service"],
    options: {
      readonly publicOrigin: string;
      readonly setUp: SlackSetUp | undefined;
      readonly fetch: typeof globalThis.fetch;
      /** The rooms: work after the request, and what to tell of changes. */
      readonly rooms: Rooms["Service"];
      /** Where stored events go: the live queue (`slack/slackWork.ts`). */
      readonly work: SlackWork;
      readonly peopleRead?: PeopleReadSettings;
      /** The most rows one pass of the authors' rewrite changes (tests make it small). */
      readonly authorsPassRows?: number;
      /** Paces reads of Slack's channels (tests make it instant). */
      readonly channelsRead?: ChannelsReadSettings;
      /** How big a history copy's step is (tests make it small). */
      readonly history?: HistorySettings;
      /** How long a Slack file's copy may stall, and take in all (tests make them short). */
      readonly fileCopy?: FileCopyTiming;
      /** How long one ask of reads from Slack may call Slack (tests make it short). */
      readonly readsFromSlackBudgetMillis?: number;
      /** How long a download of a Slack file may take before it streams (tests make it short). */
      readonly fileDownload?: SlackFileDownloadTiming;
      /**
       * The readers of a Slack file to download, from Zeke's own sources
       * (`slackFileReaderSources`); tests put one of their own first.
       */
      readonly fileReaderSources?: (
        sources: ReadonlyArray<SlackFileReaderSource>,
      ) => ReadonlyArray<SlackFileReaderSource>;
      /**
       * Where message files' bytes live (`FileStore`), for the file copy and
       * for posting a message's files to Slack; without it neither runs.
       */
      readonly fileStore?: FileStore["Service"];
      /**
       * The cache in front of Google for the bot posts' icons
       * (`caches.default` in the Worker); none when left out.
       */
      readonly iconCache?: PictureCache;
      /**
       * Link previews, for a message written in Zeke and edited in Slack,
       * whose pages are read again (`LinkPreviews.none` in the tests that
       * are about something else).
       */
      readonly linkPreviews: LinkPreviews["Service"];
      /**
       * The workspaces the hourly sweep acts on (expired attempts, queued
       * tokens, people and channels to read); every one when left out.
       * Tests name their own, since test files share one Postgres.
       */
      readonly sweepOnly?: ReadonlyArray<string>;
    },
  ) => {
    const run = runOn(database);
    const { setUp, rooms } = options;
    const inBackground = rooms.inBackground;
    /** Tells the workspace's room `SlackChanged`, after the request. */
    const tellChanged = (workspaceId: string, linksChanged: boolean) =>
      inBackground(rooms.tell(workspaceId, { kind: "SlackChanged", linksChanged }));
    /**
     * A change of the Zeke Sync bot (its state, or where it is): with
     * `SLACK_BOT=on` the channel list says it (`botPosts`), so the apps
     * read that again too (`linksChanged`); with it off, as before.
     */
    const botChangesLinks = setUp?.botOn === true;
    const tellBotChanged = (workspaceId: string) => tellChanged(workspaceId, botChangesLinks);
    const slackApi = makeSlackApi(options.fetch);
    const icons = makeSlackIcons({
      run,
      fetch: options.fetch,
      cache: options.iconCache ?? noPictureCache,
      inBackground: options.rooms.inBackground,
    });
    const redirectUri = slackRedirectUri(options.publicOrigin);
    let tokenKey: Promise<TokenKey> | undefined;
    // Imported once, on first use: Web Crypto keys are made asynchronously.
    const keyOf = (bytes: Uint8Array) => Effect.promise(() => (tokenKey ??= importTokenKey(bytes)));

    /**
     * Revokes one claimed token at Slack, apart from every other, and
     * settles its row: gone once Slack revoked it or says it was dead
     * already; otherwise due again after Slack's `Retry-After`, or after a
     * backoff that grows with its tries. A token that does not decrypt
     * (the key was changed) waits the same backoff: putting the old key
     * back before the claim gives up on it (`slackRevokeGiveUpDays`) lets
     * it be revoked. Never fails.
     */
    const revokeOne = (key: TokenKey, row: ClaimedSlackRevoke): Effect.Effect<void> =>
      Effect.gen(function* () {
        const owner: TokenOwner =
          row.kind === "bot"
            ? { kind: "bot", workspaceId: row.workspaceId, slackTeamId: row.slackTeamId }
            : { workspaceId: row.workspaceId, userId: row.userId };
        const token = yield* decryptToken(key, row.token, owner).pipe(Effect.option);
        if (Option.isNone(token)) {
          yield* Effect.logWarning(
            "A queued Slack token could not be read with this key; it is kept for a later try.",
          );
          yield* run(
            settleSlackTokenRevoke(row.id, {
              kind: "retry",
              retryInSeconds: revokeRetrySeconds(row.tries),
            }),
          );
          return;
        }
        type Outcome =
          { readonly kind: "done" } | { readonly kind: "retry"; readonly retryInSeconds: number };
        const done: Outcome = { kind: "done" };
        const outcome = yield* slackApi.revoke(Redacted.make(token.value)).pipe(
          Effect.as(done),
          Effect.catch((failure): Effect.Effect<Outcome> => {
            if (failure instanceof SlackTokenRevoked) {
              return Effect.succeed(done);
            }
            const retryInSeconds =
              failure instanceof SlackRateLimited
                ? failure.retryAfterSeconds
                : revokeRetrySeconds(row.tries);
            return logSlackFailure("Revoking a Slack token", failure).pipe(
              Effect.as<Outcome>({ kind: "retry", retryInSeconds }),
            );
          }),
        );
        yield* run(settleSlackTokenRevoke(row.id, outcome));
      }).pipe(
        Effect.catchTags({
          DatabaseError: (error) =>
            Effect.logWarning(`Settling a Slack token's revocation failed: ${error.reason} failed`),
          TimeoutError: () =>
            Effect.logWarning("Settling a Slack token's revocation failed: timed out"),
        }),
      );

    /**
     * Claims the queued tokens to revoke now (those `ids` names, or every
     * one due for the sweep) and revokes each at Slack apart from the
     * others, all at once: one slow answer never holds back the rest, and
     * each call has its own timeout. Never fails.
     */
    const revokeQueued = (ids?: ReadonlyArray<string>): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (setUp === undefined) {
          return;
        }
        const { claimed, forgotten, gaveUp } = yield* run(
          claimSlackTokensToRevoke(
            ids !== undefined
              ? { ids }
              : options.sweepOnly === undefined
                ? {}
                : { onlyWorkspaceIds: options.sweepOnly },
          ),
        );
        if (gaveUp > 0) {
          yield* Effect.logWarning(
            `Zeke gave up revoking ${gaveUp} Slack tokens after ${slackRevokeGiveUpDays} days of trying.`,
          );
        }
        if (forgotten > 0) {
          yield* Effect.logInfo(
            `${forgotten} queued Slack tokens were kept at Slack: their accounts are connected again.`,
          );
        }
        if (claimed.length === 0) {
          return;
        }
        const key = yield* keyOf(setUp.tokenKeyBytes);
        yield* Effect.forEach(claimed, (row) => revokeOne(key, row), {
          concurrency: "unbounded",
          discard: true,
        });
      }).pipe(
        Effect.catchTags({
          DatabaseError: (error) =>
            Effect.logWarning(`Claiming Slack tokens to revoke failed: ${error.reason} failed`),
          TimeoutError: () =>
            Effect.logWarning("Claiming Slack tokens to revoke failed: timed out"),
        }),
      );

    /** {@link revokeQueued} of `ids`, after the current request. */
    const revokeQueuedSoon = (ids: ReadonlyArray<string>) =>
      ids.length === 0 ? Effect.void : inBackground(revokeQueued(ids));

    /**
     * Queues for revocation a token Slack gave the callback that Zeke will
     * not keep, encrypted for the attempt's row, then revokes it after the
     * page is answered. The claim leaves it at Slack while that Slack user
     * is live (Slack hands the same grant back on every authorization).
     * Never fails: a token that cannot be queued is logged and left.
     */
    const queueGrant = (
      owner: TokenOwner,
      grant: { readonly teamId: string | null; readonly slackUserId: string },
      token: Redacted.Redacted,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (setUp === undefined) {
          return;
        }
        const encrypted = yield* encryptToken(
          yield* keyOf(setUp.tokenKeyBytes),
          Redacted.value(token),
          owner,
        );
        const id = yield* run(
          queueSlackTokenRevoke(
            owner.kind === "bot"
              ? {
                  kind: "bot",
                  workspaceId: owner.workspaceId,
                  userId: "",
                  slackTeamId: owner.slackTeamId,
                  slackUserId: grant.slackUserId,
                  token: encrypted,
                }
              : {
                  workspaceId: owner.workspaceId,
                  userId: owner.userId,
                  slackTeamId: grant.teamId,
                  slackUserId: grant.slackUserId,
                  token: encrypted,
                },
          ),
        );
        yield* revokeQueuedSoon([id]);
      }).pipe(
        Effect.catchTags({
          DatabaseError: (error) =>
            Effect.logWarning(`Queueing a Slack token to revoke failed: ${error.reason} failed`),
          TimeoutError: () =>
            Effect.logWarning("Queueing a Slack token to revoke failed: timed out"),
        }),
      );

    /**
     * Marks the account whose token `token` is dead (`markSlackAccountDead`),
     * logs it in a fixed sentence and tells the room. Never fails.
     */
    const accountTokenDead = (
      owner: UserTokenOwner,
      tokenIv: Uint8Array,
      reason: "slack" | "unreadable",
    ) =>
      run(
        markSlackAccountDead({
          workspaceId: owner.workspaceId,
          userId: owner.userId,
          tokenIv,
          reason,
        }),
      ).pipe(
        Effect.flatMap((changed) =>
          !changed.accountRevoked
            ? Effect.void
            : Effect.logWarning(
                reason === "unreadable"
                  ? "A stored Slack token no longer decrypts; its account is marked disconnected."
                  : changed.workspaceDisconnected
                    ? "Slack said a workspace's last Slack token is dead; the workspace is marked disconnected."
                    : "Slack said a stored Slack token is dead; its account is marked disconnected.",
              ).pipe(
                // A workspace's last token: every link was turned off with it.
                Effect.andThen(tellChanged(owner.workspaceId, changed.workspaceDisconnected)),
                // The bot's token, queued with the workspace's last one.
                Effect.andThen(
                  changed.workspaceDisconnected ? revokeQueuedSoon(changed.queued) : Effect.void,
                ),
              ),
        ),
        Effect.catchTags({
          DatabaseError: (error) =>
            Effect.logWarning(`Marking a dead Slack token failed: ${error.reason} failed`),
          TimeoutError: () => Effect.logWarning("Marking a dead Slack token failed: timed out"),
        }),
      );

    /**
     * Marks the workspace's bot token dead (`markSlackBotDead`, by its IV):
     * the bot turns `revoked`, its token is queued (revoked soon, or kept
     * for the old key when unreadable), a fixed sentence is logged and the
     * room told. The workspace stays connected. Never fails.
     */
    const botTokenDead = (
      workspaceId: string,
      tokenIv: Uint8Array,
      reason: "slack" | "unreadable",
    ) =>
      run(markSlackBotDead({ workspaceId, tokenIv })).pipe(
        Effect.flatMap((changed) =>
          !changed.botRevoked
            ? Effect.void
            : Effect.logWarning(
                reason === "unreadable"
                  ? "A stored Slack bot token no longer decrypts; the bot is marked revoked."
                  : "Slack said a stored Slack bot token is dead; the bot is marked revoked.",
              ).pipe(
                Effect.andThen(tellBotChanged(workspaceId)),
                Effect.andThen(reason === "slack" ? revokeQueuedSoon(changed.queued) : Effect.void),
              ),
        ),
        Effect.catchTags({
          DatabaseError: (error) =>
            Effect.logWarning(`Marking a dead Slack bot token failed: ${error.reason} failed`),
          TimeoutError: () => Effect.logWarning("Marking a dead Slack bot token failed: timed out"),
        }),
      );

    /**
     * The workspace's connection as `member` sees it. Their own connected
     * account is what the view says "Connected" or "Connect again" about
     * (the workspace's row holds no token), so its token is decrypted
     * first, here, with Web Crypto: no call to Slack, and nothing kept. A
     * token that no longer decrypts (the key was changed) turns the account
     * `revoked` as `unreadable` before the answer is read, so the view never
     * shows "Connected" for a token Zeke cannot use. The cost: one more
     * primary-key read and one AES-GCM decrypt per view load, only for a
     * person with a connected account on a server with Slack set up.
     */
    const connection = (member: WorkspaceMember) =>
      Effect.gen(function* () {
        if (setUp !== undefined) {
          const stored = yield* run(findSlackAccountToken(member));
          if (stored !== undefined) {
            const key = yield* keyOf(setUp.tokenKeyBytes);
            const readable = yield* decryptToken(key, stored.token, member).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
            if (!readable) {
              yield* accountTokenDead(member, stored.token.iv, "unreadable");
            }
          }
          // The bot's too, with `SLACK_BOT=on`: the view never says it is
          // ready with a token Zeke cannot read.
          if (setUp.botOn) {
            const bot = yield* run(findSlackBotToken(member.workspaceId));
            if (bot !== undefined) {
              const key = yield* keyOf(setUp.tokenKeyBytes);
              const readable = yield* decryptToken(key, bot.token, {
                kind: "bot",
                workspaceId: member.workspaceId,
                slackTeamId: bot.slackTeamId,
              }).pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              );
              if (!readable) {
                yield* botTokenDead(member.workspaceId, bot.token.iv, "unreadable");
              }
            }
          }
        }
        const details = yield* run(findSlackConnection(member));
        const people =
          details.workspace === null ? null : yield* run(findSlackPeopleSummary(member));
        const channelCount =
          details.workspace === null ? undefined : yield* run(countSlackChannels(member));
        const autoSyncOn =
          details.workspace?.status === "connected" ? yield* run(findSlackAutoSync(member)) : null;
        const canManage = canManageSlack(member.role);
        return toConnection({
          available: setUp !== undefined,
          readMarksOn: setUp?.askReadMarks === true,
          details,
          people,
          channelCount,
          botView: setUp?.botOn === true ? { canApprove: canManage } : null,
          autoSync: autoSyncOn === null ? null : { on: autoSyncOn, canChange: canManage },
          canManage,
        });
      }).pipe(Effect.catchTags(databaseFailures));

    /**
     * Runs `call` with one stored token, read from its row (`owner`: an
     * account's, or the workspace's bot's): a token that no longer
     * decrypts, or that Slack answers is dead, marks that account
     * (`accountTokenDead`) or bot (`botTokenDead`) and fails with
     * `SlackTokenRevoked`. Only for a server with the Slack app set up.
     */
    const withStoredToken = <A, E = SlackCallFailure>(
      setUpKey: Uint8Array,
      owner: TokenOwner,
      stored: EncryptedSlackToken,
      call: (token: Redacted.Redacted) => Effect.Effect<A, E>,
    ): Effect.Effect<A, E | SlackTokenRevoked> =>
      Effect.gen(function* () {
        const key = yield* keyOf(setUpKey);
        const dead = (reason: "slack" | "unreadable") =>
          owner.kind === "bot"
            ? botTokenDead(owner.workspaceId, stored.iv, reason)
            : accountTokenDead(owner, stored.iv, reason);
        const token = yield* decryptToken(key, stored, owner).pipe(Effect.option);
        if (Option.isNone(token)) {
          yield* dead("unreadable");
          return yield* new SlackTokenRevoked();
        }
        return yield* call(Redacted.make(token.value)).pipe(
          Effect.tapError((failure) =>
            failure instanceof SlackTokenRevoked ? dead("slack") : Effect.void,
          ),
        );
      });

    const emojiImports = makeSlackEmojiImport({
      run,
      slackApi,
      store: options.fileStore,
      withMemberToken:
        setUp === undefined
          ? undefined
          : (member, token, call) => withStoredToken(setUp.tokenKeyBytes, member, token, call),
      enqueue: options.work.enqueueEmojiImport,
      tellChanged: (workspaceId) =>
        tellCustomEmojiChanged(workspaceId).pipe(Effect.provideService(Rooms, rooms)),
    });

    const withAccountToken = <A>(
      member: WorkspaceMember,
      call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
    ): Effect.Effect<Option.Option<A>, SlackCallFailure | WorkspacesUnavailable> =>
      Effect.gen(function* () {
        if (setUp === undefined) {
          return Option.none();
        }
        const stored = yield* run(findSlackAccountToken(member)).pipe(
          Effect.catchTags(databaseFailures),
        );
        if (stored === undefined) {
          return Option.none();
        }
        return Option.some(yield* withStoredToken(setUp.tokenKeyBytes, member, stored.token, call));
      });

    const withBotToken = <A, E = SlackCallFailure>(
      workspaceId: string,
      call: (token: Redacted.Redacted) => Effect.Effect<A, E>,
    ): Effect.Effect<Option.Option<A>, E | SlackTokenRevoked | WorkspacesUnavailable> =>
      Effect.gen(function* () {
        // With `SLACK_BOT=off` no call is made as the bot, whatever is stored.
        if (setUp === undefined || !setUp.botOn) {
          return Option.none();
        }
        const stored = yield* run(findSlackBotToken(workspaceId)).pipe(
          Effect.catchTags(databaseFailures),
        );
        if (stored === undefined) {
          return Option.none();
        }
        return Option.some(
          yield* withStoredToken(
            setUp.tokenKeyBytes,
            { kind: "bot", workspaceId, slackTeamId: stored.slackTeamId },
            stored.token,
            call,
          ),
        );
      });

    const deleteForModerator = makeModeratorSlackDelete({
      setUp: setUp !== undefined,
      run: (query) => run(query).pipe(Effect.catchTags(databaseFailures)),
      slackApi,
      withAccountToken,
      withBotToken,
      botCheckStart: run(slackBotCheckStart).pipe(Effect.catchTags(databaseFailures)),
      botNotInChannel: (input) =>
        Effect.gen(function* () {
          const bot = yield* run(findSlackBotToken(input.workspaceId));
          if (bot === undefined) {
            return;
          }
          const changed = yield* run(
            markSlackBotNotInChannel({ ...input, botUserId: bot.botUserId }),
          );
          if (changed) {
            yield* tellBotChanged(input.workspaceId);
          }
        }).pipe(
          Effect.catch(() =>
            Effect.logWarning("Noting Zeke Sync out of a linked Slack channel failed."),
          ),
        ),
    });

    /** A connected account's token for a read that acts for nobody (`listSlackReadTokens`). */
    const withReadToken = <A, E = SlackCallFailure>(
      workspaceId: string,
      entry: SlackReadToken,
      call: (token: Redacted.Redacted) => Effect.Effect<A, E>,
    ): Effect.Effect<A, E | SlackTokenRevoked> =>
      setUp === undefined
        ? Effect.fail(new SlackTokenRevoked())
        : withStoredToken(
            setUp.tokenKeyBytes,
            { workspaceId, userId: entry.userId },
            entry.token,
            call,
          );

    /**
     * A read as the bot, first, in a linked channel it is in
     * (`slack/slackBotReads.ts`); `None` leaves it to people's tokens.
     */
    const readAsBot = makeReadAsBot({
      botOn: setUp?.botOn === true,
      run,
      withBotToken,
      // A bot noted out of a channel: the channel list's `botPosts` may change.
      tellChanged: tellBotChanged,
    });

    const peopleReader = makePeopleReader({
      run,
      slackApi,
      withToken: withReadToken,
      settings: options.peopleRead ?? defaultPeopleReadSettings,
    });

    const store = options.fileStore ?? FileStore.unavailable;
    const messageFiles = MessageFiles.fromDatabase(database);
    /**
     * Deletes the bytes of files a write marked `removing`, then their
     * rows, after the current work (`Rooms.inBackground`); the files sweep
     * finishes a removal that fails.
     */
    const removeFilesNow = (objects: ReadonlyArray<FileObjects>) =>
      objects.length === 0
        ? Effect.void
        : deleteFileObjects(store, messageFiles, objects).pipe(
            Effect.flatMap(({ deleted }) => messageFiles.forget(deleted)),
            Effect.asVoid,
            Effect.catchCause(() =>
              Effect.logWarning("Removing Slack files' bytes failed; the sweep will."),
            ),
          );
    const removeFiles = (objects: ReadonlyArray<FileObjects>) =>
      objects.length === 0 ? Effect.void : inBackground(removeFilesNow(objects));

    const inbound = makeSlackInbound({
      run,
      slackApi,
      withReaderToken: withReadToken,
      readAsBot,
      botOn: setUp?.botOn === true,
      rooms,
      enqueueFiles: options.work.enqueueSlackFiles,
      removeFiles,
      linkPreviews: options.linkPreviews,
      // Defined below; called only once a batch runs.
      channelMadePrivate: (teamId, slackChannelId, eventTime) =>
        Effect.suspend(() =>
          channelChanged(teamId, { kind: "madePrivate", slackChannelId }, eventTime),
        ).pipe(
          Effect.flatMap((changes) =>
            Effect.forEach(
              changes,
              ({ workspaceId, linksChanged }) =>
                rooms.tell(workspaceId, { kind: "SlackChanged", linksChanged }),
              { discard: true },
            ),
          ),
        ),
    });

    /**
     * Runs `call` with a job's author's own stored token
     * (`findSlackJobToken`): `None` without a connected account as the
     * job's Slack user, or without the Slack app set up.
     */
    const withJobToken = <A>(
      job: SlackJob,
      call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
    ) =>
      Effect.gen(function* () {
        if (setUp === undefined) {
          return Option.none<A>();
        }
        // With `SLACK_BOT=off` no call is made as the bot, whatever is stored.
        if (job.poster === "bot" && !setUp.botOn) {
          return Option.none<A>();
        }
        const stored = yield* run(findSlackJobToken(job));
        if (stored === undefined) {
          return Option.none<A>();
        }
        return Option.some(
          yield* withStoredToken(
            setUp.tokenKeyBytes,
            stored.kind === "bot"
              ? { kind: "bot", workspaceId: job.workspaceId, slackTeamId: stored.slackTeamId }
              : { workspaceId: job.workspaceId, userId: job.userId },
            stored.token,
            call,
          ),
        );
      });

    /**
     * Who a bot post of `job` is shown as: its author's Zeke name made safe,
     * and their picture's icon address (`ensureSlackIcon`, each write a
     * statement of its own, outside any transaction). A picture that cannot
     * be read now (a database failure, a member no longer active) leaves
     * the address out: never a failed post.
     */
    const botPostIdentity = (job: SlackJob) =>
      Effect.gen(function* () {
        const name = yield* run(findSlackJobAuthorName(job));
        // No icon token is made for a post that cannot go: with
        // `SLACK_BOT=off`, or no ready bot of the job's Slack user.
        const canGo = setUp?.botOn === true && (yield* run(findSlackJobToken(job)))?.kind === "bot";
        const token = !canGo
          ? null
          : yield* run(
              findWorkspaceMember({ workspaceId: job.workspaceId, userId: job.userId }).pipe(
                Effect.flatMap(ensureSlackIcon),
              ),
            ).pipe(
              Effect.catch(() =>
                Effect.logInfo("A bot post's picture could not be read; it goes without.").pipe(
                  Effect.as(null),
                ),
              ),
            );
        const identity: SlackPostIdentity = {
          username: slackBotUsername(name ?? ""),
          iconUrl: token === null ? null : `${options.publicOrigin}${slackIconPath(token)}`,
        };
        return identity;
      });

    const outbound = makeSlackOutbound({
      run,
      slackApi,
      rooms,
      withJobToken,
      identity: botPostIdentity,
      readAsBot,
      botCheckStart: run(slackBotCheckStart),
      botNotInChannel: (job, linked, input) =>
        Effect.gen(function* () {
          const changed = yield* run(
            markSlackBotNotInChannel({
              workspaceId: job.workspaceId,
              slackChannelId: linked.slackChannelId,
              botUserId: job.slackUserId,
              startedAt: input.startedAt,
            }),
          );
          if (changed) {
            yield* tellBotChanged(job.workspaceId);
          }
          if (!input.join) {
            return false;
          }
          const target = yield* run(
            findSlackBotTarget({ workspaceId: job.workspaceId, linkId: linked.linkId }),
          );
          // A private channel is never joined, nor one someone took the bot out of.
          if (target === undefined || target.isPrivate || target.botRemoved) {
            return false;
          }
          const tried = yield* botMembership.ensure(target, null, { recheck: true });
          if (tried.changed) {
            yield* tellBotChanged(job.workspaceId);
          }
          const after = yield* run(
            findSlackBotTarget({ workspaceId: job.workspaceId, linkId: linked.linkId }),
          );
          return after?.botMember === true;
        }).pipe(
          Effect.catch(() =>
            Effect.logWarning("Zeke Sync could not be put back in a linked channel.").pipe(
              Effect.as(false),
            ),
          ),
        ),
      enqueue: (jobIds) => options.work.enqueueOutbound(jobIds),
      enqueueUploads: (jobIds) => options.work.enqueueSlackUploads(jobIds),
      readFile: (workspaceId, fileId) => store.read(fileKeys(workspaceId, fileId).file, undefined),
    });

    const readMarks = makeSlackReadMarks({
      run,
      slackApi,
      work: options.work,
      readMarksOn: setUp?.askReadMarks === true,
      withMarkToken: (key, token, call) =>
        setUp === undefined
          ? Effect.fail(new SlackTokenRevoked())
          : withStoredToken(
              setUp.tokenKeyBytes,
              { workspaceId: key.workspaceId, userId: key.userId },
              token,
              call,
            ),
      tellChanged: (workspaceId) => tellChanged(workspaceId, false),
      ...(options.sweepOnly === undefined ? {} : { sweepOnly: options.sweepOnly }),
      ...(options.readsFromSlackBudgetMillis === undefined
        ? {}
        : { readsFromSlackBudgetMillis: options.readsFromSlackBudgetMillis }),
    });

    const inbox = makeSlackInbox({
      run,
      work: options.work,
      rooms,
      take: inbound.take,
      authorsPassRows: options.authorsPassRows,
      sweepOnly: options.sweepOnly,
    });

    const history = makeSlackHistory({
      run,
      slackApi,
      rooms: options.rooms,
      reading: inbound.reading,
      enqueueLive: options.work.enqueue,
      enqueueFiles: options.work.enqueueSlackFiles,
      settings: options.history ?? defaultHistorySettings,
    });

    const files = makeSlackFiles({
      run,
      slackApi,
      rooms,
      store,
      readSlack: inbound.reading.readSlack,
      removeFiles,
      ...(options.fileCopy === undefined ? {} : { timing: options.fileCopy }),
    });

    const ownSources = slackFileReaderSources({
      run,
      withReadToken,
      readAsBot: setUp?.botOn === true ? readAsBot : null,
    });
    const fileDownloads = makeSlackFileDownloads({
      run,
      slackApi,
      sources: options.fileReaderSources?.(ownSources) ?? ownSources,
      ...(options.fileDownload === undefined ? {} : { timing: options.fileDownload }),
    });

    const botMembership = makeBotMembership({
      botOn: setUp?.botOn === true,
      run,
      slackApi,
      withBotToken,
      withAccountToken,
    });

    /** Whether the workspace's linked rows say where the bot stands: `SLACK_BOT=on`. */
    const withBot = setUp?.botOn === true;

    /**
     * Puts the bot in each of `targets`' channels, one after another, as
     * `actor`; a method Slack asked to wait is not called again in the
     * workspace in the same run. Answers whether the tab shows something
     * else.
     */
    const ensureBotIn = (
      targets: ReadonlyArray<SlackBotTarget>,
      actor: WorkspaceMember | null,
      ensureOptions: { readonly recheck?: boolean } = {},
    ) =>
      Effect.gen(function* () {
        const paused = new Set<string>();
        let changed = false;
        for (const target of targets) {
          const key = `${target.workspaceId}:${target.isPrivate ? "invite" : "join"}`;
          if (paused.has(key)) {
            continue;
          }
          const tried = yield* botMembership.ensure(target, actor, ensureOptions);
          changed ||= tried.changed;
          if (tried.paused) {
            paused.add(key);
          }
        }
        return changed;
      });

    /**
     * After Zeke Sync was approved by `member`: the bot put in the
     * workspace's linked channels it was not taken out of, at most
     * {@link approvalTargetsAtMost} (the sweep takes the public ones left),
     * whether or not Zeke saw it there before (a bot approved again may
     * not be), as the approver, whose token alone invites it to a private
     * channel they are in. Only the rows the approver's tab lists, as for
     * "Add Zeke Sync".
     */
    const addApprovedBot = (member: WorkspaceMember) =>
      run(
        listSlackBotTargets({ workspaceId: member.workspaceId, limit: approvalTargetsAtMost }),
      ).pipe(
        // Only the rows the approver's tab lists, as "Add Zeke Sync" asks:
        // a private channel they are in neither in Slack nor in Zeke is
        // left for the sweep or a person who can see it.
        Effect.flatMap((targets) =>
          Effect.filter(targets, (target) =>
            run(findSlackChannelRow(member, target.slackChannelRowId)).pipe(
              Effect.map((row) => row !== undefined),
            ),
          ),
        ),
        Effect.flatMap((targets) => ensureBotIn(targets, member, { recheck: true })),
        Effect.map((changed): ReadonlyArray<SlackChange> =>
          changed ? [{ workspaceId: member.workspaceId, linksChanged: botChangesLinks }] : [],
        ),
        Effect.catch(() =>
          Effect.logWarning(
            "Adding Zeke Sync to the linked Slack channels failed: a query failed.",
          ).pipe(Effect.as<ReadonlyArray<SlackChange>>([])),
        ),
      );

    const channelsReader = makeChannelsReader({
      run,
      slackApi,
      withToken: withReadToken,
      settings: options.channelsRead ?? defaultChannelsReadSettings,
      afterWholeRead: botMembership.readBotChannels,
    });

    /**
     * A read of the workspace's channels after a request, within the
     * background's time, then auto-sync (`autoSync.settle`), which may
     * link what the read found, and the private channels it made follow
     * any departure not applied yet (`autoSync.follow`): answers the
     * changes to tell.
     */
    const readChannelsSoon = (workspaceId: string): Effect.Effect<ReadonlyArray<SlackChange>> =>
      setUp === undefined
        ? Effect.succeed([])
        : Effect.gen(function* () {
            const read = yield* channelsReader.read(workspaceId, backgroundReadBudget);
            return mergeChanges([
              ...(read.ended || read.linksChanged
                ? [{ workspaceId, linksChanged: read.linksChanged }]
                : []),
              ...(yield* autoSync.settle(workspaceId)),
              ...(yield* autoSync.follow(workspaceId)),
            ]);
          });

    /** One of Slack's channel events (the service's `channelChanged`). */
    const channelChanged = (
      teamId: string,
      event: SlackChannelEvent | SlackChannelCreated,
      eventTime: number | null,
    ): Effect.Effect<ReadonlyArray<SlackChange>, WorkspacesUnavailable> =>
      Effect.gen(function* () {
        if (event.kind === "created") {
          return yield* autoSync.channelCreated(
            teamId,
            event.slackChannelId,
            event.creatorSlackUserId,
          );
        }
        // With `SLACK_BOT=off` the bot's Slack user is a stranger's, as before the bot.
        const outcome = yield* run(applySlackChannelEvent({ teamId, event, eventTime, withBot }));
        if (outcome === undefined) {
          return [];
        }
        const { workspaceId } = outcome;
        const changed =
          outcome.changed || outcome.linksChanged
            ? [{ workspaceId, linksChanged: outcome.linksChanged }]
            : [];
        // A read when one is due, which settles auto-sync after; else
        // auto-sync alone (a join of the person who connected).
        const readOrSettled = outcome.readDue
          ? yield* readChannelsSoon(workspaceId)
          : yield* autoSync.settle(workspaceId);
        // Slack said who is in a channel: the private channels auto-sync
        // made follow it, after the read a join to a linked channel makes
        // due (which writes the membership).
        const membership =
          event.kind === "memberJoined" || event.kind === "memberLeft"
            ? yield* autoSync.follow(workspaceId, {
                slackChannelId: event.slackChannelId,
                // A member event judges only its own person.
                judgedSlackUserId: event.slackUserId,
                ...(event.kind === "memberJoined" ? { joinedSlackUserId: event.slackUserId } : {}),
              })
            : [];
        return mergeChanges([...changed, ...readOrSettled, ...membership]);
      }).pipe(Effect.catchTags(databaseFailures));

    /**
     * The `ts` of the Slack channel's newest message (`null` for an empty
     * channel), read as the Zeke Sync bot where it is in the channel
     * (`readAsBot`, `SLACK_BOT=on`), else with the first connected account
     * that can: those Zeke knows are in it first, then, for a public
     * channel, the others, at most {@link boundaryReadersAtMost} of them,
     * starting further along that order each hour
     * ({@link boundaryReadersOf}). `paused` when Slack asked to wait: saved
     * for the whole workspace (`pauseSlackLinkBoundaryReads`), since its
     * limit is per workspace and method, so no other boundary read of it
     * calls Slack before then.
     * `failed` when Slack could not be reached or no account tried could
     * read it (the sweep tries again).
     */
    const boundaryOf = (
      link: SlackLinkToRead,
    ): Effect.Effect<
      | { readonly kind: "read"; readonly ts: string | null }
      | { readonly kind: "paused" }
      | { readonly kind: "failed" },
      WorkspacesUnavailable
    > =>
      Effect.gen(function* () {
        // Slack's rate limit pauses every boundary read of the workspace,
        // whoever read; Slack out of reach fails this one. `undefined` for
        // any other answer: the next reader tries.
        const stopsOn = (failure: unknown) =>
          Effect.gen(function* () {
            if (failure instanceof SlackRateLimited) {
              yield* run(
                pauseSlackLinkBoundaryReads({
                  workspaceId: link.workspaceId,
                  seconds: failure.retryAfterSeconds,
                }),
              ).pipe(Effect.catchTags(databaseFailures));
              return { kind: "paused" } as const;
            }
            if (failure instanceof SlackUnavailable) {
              return { kind: "failed" } as const;
            }
            return undefined;
          });
        // The bot first for named channels where it is in the channel (`SLACK_BOT=on`); never for DMs.
        if (!link.isDm) {
          const asBot = yield* readAsBot(link, "conversations.history", (token) =>
            slackApi.newestMessageTs(token, link.slackChannelId),
          ).pipe(Effect.result);
          if (Result.isSuccess(asBot) && Option.isSome(asBot.success)) {
            return { kind: "read", ts: asBot.success.value } as const;
          }
          if (Result.isFailure(asBot)) {
            const stopped = yield* stopsOn(asBot.failure);
            if (stopped !== undefined) {
              return stopped;
            }
          }
        }
        const tokens = yield* run(listSlackReadTokens(link.workspaceId)).pipe(
          Effect.catchTags(databaseFailures),
        );
        const inChannel = tokens.filter((entry) =>
          link.memberSlackUserIds.includes(entry.slackUserId),
        );
        const hour = Math.floor((yield* DateTime.now).epochMilliseconds / 3_600_000);
        const readers = boundaryReadersOf(
          link.isDm || link.isPrivate
            ? inChannel
            : [...inChannel, ...tokens.filter((entry) => !inChannel.includes(entry))],
          hour,
        );
        for (const entry of readers) {
          const answer = yield* withReadToken(link.workspaceId, entry, (token) =>
            slackApi.newestMessageTs(token, link.slackChannelId),
          ).pipe(Effect.result);
          if (Result.isSuccess(answer)) {
            return { kind: "read", ts: answer.success } as const;
          }
          const stopped = yield* stopsOn(answer.failure);
          if (stopped !== undefined) {
            return stopped;
          }
          // A dead or unreadable token was marked by `withStoredToken`;
          // the next account tries.
        }
        return { kind: "failed" } as const;
      });

    /**
     * Reads and saves the boundary of a link whose boundary is not read
     * yet, or marks that the read failed, for the sweep to try again. A
     * link whose workspace Slack asked to wait is marked without calling
     * Slack. Answers whether the link's attention changed (`saved`), and
     * whether the workspace's boundary reads are paused now.
     */
    const readBoundary = (link: SlackLinkToRead) =>
      Effect.gen(function* () {
        const read = link.paused ? ({ kind: "paused" } as const) : yield* boundaryOf(link);
        const ids = {
          workspaceId: link.workspaceId,
          linkId: link.linkId,
          activation: link.activation,
        };
        if (read.kind !== "read") {
          yield* Effect.logWarning(
            read.kind === "paused"
              ? "Reading a linked Slack channel's newest message waits for Slack's rate limit."
              : "Reading a linked Slack channel's newest message failed.",
          );
          yield* run(markSlackLinkBoundaryFailed(ids));
          return { saved: false, paused: read.kind === "paused" };
        }
        return {
          saved: yield* run(saveSlackLinkBoundary({ ...ids, boundaryTs: read.ts })),
          paused: false,
        };
      });

    /**
     * The Channels tab's row as `member` sees it after their link or
     * unlink committed, for the answer: `null` when it is no longer theirs
     * to see, `undefined` when it could not be read (the app loads the tab
     * again, as for a server before the answer carried it).
     */
    const rowAfterChange = (member: WorkspaceMember, slackChannelRowId: string) =>
      run(findSlackChannelRow(member, slackChannelRowId, { withBot })).pipe(
        Effect.map((row): SlackChannel | null => row ?? null),
        Effect.orElseSucceed(() => undefined),
      );

    /**
     * What every link does once it has committed: reads the Slack
     * channel's newest message for its boundary (after the commit, so a
     * message posted from now on is live's, never lost between the two),
     * puts the Zeke Sync bot in it (`SLACK_BOT=on`; `inviter`'s token
     * alone invites it to a private channel), and queues its history
     * copies, which wait for the boundary.
     */
    const afterLinked = (
      workspaceId: string,
      made: { readonly linkId: string; readonly historyCopyIds: ReadonlyArray<string> },
      inviter: WorkspaceMember | null,
    ) =>
      Effect.gen(function* () {
        const toRead = yield* run(findSlackLinkToRead({ workspaceId, linkId: made.linkId })).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (toRead !== undefined) {
          yield* readBoundary(toRead).pipe(
            Effect.catch(() =>
              Effect.logWarning("Saving a linked Slack channel's newest message failed."),
            ),
          );
        }
        if (withBot) {
          const target = yield* run(findSlackBotTarget({ workspaceId, linkId: made.linkId })).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          if (target !== undefined) {
            yield* botMembership.ensure(target, inviter);
          }
        }
        if (made.historyCopyIds.length > 0) {
          yield* options.work.enqueueHistory(made.historyCopyIds);
        }
      });

    const autoSync = makeSlackAutoSync({
      run,
      setUp: setUp !== undefined,
      withBot,
      slackApi,
      withReadToken,
      afterLinked,
      removeFilesNow,
      inBackground,
      rowAfterChange,
      sweepOnly: options.sweepOnly,
    });

    /** A read of the workspace's people after a request, within the background's time. */
    /**
     * Sends the live queue a pass of the authors' rewrite for the
     * workspace, after a write that may have changed someone's match: a
     * pass with nothing to do is one indexed read.
     */
    const authorsSoon = (workspaceId: string) => options.work.enqueueAuthors([workspaceId]);

    const readPeopleSoon = (workspaceId: string) =>
      setUp === undefined
        ? Effect.succeed<PeopleReadOutcome>({ ended: false })
        : peopleReader
            .read(workspaceId, backgroundReadBudget)
            .pipe(
              Effect.tap((outcome) =>
                outcome.ended ? afterMatchChanged(workspaceId) : Effect.void,
              ),
            );

    const completeCallback = (input: {
      readonly code: string | null;
      readonly state: string | null;
      readonly error: string | null;
    }): Effect.Effect<SlackCallbackOutcome> =>
      Effect.gen(function* () {
        if (setUp === undefined) {
          return { kind: "not-set-up" } as const;
        }
        const { state, code } = input;
        if (state === null || state === "" || state.length > callbackValueMaxLength) {
          return { kind: "expired" } as const;
        }
        const attempt = yield* run(spendSlackConnectState(yield* hashOneTimeValue(state)));
        if (attempt === undefined) {
          return { kind: "expired" } as const;
        }
        if (
          input.error !== null ||
          code === null ||
          code === "" ||
          code.length > callbackValueMaxLength
        ) {
          return { kind: "refused" } as const;
        }
        const grant = yield* slackApi.exchangeCode({
          code,
          redirectUri,
          clientId: setUp.clientId,
          clientSecret: setUp.clientSecret,
        });
        const owner = { workspaceId: attempt.workspaceId, userId: attempt.userId };
        const grantTeamId = grant.teamId;
        const botGrant = grant.bot;
        const key = yield* keyOf(setUp.tokenKeyBytes);
        /** `auth.test` with the bot's token, asked at most once: whose bot it is. */
        let botIdentity:
          | Option.Option<{
              readonly teamId: string;
              readonly slackUserId: string;
              readonly botId: string | null;
            }>
          | undefined;
        const identifyBot = Effect.suspend(() =>
          botGrant === undefined
            ? Effect.succeed(Option.none())
            : botIdentity !== undefined
              ? Effect.succeed(botIdentity)
              : slackApi.testAuth(botGrant.token).pipe(
                  Effect.option,
                  Effect.tap((found) =>
                    Effect.sync(() => {
                      botIdentity = found;
                    }),
                  ),
                ),
        );
        /** The bot's Slack user: Slack's `bot_user_id`, else `auth.test`'s. */
        const botUserIdOf = Effect.gen(function* () {
          if (botGrant === undefined) {
            return null;
          }
          if (botGrant.botUserId !== null) {
            return botGrant.botUserId;
          }
          const found = yield* identifyBot;
          return Option.isSome(found) ? found.value.slackUserId : null;
        });
        let botGivenUp = false;
        /**
         * The one way out for what the callback does not keep: the person's
         * token (`all`) and the bot's, queued for revocation, never revoked
         * here (the same grant may be connected already). The bot's is
         * queued once, encrypted for the workspace and the team, by its
         * Slack user; without a team (an Enterprise install) or a known bot
         * user it cannot be queued, and is revoked at once instead, unless
         * it is the very token the team's connected workspace's bot holds.
         */
        const giveUp = (what: "all" | "bot") =>
          Effect.gen(function* () {
            if (what === "all") {
              yield* queueGrant(owner, grant, grant.token);
            }
            if (botGrant === undefined || botGivenUp) {
              return;
            }
            botGivenUp = true;
            const botUserId = yield* botUserIdOf;
            if (grantTeamId === null || botUserId === null) {
              // The token the ready bot of the team's connected workspace
              // holds (this one or another) is left alone, as the queue's
              // claim would leave it.
              const held =
                grantTeamId === null ? undefined : yield* run(findReadySlackBotOfTeam(grantTeamId));
              if (held !== undefined && grantTeamId !== null) {
                const heldToken = yield* decryptToken(key, held.token, {
                  kind: "bot",
                  workspaceId: held.workspaceId,
                  slackTeamId: grantTeamId,
                }).pipe(Effect.option);
                if (Option.contains(heldToken, Redacted.value(botGrant.token))) {
                  return;
                }
              }
              // It cannot be queued (the queue keeps a token by its team
              // and Slack user), so it is revoked here, once, as a best
              // effort: `auth.revoke` with the token itself needs nothing
              // else. A failure leaves it at Slack.
              yield* Effect.logWarning(
                "A Slack bot token whose team or bot user is unknown cannot be queued; it is revoked at once.",
              );
              yield* slackApi
                .revoke(botGrant.token)
                .pipe(
                  Effect.catch((failure) =>
                    logSlackFailure("Revoking a Slack bot token that cannot be queued", failure),
                  ),
                );
              return;
            }
            yield* queueGrant(
              { kind: "bot", workspaceId: attempt.workspaceId, slackTeamId: grantTeamId },
              { teamId: grantTeamId, slackUserId: botUserId },
              botGrant.token,
            );
          });
        if (grantTeamId === null) {
          // An install for a whole Enterprise organisation, which Zeke
          // does not take: it connects one Slack workspace.
          yield* giveUp("all");
          return { kind: "refused" } as const;
        }
        if (grant.rotating || botGrant?.rotating === true) {
          // Token rotation is on for the app: its tokens expire, and Zeke
          // keeps no refresh token. Refused, and every token is queued.
          yield* Effect.logWarning(
            "Slack gave an expiring token (token rotation is on); the connection is refused.",
          );
          yield* giveUp("all");
          return { kind: "refused" } as const;
        }
        const who = yield* slackApi
          .testAuth(grant.token)
          .pipe(Effect.tapError(() => giveUp("all")));
        if (who.teamId !== grantTeamId || who.slackUserId !== grant.slackUserId) {
          yield* giveUp("all");
          return { kind: "refused" } as const;
        }
        // The bot is kept only for a workspace connection with
        // `SLACK_BOT=on`, once `auth.test` says it is a bot of this team;
        // any other bot token is queued and the person's connection goes on.
        let bot: SlackBotGrant | undefined;
        if (botGrant !== undefined) {
          if (!setUp.botOn || attempt.purpose !== "workspace") {
            yield* giveUp("bot");
          } else {
            const found = yield* identifyBot;
            const botWho = Option.getOrUndefined(found);
            if (
              botWho === undefined ||
              botWho.teamId !== grantTeamId ||
              botWho.botId === null ||
              botGrant.appId === null ||
              (botGrant.botUserId !== null && botGrant.botUserId !== botWho.slackUserId)
            ) {
              yield* giveUp("all");
              return { kind: "refused" } as const;
            }
            bot = {
              token: yield* encryptToken(key, Redacted.value(botGrant.token), {
                kind: "bot",
                workspaceId: attempt.workspaceId,
                slackTeamId: grantTeamId,
              }),
              botUserId: botWho.slackUserId,
              botId: botWho.botId,
              appId: botGrant.appId,
              scopes: botGrant.scopes,
            };
          }
        }
        const token = yield* encryptToken(key, Redacted.value(grant.token), owner);
        const finishCode = yield* generateOneTimeValue;
        const held = yield* run(
          holdSlackConnectResult(attempt.attemptId, {
            slackTeamId: grantTeamId,
            slackTeamName: grant.teamName ?? who.teamName ?? unnamedTeam,
            slackUserId: grant.slackUserId,
            scopes: grant.scopes,
            token,
            finishCodeHash: yield* hashOneTimeValue(finishCode),
            ...(bot === undefined ? {} : { bot }),
          }),
        ).pipe(Effect.tapError(() => giveUp("all")));
        if (!held) {
          yield* giveUp("all");
          return { kind: "expired" } as const;
        }
        return {
          kind: "ready",
          finishCode,
          attemptId: attempt.attemptId,
          desktopBuild: attempt.desktopBuild,
          workspaceName: attempt.workspaceName,
          purpose: attempt.purpose,
        } as const;
      }).pipe(
        Effect.catchTags({
          DatabaseError: (error) => callbackQueryFailed(`${error.reason} failed`),
          TimeoutError: () => callbackQueryFailed("timed out"),
        }),
        // Every failure left is Slack's: `callbackOutcomeOf` places each tag.
        Effect.catch((failure: SlackCallFailure) =>
          logSlackFailure("Connecting Slack", failure).pipe(
            Effect.as({ kind: callbackOutcomeOf(failure) } as const),
          ),
        ),
      );

    /** Sends the history queue the copies that have not moved for a while. */
    const sweepCopies = run(
      listStuckSlackHistoryCopies({
        limit: historySweepCopies,
        ...(options.sweepOnly === undefined ? {} : { onlyWorkspaceIds: options.sweepOnly }),
      }),
    ).pipe(
      Effect.flatMap((stuck) =>
        stuck.length === 0
          ? Effect.void
          : options.work
              .enqueueHistory(stuck)
              .pipe(
                Effect.andThen(
                  Effect.logInfo(`The Slack sweep sent ${stuck.length} history copies again.`),
                ),
              ),
      ),
      Effect.catchTags(databaseFailures),
      Effect.ignore,
    );

    const dmSync = makeSlackDmSync({ run });
    const routingNotes = RoutingNotes.fromDatabase(database);

    const dmDiscovery = makeSlackDmDiscovery({
      api: slackApi,
      run,
      withToken: (owner, token, call) =>
        setUp === undefined
          ? Effect.fail(new SlackUnavailable())
          : withStoredToken(setUp.tokenKeyBytes, owner, token, call),
      readBoundary: ({ workspaceId, linkId }) =>
        run(findSlackLinkToRead({ workspaceId, linkId })).pipe(
          Effect.flatMap((link) => (link === undefined ? Effect.void : readBoundary(link))),
          Effect.catch(() =>
            Effect.logWarning(
              "Reading a newly linked Slack DM's boundary failed; the sweep will retry.",
            ),
          ),
          Effect.asVoid,
        ),
      enqueueHistory: options.work.enqueueHistory,
      enqueuePromotion: options.work.enqueueDmPromotion,
      rooms,
      routingNotes,
    });

    const afterMatchChanged = (workspaceId: string) =>
      authorsSoon(workspaceId).pipe(
        Effect.andThen(inBackground(dmDiscovery.promoteAfterMatch(workspaceId))),
      );

    const dmRemoval = makeSlackDmRemoval({
      run,
      removeFilesNow,
      enqueueRemoval: options.work.enqueueDmRemoval,
      rooms,
      routingNotes,
    });

    return Slack.of({
      available: setUp !== undefined,

      connection,

      startConnect: (member, request) =>
        Effect.gen(function* () {
          if (setUp === undefined) {
            return yield* notSetUp;
          }
          const state = yield* generateOneTimeValue;
          const requestDms = request.purpose === "own" && request.dms === true;
          const started = yield* run(
            startSlackConnectAttempt(member, {
              purpose: request.purpose,
              desktopBuild: request.desktopBuild,
              stateHash: yield* hashOneTimeValue(state),
              requestDms,
            }),
          ).pipe(
            Effect.catchTags({
              ...writeFailures,
              SlackAttemptsWaiting: () => Effect.fail(tooManyAttempts),
              SlackNotConnectedHere: () => Effect.fail(notConnected),
              SlackDmSyncNotAllowed: () => Effect.fail(dmSyncDisabled),
            }),
          );
          // The bot is asked for only by a workspace connection on a
          // server with `SLACK_BOT=on`, which names the Slack workspace
          // already connected (approving Zeke Sync re-runs the connection
          // there); with it off, the address is as it was before the bot.
          const askBot = setUp.botOn && request.purpose === "workspace";
          // `emoji:read` only for an owner or admin, and only for a
          // connection made for importing the emoji or by someone who
          // granted it before (connecting again without it must not lose
          // it): nobody else is asked for it.
          const grantedEmojiRead =
            started.grantedScopes !== null && grantsEmojiRead(started.grantedScopes);
          const askEmoji =
            canImportSlackEmoji(member.role) && (request.emoji === true || grantedEmojiRead);
          const askDms = asksDmScopes({
            purpose: request.purpose,
            allowDmSync: started.allowDmSync,
            requestDms,
            grantedScopes: started.grantedScopes,
            dmSyncActiveOrRevoked: started.dmSyncActiveOrRevoked,
          });
          return {
            _tag: "SlackConnectStarted" as const,
            authorizeUrl: slackAuthorizeUrl({
              clientId: Redacted.value(setUp.clientId),
              state,
              redirectUri,
              scopes: slackUserScopesToAsk(setUp.askReadMarks, setUp.botOn, askEmoji, askDms),
              ...(askBot ? { botScopes: slackBotScopes } : {}),
              team: request.purpose === "own" || askBot ? started.connectedTeamId : null,
            }),
            attemptId: started.attemptId,
          };
        }),

      completeCallback,

      finish: (user, code) =>
        Effect.gen(function* () {
          if (setUp === undefined) {
            return yield* notSetUp;
          }
          const codeHash = yield* hashOneTimeValue(code);
          const found = yield* run(findSlackConnectFinish(codeHash, user.id)).pipe(
            Effect.catchTags(databaseFailures),
          );
          if (found === undefined) {
            return yield* connectNotFound;
          }
          const member = yield* run(
            findWorkspaceMember({ workspaceId: found.workspaceId, userId: user.id }),
          ).pipe(
            Effect.catchTags({
              ...databaseFailures,
              NotAWorkspaceMember: () => Effect.fail(connectNotFound),
            }),
          );
          /**
           * A refusal that ends the attempt: its code stops working, and
           * the token Slack gave it is queued and revoked after the
           * answer, unless that Slack account is live by then (the claim).
           */
          const refuse = <E>(answer: E) =>
            run(endSlackConnectAttempt(member, codeHash)).pipe(
              Effect.flatMap((queued) =>
                queued === undefined ? Effect.void : revokeQueuedSoon([queued]),
              ),
              // The sweep revokes it within the hour if this failed.
              Effect.catchTags(databaseFailures),
              Effect.ignore,
              Effect.andThen(Effect.fail(answer)),
            );
          const finished = yield* run(finishSlackConnect(member, codeHash)).pipe(
            Effect.catchTags({
              ...databaseFailures,
              // Removed meanwhile: the code no longer works for them.
              NotAWorkspaceMember: () => Effect.fail(connectNotFound),
              SlackFinishNotFound: () => Effect.fail(connectNotFound),
              WorkspaceRoleNotAllowed: () => refuse(workspaceActionNotAllowed),
              SlackTeamInUse: () => refuse(teamTaken),
              SlackWorkspaceOnOtherTeam: () => refuse(alreadyConnected),
              SlackAccountInUse: () => refuse(accountInUse),
              SlackNotConnectedHere: () => refuse(notConnected),
              SlackAccountOnOtherTeam: () => refuse(otherTeam),
            }),
          );
          yield* revokeQueuedSoon(finished.revokeIds);
          // Connecting one's own account matches them to their Slack person.
          yield* afterMatchChanged(member.workspaceId);
          const current = yield* connection(member);
          if (finished.dmSyncActivated) {
            yield* inBackground(
              dmDiscovery
                .runForMember({ workspaceId: member.workspaceId, userId: member.userId })
                .pipe(Effect.asVoid),
            );
          }
          return {
            workspaceId: member.workspaceId,
            connection: current,
            readPeople:
              finished.purpose === "workspace"
                ? readPeopleSoon(member.workspaceId)
                : Effect.succeed<PeopleReadOutcome>({ ended: false }),
            readChannels: readChannelsSoon(member.workspaceId),
            addBot:
              finished.botApproved && withBot
                ? addApprovedBot(member)
                : Effect.succeed<ReadonlyArray<SlackChange>>([]),
            botApproved: finished.botApproved && withBot,
          };
        }),

      disconnect: (member) =>
        Effect.gen(function* () {
          const queued = yield* run(disconnectSlackWorkspace(member)).pipe(
            Effect.catchTags(writeFailures),
          );
          yield* revokeQueuedSoon(queued);
        }),

      revokeQueuedSoon,

      disconnectOwn: (member, disconnectOptions) =>
        Effect.gen(function* () {
          const queued = yield* run(disconnectOwnSlackAccount(member, disconnectOptions)).pipe(
            Effect.catchTags({
              ...databaseFailures,
              NotAWorkspaceMember: writeFailures.NotAWorkspaceMember,
            }),
          );
          yield* revokeQueuedSoon(queued);
          if (disconnectOptions?.removeCopies === true) {
            yield* options.work.enqueueDmRemoval([
              { workspaceId: member.workspaceId, userId: member.userId },
            ]);
          }
        }),

      people: (member, input) =>
        Effect.gen(function* () {
          const after = yield* decodePeopleCursor(input.cursor);
          const page = yield* run(
            listSlackPeople(member, {
              listing: input.listing,
              query: input.query,
              after,
              limit: input.limit,
            }),
          ).pipe(
            Effect.catchTags({
              ...databaseFailures,
              WorkspaceRoleNotAllowed: writeFailures.WorkspaceRoleNotAllowed,
            }),
          );
          if (page.rematched) {
            yield* afterMatchChanged(member.workspaceId);
          }
          return {
            _tag: "SlackPeoplePage" as const,
            people: page.people,
            nextCursor: page.next === null ? null : encodePeopleCursor(page.next),
            matchedUserIds: page.matchedUserIds,
            // Only for a request that named a tab: an answer to an app before
            // tabs stays as it was.
            ...(input.listing.kind === "everyone" ? {} : { tab: input.listing.kind }),
            ...(page.counts === null ? {} : { counts: page.counts }),
          };
        }),

      picture: (member, personId) =>
        Effect.gen(function* () {
          const address = yield* run(findSlackPersonPicture(member, personId)).pipe(
            Effect.catchTags(databaseFailures),
          );
          if (address === undefined) {
            return yield* noPicture;
          }
          return yield* slackApi.picture(address).pipe(Effect.mapError(() => noPicture));
        }),

      matchPerson: (member, input) =>
        run(matchSlackPerson(member, input)).pipe(
          Effect.tap(() => afterMatchChanged(member.workspaceId)),
          Effect.catchTags({
            ...writeFailures,
            SlackPersonMissing: () => Effect.fail(personNotFound),
            SlackMatchMemberMissing: () => Effect.fail(matchMemberNotFound),
            SlackMemberMatched: () => Effect.fail(matchTaken),
          }),
        ),

      refreshPeople: (member) =>
        Effect.gen(function* () {
          yield* run(requestSlackPeopleRefresh(member)).pipe(
            Effect.catchTags({
              ...writeFailures,
              SlackPeopleNotConnected: () => Effect.fail(notConnected),
            }),
          );
          yield* run(requestSlackChannelsRefresh(member)).pipe(
            Effect.catchTags({
              ...writeFailures,
              SlackChannelsNotConnected: () => Effect.fail(notConnected),
            }),
          );
          return {
            readPeople: readPeopleSoon(member.workspaceId),
            readChannels: readChannelsSoon(member.workspaceId),
          };
        }),

      channels: (member, input) =>
        Effect.gen(function* () {
          const after = yield* decodeChannelsCursor(input.cursor);
          const page = yield* run(
            listSlackChannels(member, { query: input.query, after, limit: input.limit, withBot }),
          ).pipe(
            Effect.catchTags({
              ...databaseFailures,
              WorkspaceRoleNotAllowed: writeFailures.WorkspaceRoleNotAllowed,
            }),
          );
          return {
            _tag: "SlackChannelsPage" as const,
            channels: page.channels,
            nextCursor: page.next === null ? null : encodeChannelsCursor(page.next),
          };
        }),

      link: (member, request) =>
        Effect.gen(function* () {
          // The role read with this request: nobody else makes Zeke call
          // Slack. The write checks it again, locked.
          if (!canManageSlack(member.role)) {
            return yield* workspaceActionNotAllowed;
          }
          if (setUp === undefined) {
            return yield* notSetUp;
          }
          const made = yield* run(
            linkSlackChannel(member, {
              slackChannelRowId: request.slackChannelId,
              target: request.target,
            }),
          ).pipe(
            Effect.catchTags({
              ...writeFailures,
              NoChannelAccess: () => Effect.fail(zekeChannelNotFound),
              SlackChannelMissing: () => Effect.fail(slackChannelNotFound),
              SlackLinkTaken: () => Effect.fail(linkTaken),
              SlackLinkNotPrivate: () => Effect.fail(linkNotPrivate),
              // Only auto-sync's "Link to it" asks for the same visibility.
              SlackLinkNotPublic: () => Effect.fail(linkNotPublic),
              ChannelNameInUse: () => Effect.fail(channelNameTaken),
            }),
          );
          // The person who linked invites the bot to a private channel.
          yield* afterLinked(member.workspaceId, made, member);
          return { ...made, channel: yield* rowAfterChange(member, request.slackChannelId) };
        }),

      botOn: withBot,

      icon: (token) => (withBot ? icons.icon(token) : Effect.succeed(Option.none())),

      addBot: (member, linkId) =>
        Effect.gen(function* () {
          // With `SLACK_BOT=off` the same answer for every member, before
          // anything else is asked.
          if (!withBot) {
            return Option.none();
          }
          // The role read with this request; the bot is put back only by
          // an owner's or admin's press.
          if (!canManageSlack(member.role)) {
            return yield* workspaceActionNotAllowed;
          }
          const ready = yield* run(findSlackBotToken(member.workspaceId)).pipe(
            Effect.catchTags(databaseFailures),
          );
          if (ready === undefined) {
            return Option.none();
          }
          const target = yield* run(
            findSlackBotTarget({ workspaceId: member.workspaceId, linkId }),
          ).pipe(Effect.catchTags(databaseFailures));
          if (target === undefined) {
            return yield* linkNotFound;
          }
          // A row the tab does not list for them (a private channel they
          // are not in, in Slack or in its Zeke channel): the same answer
          // as a link that is not there, and nothing written.
          const seen = yield* run(findSlackChannelRow(member, target.slackChannelRowId)).pipe(
            Effect.catchTags(databaseFailures),
          );
          if (seen === undefined) {
            return yield* linkNotFound;
          }
          yield* botMembership.ensure(target, member, { force: true });
          const channel = yield* rowAfterChange(member, target.slackChannelRowId);
          return Option.some({ channel: channel ?? null });
        }),

      unlink: (member, linkId) =>
        Effect.gen(function* () {
          const ended = yield* run(unlinkSlackChannel(member, linkId)).pipe(
            Effect.catchTags({
              ...writeFailures,
              SlackLinkMissing: () => Effect.fail(linkNotFound),
            }),
          );
          return { ...ended, channel: yield* rowAfterChange(member, ended.slackChannelRowId) };
        }),

      linkChoices: (member, slackChannelId) =>
        run(listSlackLinkChoices(member, slackChannelId)).pipe(
          Effect.map((channels) => ({ _tag: "SlackLinkChoices" as const, channels })),
          Effect.catchTags({
            ...databaseFailures,
            WorkspaceRoleNotAllowed: writeFailures.WorkspaceRoleNotAllowed,
            SlackChannelMissing: () => Effect.fail(slackChannelNotFound),
          }),
        ),

      setAutoSync: autoSync.setAutoSync,

      autoSyncList: autoSync.list,

      autoSyncAct: autoSync.act,

      zekeWroteIn: (access) =>
        run(endsAutoSyncUndo(access)).pipe(
          Effect.map((ended): ReadonlyArray<SlackChange> =>
            ended ? [{ workspaceId: access.workspaceId, linksChanged: false }] : [],
          ),
          Effect.orElseSucceed((): ReadonlyArray<SlackChange> => []),
        ),

      channelChanged,

      personChanged: (teamId, user) =>
        Effect.gen(function* () {
          // An event's object says the email by having the field.
          const person = toPersonInput(user, teamId, true);
          if (Option.isNone(person)) {
            return [];
          }
          const saved = yield* run(saveSlackPersonFromEvent({ teamId, person: person.value }));
          // A match or a name changed: their messages are rewritten or stamped.
          if (saved?.authorsDue === true) {
            yield* authorsSoon(saved.workspaceId);
          }
          return saved?.shownChanged === true ? [saved.workspaceId] : [];
        }).pipe(Effect.catchTags(databaseFailures)),

      withAccountToken,

      withBotToken,

      deleteForModerator,

      isSigned: ({ timestamp, signature, body }) =>
        setUp === undefined
          ? Effect.succeed(false)
          : Effect.gen(function* () {
              const nowSeconds = Math.floor((yield* DateTime.now).epochMilliseconds / 1000);
              return yield* isSlackSigned({
                signingSecret: Redacted.value(setUp.signingSecret),
                timestamp,
                signature,
                body,
                nowSeconds,
              });
            }),

      tokensRevoked: (teamId, slackUserIds, botUserIds = []) =>
        run(markSlackTokensRevoked({ teamId, slackUserIds, botUserIds })).pipe(
          Effect.tap((revoked) =>
            revoked.disconnected
              ? Effect.logWarning(
                  "Slack revoked a workspace's last Slack token; the workspace is marked disconnected.",
                )
              : Effect.void,
          ),
          // The bot's token, when the workspace's last user token went.
          Effect.tap((revoked) => revokeQueuedSoon(revoked.queued)),
          Effect.map((revoked) =>
            revoked.workspaceIds.map((workspaceId) => ({
              workspaceId,
              // The bot's token ended: the channel list's `botPosts` with it.
              linksChanged: revoked.disconnected || (botChangesLinks && botUserIds.length > 0),
            })),
          ),
          Effect.catchTags(databaseFailures),
        ),

      appUninstalled: (teamId) =>
        run(markSlackAppUninstalled({ teamId })).pipe(
          // The bot's token, queued with the uninstall.
          Effect.tap((ended) =>
            ended === undefined ? Effect.void : revokeQueuedSoon(ended.queued),
          ),
          Effect.map((ended) => ended?.workspaceId),
          Effect.catchTags(databaseFailures),
        ),

      ...inbox,

      sweepInbox: inbox.sweepInbox.pipe(Effect.andThen(readMarks.sweep)),

      takeOutbound: outbound.take,

      sendToSlack: (jobIds) => options.work.enqueueOutbound(jobIds),

      markReadInSlack: readMarks.markSoon,

      readFromSlack: (member, admit) =>
        setUp === undefined
          ? Effect.succeed({ checked: 0, moved: [] })
          : readMarks.readFromSlack(member, admit).pipe(Effect.catchTags(databaseFailures)),

      takeReadMarks: readMarks.take,

      takeHistoryStep: history.step,

      takeFileStep: files.step,

      takeUploadStep: outbound.takeUploads,

      fileRemovedInSlack: files.removedInSlack,

      downloadFile: fileDownloads.downloadFile,

      sweepHistory: Effect.gen(function* () {
        yield* sweepCopies;
        yield* run(
          listStuckSlackFiles({
            limit: filesSweepMessages,
            ...(options.sweepOnly === undefined ? {} : { onlyWorkspaceIds: options.sweepOnly }),
          }),
        ).pipe(
          Effect.flatMap((stuck) =>
            stuck.length === 0
              ? Effect.void
              : options.work
                  .enqueueSlackFiles(stuck)
                  .pipe(
                    Effect.andThen(
                      Effect.logInfo(`The Slack sweep sent ${stuck.length} messages' files again.`),
                    ),
                  ),
          ),
          Effect.catchTags(databaseFailures),
          Effect.ignore,
        );
        if (setUp !== undefined) {
          yield* history.pickUp(options.sweepOnly);
        }
        yield* emojiImports.sweep(options.sweepOnly);
        yield* dmRemoval.sweep(options.sweepOnly);
      }),

      emojiImport: emojiImports.status,

      startEmojiImport: emojiImports.start,

      takeEmojiImportStep: emojiImports.step,

      setAllowDmSync: dmSync.setAllow,

      startDmSync: (member) =>
        dmSync
          .start(member)
          .pipe(
            Effect.tap(({ activated }) =>
              activated
                ? inBackground(
                    dmDiscovery
                      .runForMember({ workspaceId: member.workspaceId, userId: member.userId })
                      .pipe(Effect.asVoid),
                  )
                : Effect.void,
            ),
          ),

      stopDmSync: (member, stopOptions) =>
        dmSync
          .stop(member, stopOptions)
          .pipe(
            Effect.tap(({ removing }) =>
              removing
                ? options.work.enqueueDmRemoval([
                    { workspaceId: member.workspaceId, userId: member.userId },
                  ])
                : Effect.void,
            ),
          ),

      takeDmRemovalStep: dmRemoval.step,

      discoverUnseenDm: dmDiscovery.discoverUnseenDm,

      takeDmPromotionStep: dmDiscovery.takePromotionStep,

      sweep: Effect.gen(function* () {
        yield* run(
          sweepSlackConnectAttempts(
            options.sweepOnly === undefined ? {} : { onlyWorkspaceIds: options.sweepOnly },
          ),
        ).pipe(
          Effect.tap(({ deleted }) =>
            deleted === 0
              ? Effect.void
              : Effect.logInfo(`The Slack sweep removed ${deleted} expired attempts.`),
          ),
          Effect.catchTags(databaseFailures),
          Effect.ignore,
        );
        // A bot a Worker from before the bot left ready on a disconnected
        // workspace (a rollback) is queued, then revoked with the rest.
        yield* run(
          releaseSlackBotsOfDisconnected(
            options.sweepOnly === undefined ? {} : { onlyWorkspaceIds: options.sweepOnly },
          ),
        ).pipe(
          Effect.tap((queued) =>
            queued.length === 0
              ? Effect.void
              : Effect.logInfo(
                  `The Slack sweep queued ${queued.length} bot tokens of disconnected workspaces.`,
                ),
          ),
          Effect.catchTags(databaseFailures),
          Effect.ignore,
        );
        // The attempts' failure never skips the queue: it holds what earlier
        // paths queued as well.
        yield* revokeQueued();
        if (setUp === undefined) {
          return [];
        }
        const due = yield* run(
          listDueSlackPeopleReads(
            options.sweepOnly === undefined
              ? { limit: sweepReadsPerRun }
              : { limit: sweepReadsPerRun, onlyWorkspaceIds: options.sweepOnly },
          ),
        ).pipe(
          Effect.catchTags(databaseFailures),
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
        );
        // Each workspace that changed, and whether its links did.
        const changed = new Map<string, boolean>();
        const note = (workspaceId: string, linksChanged: boolean) =>
          changed.set(workspaceId, (changed.get(workspaceId) ?? false) || linksChanged);
        for (const workspaceId of due) {
          const outcome = yield* peopleReader.read(workspaceId, sweepReadBudget);
          if (outcome.ended) {
            note(workspaceId, false);
            yield* authorsSoon(workspaceId);
          }
        }
        const channelsDue = yield* run(
          listDueSlackChannelsReads(
            options.sweepOnly === undefined
              ? { limit: sweepReadsPerRun }
              : { limit: sweepReadsPerRun, onlyWorkspaceIds: options.sweepOnly },
          ),
        ).pipe(
          Effect.catchTags(databaseFailures),
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
        );
        for (const workspaceId of channelsDue) {
          const outcome = yield* channelsReader.read(workspaceId, sweepReadBudget);
          if (outcome.ended || outcome.linksChanged) {
            note(workspaceId, outcome.linksChanged);
          }
        }
        // Auto-sync: what the reads (or events missed) left to link, the
        // removals Undo started, and the old notes of joins.
        const synced = yield* autoSync.sweep;
        // Links whose boundary a read could not save at the link.
        const linksToRead = yield* run(
          listSlackLinksToRead(
            options.sweepOnly === undefined
              ? { limit: sweepLinksPerRun }
              : { limit: sweepLinksPerRun, onlyWorkspaceIds: options.sweepOnly },
          ),
        ).pipe(
          Effect.catchTags(databaseFailures),
          Effect.orElseSucceed((): ReadonlyArray<SlackLinkToRead> => []),
        );
        // A workspace Slack asked to wait gets no more boundary reads this sweep.
        const paused = new Set<string>();
        for (const link of linksToRead) {
          if (paused.has(link.workspaceId)) {
            continue;
          }
          const read = yield* readBoundary(link).pipe(
            Effect.orElseSucceed(() => ({ saved: false, paused: false })),
          );
          if (read.paused) {
            paused.add(link.workspaceId);
          }
          if (read.saved) {
            // A boundary changes only the tab's attention, never the channel list.
            note(link.workspaceId, false);
          }
        }
        // The bot, once approved (`SLACK_BOT=on`): public links to try
        // again, private ones never tried (noted for a person to add).
        if (withBot) {
          const botTargets = yield* run(
            listSlackBotTargetsDue(
              options.sweepOnly === undefined
                ? { limit: sweepBotTargetsPerRun }
                : { limit: sweepBotTargetsPerRun, onlyWorkspaceIds: options.sweepOnly },
            ),
          ).pipe(
            Effect.catchTags(databaseFailures),
            Effect.orElseSucceed((): ReadonlyArray<SlackBotTarget> => []),
          );
          for (const workspaceId of new Set(botTargets.map((target) => target.workspaceId))) {
            const ofWorkspace = botTargets.filter((target) => target.workspaceId === workspaceId);
            if (yield* ensureBotIn(ofWorkspace, null)) {
              note(workspaceId, botChangesLinks);
            }
          }
        }
        // Sweeps due per-person DM discoveries (paused/resumable/missed).
        yield* dmDiscovery.sweep(options.sweepOnly);
        // Paginates all workspaces with pending DM participant promotions so
        // persistent key collisions in earlier workspaces never starve later ones.
        yield* dmDiscovery.sweepPromotions(options.sweepOnly);
        return mergeChanges([
          ...[...changed].map(([workspaceId, linksChanged]) => ({ workspaceId, linksChanged })),
          ...synced,
        ]);
      }),
    });
  };
}
