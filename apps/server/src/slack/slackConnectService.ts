import {
  countSlackChannels,
  disconnectOwnSlackAccount,
  disconnectSlackWorkspace,
  endSlackConnectAttempt,
  findSlackAccountToken,
  findSlackAutoSync,
  findSlackBotToken,
  findSlackConnectFinish,
  findSlackConnection,
  findSlackPeopleSummary,
  findWorkspaceMember,
  finishSlackConnect,
  markSlackAppUninstalled,
  markSlackTokensRevoked,
  type SlackConnectionDetails,
  type SlackPeopleSummary,
  startSlackConnectAttempt,
  type WorkspaceMember,
} from "@zeke/db";
import {
  SlackAlreadyConnected,
  SlackConnectNotFound,
  type SlackConnection,
  SlackOtherTeam,
  SlackTeamTaken,
  SlackTooManyAttempts,
  type StartSlackConnectRequest,
  WorkspaceActionNotAllowed,
} from "@zeke/shared/Server";
import { grantsBotInvites } from "@zeke/shared/slackBot";
import type { SlackReadMarkState } from "@zeke/shared/slackReadMarks";
import { canImportSlackEmoji, canManageSlack } from "@zeke/shared/workspacePermissions";
import { DateTime, Effect, Redacted } from "effect";
import type { SignedInUser } from "../Auth.ts";
import { generateOneTimeValue, hashOneTimeValue } from "../oneTimeValues.ts";
import type { Rooms } from "../Rooms.ts";
import { databaseFailures, workspaceActionNotAllowed, writeFailures } from "../Workspaces.ts";
import type { PeopleReadOutcome } from "./peopleRead.ts";
import { asksDmScopes, dmSyncDisabled } from "./slackDmSync.ts";
import {
  grantsEmojiRead,
  grantsReadMarks,
  slackAuthorizeUrl,
  slackBotScopesToAsk,
  slackRedirectUri,
  slackUserScopesToAsk,
} from "./slackOAuth.ts";
import { notConnected, notSetUp } from "./slackRefusals.ts";
import { isSlackSigned } from "./slackSignature.ts";
import { decryptToken } from "./slackTokens.ts";
import type { SlackTokenVault } from "./slackTokenVault.ts";
import type { RunDatabase, SlackChange, SlackSetUp } from "./slackTypes.ts";
import type { SlackWork } from "./slackWork.ts";

/**
 * Slack workspace & personal account connection lifecycle: reading connection
 * status, starting/finishing OAuth, disconnecting, verifying signed events,
 * and handling `tokens_revoked` / `app_uninstalled` webhooks.
 */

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
                  ...(details.workspace.status === "connected"
                    ? {
                        sharedChannels: {
                          enabled: details.workspace.allowSharedChannels,
                          hasScopes: details.workspace.hasSharedChannelScopes,
                          ...(canManage ? { canChange: true as const } : {}),
                        },
                      }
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

export interface SlackConnectServiceDeps {
  readonly run: RunDatabase;
  readonly setUp: SlackSetUp | undefined;
  readonly publicOrigin: string;
  readonly withBot: boolean;
  readonly botChangesLinks: boolean;
  readonly inBackground: Rooms["Service"]["inBackground"];
  readonly tokens: Pick<
    SlackTokenVault,
    "keyOf" | "revokeQueuedSoon" | "accountTokenDead" | "botTokenDead"
  >;
  readonly readPeopleSoon: (workspaceId: string) => Effect.Effect<PeopleReadOutcome>;
  readonly readChannelsSoon: (workspaceId: string) => Effect.Effect<ReadonlyArray<SlackChange>>;
  readonly addApprovedBot: (member: WorkspaceMember) => Effect.Effect<ReadonlyArray<SlackChange>>;
  readonly afterMatchChanged: (workspaceId: string) => Effect.Effect<void>;
  readonly runDmDiscoveryForMember: (input: {
    readonly workspaceId: string;
    readonly userId: string;
  }) => Effect.Effect<void>;
  readonly enqueueDmRemoval: SlackWork["enqueueDmRemoval"];
  /** Takes the Slack workspace's picture as the workspace's own (`slackTeamIcon.ts`). Never fails. */
  readonly importTeamIcon: (member: WorkspaceMember) => Effect.Effect<boolean>;
}

export const makeSlackConnectService = (deps: SlackConnectServiceDeps) => {
  const {
    run,
    setUp,
    publicOrigin,
    withBot,
    botChangesLinks,
    inBackground,
    tokens,
    readPeopleSoon,
    readChannelsSoon,
    addApprovedBot,
    afterMatchChanged,
    runDmDiscoveryForMember,
    enqueueDmRemoval,
    importTeamIcon,
  } = deps;
  const redirectUri = slackRedirectUri(publicOrigin);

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
          const key = yield* tokens.keyOf(setUp.tokenKeyBytes);
          const readable = yield* decryptToken(key, stored.token, member).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          if (!readable) {
            yield* tokens.accountTokenDead(member, stored.token.iv, "unreadable");
          }
        }
        // The bot's too, with `SLACK_BOT=on`: the view never says it is
        // ready with a token Zeke cannot read.
        if (setUp.botOn) {
          const bot = yield* run(findSlackBotToken(member.workspaceId));
          if (bot !== undefined) {
            const key = yield* tokens.keyOf(setUp.tokenKeyBytes);
            const readable = yield* decryptToken(key, bot.token, {
              kind: "bot",
              workspaceId: member.workspaceId,
              slackTeamId: bot.slackTeamId,
            }).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
            if (!readable) {
              yield* tokens.botTokenDead(member.workspaceId, bot.token.iv, "unreadable");
            }
          }
        }
      }
      const details = yield* run(findSlackConnection(member));
      const people = details.workspace === null ? null : yield* run(findSlackPeopleSummary(member));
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

  const startConnect = (member: WorkspaceMember, request: StartSlackConnectRequest) =>
    Effect.gen(function* () {
      if (setUp === undefined) {
        return yield* notSetUp;
      }
      const state = yield* generateOneTimeValue;
      const requestDms = request.purpose === "own" && request.dms === true;
      const requestSharedChannels =
        setUp.botOn && request.purpose === "workspace" && request.sharedChannels === true;
      const started = yield* run(
        startSlackConnectAttempt(member, {
          purpose: request.purpose,
          desktopBuild: request.desktopBuild,
          stateHash: yield* hashOneTimeValue(state),
          requestDms,
          requestSharedChannels,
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
      // Incremental Slack Connect bot scopes are requested only when the
      // admin explicitly opts in (`sharedChannels: true`) or reconnects a
      // workspace that already enabled or granted them.
      const askBot = setUp.botOn && request.purpose === "workspace";
      const askSharedChannels =
        askBot &&
        (requestSharedChannels || started.allowSharedChannels || started.botHasSharedChannelScopes);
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
          ...(askBot ? { botScopes: slackBotScopesToAsk(askSharedChannels) } : {}),
          team: request.purpose === "own" || askBot ? started.connectedTeamId : null,
        }),
        attemptId: started.attemptId,
      };
    });

  const finish = (user: SignedInUser, code: string) =>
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
            queued === undefined ? Effect.void : tokens.revokeQueuedSoon([queued]),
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
      yield* tokens.revokeQueuedSoon(finished.revokeIds);
      // Connecting one's own account matches them to their Slack person.
      yield* afterMatchChanged(member.workspaceId);
      // Read the status snapshot before kicking off discovery (so callers see
      // `discovering: true`), while still scheduling discovery if the read fails.
      const current = yield* connection(member).pipe(
        Effect.ensuring(
          finished.dmSyncActivated
            ? inBackground(
                runDmDiscoveryForMember({
                  workspaceId: member.workspaceId,
                  userId: member.userId,
                }),
              )
            : Effect.void,
        ),
      );
      return {
        workspaceId: member.workspaceId,
        member,
        connection: current,
        readPeople:
          finished.purpose === "workspace"
            ? readPeopleSoon(member.workspaceId)
            : Effect.succeed<PeopleReadOutcome>({ ended: false }),
        importTeamIcon:
          finished.purpose === "workspace" ? importTeamIcon(member) : Effect.succeed(false),
        readChannels: readChannelsSoon(member.workspaceId),
        addBot:
          finished.botApproved && withBot
            ? addApprovedBot(member)
            : Effect.succeed<ReadonlyArray<SlackChange>>([]),
        botApproved: finished.botApproved && withBot,
      };
    });

  const disconnect = (member: WorkspaceMember) =>
    Effect.gen(function* () {
      const queued = yield* run(disconnectSlackWorkspace(member)).pipe(
        Effect.catchTags(writeFailures),
      );
      yield* tokens.revokeQueuedSoon(queued);
    });

  const disconnectOwn = (
    member: WorkspaceMember,
    disconnectOptions?: { readonly removeCopies?: boolean },
  ) =>
    Effect.gen(function* () {
      const queued = yield* run(disconnectOwnSlackAccount(member, disconnectOptions)).pipe(
        Effect.catchTags({
          ...databaseFailures,
          NotAWorkspaceMember: writeFailures.NotAWorkspaceMember,
        }),
      );
      yield* tokens.revokeQueuedSoon(queued);
      if (disconnectOptions?.removeCopies === true) {
        yield* enqueueDmRemoval([{ workspaceId: member.workspaceId, userId: member.userId }]);
      }
    });

  const isSigned = ({
    timestamp,
    signature,
    body,
  }: {
    readonly timestamp: string | undefined;
    readonly signature: string | undefined;
    readonly body: Uint8Array;
  }) =>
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
        });

  const tokensRevoked = (
    teamId: string,
    slackUserIds: ReadonlyArray<string>,
    botUserIds: ReadonlyArray<string> = [],
  ) =>
    run(markSlackTokensRevoked({ teamId, slackUserIds, botUserIds })).pipe(
      Effect.tap((revoked) =>
        revoked.disconnected
          ? Effect.logWarning(
              "Slack revoked a workspace's last Slack token; the workspace is marked disconnected.",
            )
          : Effect.void,
      ),
      // The bot's token, when the workspace's last user token went.
      Effect.tap((revoked) => tokens.revokeQueuedSoon(revoked.queued)),
      Effect.map((revoked) =>
        revoked.workspaceIds.map((workspaceId) => ({
          workspaceId,
          // The bot's token ended: the channel list's `botPosts` with it.
          linksChanged: revoked.disconnected || (botChangesLinks && botUserIds.length > 0),
        })),
      ),
      Effect.catchTags(databaseFailures),
    );

  const appUninstalled = (teamId: string) =>
    run(markSlackAppUninstalled({ teamId })).pipe(
      // The bot's token, queued with the uninstall.
      Effect.tap((ended) =>
        ended === undefined ? Effect.void : tokens.revokeQueuedSoon(ended.queued),
      ),
      Effect.map((ended) => ended?.workspaceId),
      Effect.catchTags(databaseFailures),
    );

  return {
    connection,
    startConnect,
    finish,
    disconnect,
    disconnectOwn,
    isSigned,
    tokensRevoked,
    appUninstalled,
  };
};
