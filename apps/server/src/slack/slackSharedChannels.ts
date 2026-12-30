import {
  createSlackSharedChannelLink,
  type PreparedSlackSharedChannel,
  prepareSlackSharedChannel,
  resolveSlackSharedInvite,
  setSlackAllowSharedChannels,
  type SlackSharedChannelLinkMade,
  type WorkspaceMember,
} from "@zeke/db";
import {
  ChannelNameTaken,
  type CreateSlackSharedChannelRequest,
  normalizeInviteEmail,
  type SlackNotConnected,
  type SlackNotSetUp,
  SlackSharedChannelFailed,
  SlackSharedChannelInvalidEmail,
  SlackSharedChannelPlanRequired,
  SlackSharedChannelRestricted,
  SlackSharedChannelTryLater,
  SlackSharedChannelsDisabled,
  SlackSharedChannelsScopesMissing,
  type WorkspaceActionNotAllowed,
  type WorkspaceNotFound,
  WorkspacesUnavailable,
} from "@zeke/shared/Server";
import { canManageSlack } from "@zeke/shared/workspacePermissions";
import { Effect, Option, type Redacted, Result } from "effect";
import {
  databaseFailures,
  workspaceActionNotAllowed,
  workspacesUnavailable,
  writeFailures,
} from "../Workspaces.ts";
import {
  type SlackApi,
  type SlackCallFailure,
  SlackMissingScope,
  SlackNotInChannel,
  SlackRateLimited,
  SlackRefused,
  SlackTokenRevoked,
  SlackUnavailable,
} from "./slackApi.ts";
import { notConnected, notSetUp } from "./slackRefusals.ts";
import { logSlackFailure } from "./slackTokenVault.ts";
import type { RunDatabase, SlackChange, SlackSetUp } from "./slackTypes.ts";

/**
 * Server-side orchestration for creating Slack Connect shared channels from
 * Zeke, toggling workspace opt-in, and resolving incoming Slack Connect invite
 * events (`shared_channel_invite_accepted`, `shared_channel_invite_declined`).
 *
 * Channel creation order:
 * 1. Pre-flight DB check (owner/admin role, connected workspace, shared
 *    channels enabled, Zeke Sync bot ready with `conversations.connect:write`,
 *    Zeke channel name available, and channel-create scope on admin or bot).
 * 2. Create the Slack channel with the acting admin's own Slack account first
 *    (`groups:write` / `channels:write`); fall back to Zeke Sync bot
 *    (`groups:write` / `channels:manage`) if the admin has no connected
 *    account with that scope.
 * 3. If the admin created the channel, add Zeke Sync to it (required before
 *    `conversations.inviteShared`).
 * 4. Send `conversations.inviteShared` with the Zeke Sync bot token.
 * 5. On failure in step 3 or 4 (before the invite is sent), best-effort
 *    archive the newly created empty Slack channel so no active orphan is left
 *    in Slack and nothing is written to Postgres.
 * 6. Persist the Slack channel, new Zeke channel, active link (with
 *    `emptyChannelBoundary`), and pending `slack_shared_invites` row atomically.
 */

const sharedChannelsDisabled = new SlackSharedChannelsDisabled({
  message: "Turn on shared channels in Settings › Slack first.",
});

const sharedScopesMissing = new SlackSharedChannelsScopesMissing({
  message: "Approve Zeke Sync with shared-channel permissions in Settings › Slack first.",
});

const planRequired = new SlackSharedChannelPlanRequired({
  message: "Slack Connect shared channels require a paid Slack plan.",
});

const restricted = new SlackSharedChannelRestricted({
  message:
    "Slack did not allow creating or sharing this channel. Check your Slack workspace's Slack Connect permissions.",
});

const invalidEmail = new SlackSharedChannelInvalidEmail({
  message: "Slack could not send an invite to that email address.",
});

const sameTeamEmail = new SlackSharedChannelInvalidEmail({
  message: "That email belongs to someone already in your Slack workspace.",
});

const tryLater = new SlackSharedChannelTryLater({
  message: "Slack asked Zeke to slow down. Try again in a moment.",
});

const zekeNameTaken = new ChannelNameTaken({
  message: "A channel with that name already exists in Zeke.",
});

const slackNameTaken = new ChannelNameTaken({
  message: "A channel with that name already exists in Slack.",
});

const invalidSlackName = new SlackSharedChannelFailed({
  message: "Slack did not accept that channel name.",
});

const genericFailed = new SlackSharedChannelFailed({
  message: "Slack could not create or share that channel.",
});

const planRequiredCodes = new Set([
  "paid_only",
  "paid_teams_only",
  "free_team_not_allowed",
  "not_paid",
]);

const invalidEmailCodes = new Set(["invalid_email", "invalid_emails"]);

const sameTeamEmailCodes = new Set([
  "cannot_invite_same_team",
  "user_already_in_team",
  "cant_invite_self",
  "user_in_same_workspace",
]);

const restrictedCodes = new Set([
  "restricted_action",
  "restricted_action_read_only_channel",
  "restricted_action_non_threadable_channel",
  "user_cannot_create_channel",
  "not_allowed_token_type",
  "ekm_access_denied",
  "org_login_required",
  "no_permission",
  "no_external_invite_permission",
  "cannot_share_channel",
  "cant_share_channel",
  "channel_type_not_supported",
  "feature_not_enabled",
  "too_many_shared_channels",
  "max_connections_reached",
  "channel_limit_exceeded",
  "not_host_organization",
  "is_archived",
  "cant_invite",
]);

const invalidNameCodes = new Set([
  "invalid_name",
  "invalid_name_specials",
  "invalid_name_punctuation",
  "invalid_name_maxlength",
  "invalid_name_required",
]);

export type CreateSlackSharedChannelFailure =
  | SlackNotSetUp
  | SlackNotConnected
  | SlackSharedChannelsDisabled
  | SlackSharedChannelsScopesMissing
  | SlackSharedChannelPlanRequired
  | SlackSharedChannelRestricted
  | SlackSharedChannelInvalidEmail
  | SlackSharedChannelTryLater
  | SlackSharedChannelFailed
  | ChannelNameTaken
  | WorkspaceNotFound
  | WorkspaceActionNotAllowed
  | WorkspacesUnavailable;

interface CreatedSlackChannel {
  readonly slackChannelId: string;
  readonly name: string;
  readonly isPrivate: boolean;
  readonly createdSeconds: number | null;
  readonly creatorSlackUserId: string | null;
  readonly createdBy: "admin" | "bot";
}

/** Maps a Slack Web API failure during shared-channel creation or invite to a typed wire error. */
export const mapSlackSharedFailure = (
  failure: SlackCallFailure | WorkspacesUnavailable,
): CreateSlackSharedChannelFailure => {
  if (failure instanceof WorkspacesUnavailable) {
    return failure;
  }
  if (failure instanceof SlackRateLimited) {
    return tryLater;
  }
  if (failure instanceof SlackUnavailable) {
    return workspacesUnavailable;
  }
  if (failure instanceof SlackMissingScope || failure instanceof SlackTokenRevoked) {
    return sharedScopesMissing;
  }
  if (failure instanceof SlackNotInChannel) {
    return genericFailed;
  }
  if (failure instanceof SlackRefused) {
    if (failure.code === "name_taken") {
      return slackNameTaken;
    }
    if (planRequiredCodes.has(failure.code)) {
      return planRequired;
    }
    if (invalidEmailCodes.has(failure.code)) {
      return invalidEmail;
    }
    if (sameTeamEmailCodes.has(failure.code)) {
      return sameTeamEmail;
    }
    if (restrictedCodes.has(failure.code)) {
      return restricted;
    }
    if (invalidNameCodes.has(failure.code)) {
      return invalidSlackName;
    }
    return genericFailed;
  }
  return failure satisfies never;
};

/** Logs a Slack call failure (fixed category only) and returns its mapped wire error. */
const failSlackCall = (
  label: string,
  failure: SlackCallFailure | WorkspacesUnavailable,
): Effect.Effect<never, CreateSlackSharedChannelFailure> =>
  failure instanceof WorkspacesUnavailable
    ? Effect.fail(failure)
    : logSlackFailure(label, failure).pipe(
        Effect.andThen(Effect.fail(mapSlackSharedFailure(failure))),
      );

export interface SlackSharedChannelsDeps {
  readonly run: RunDatabase;
  readonly setUp: SlackSetUp | undefined;
  readonly withBot: boolean;
  readonly slackApi: SlackApi;
  readonly withAccountToken: <A>(
    member: WorkspaceMember,
    call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
  ) => Effect.Effect<Option.Option<A>, SlackCallFailure | WorkspacesUnavailable>;
  readonly withBotToken: <A>(
    workspaceId: string,
    call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
  ) => Effect.Effect<Option.Option<A>, SlackCallFailure | WorkspacesUnavailable>;
}

export const makeSlackSharedChannels = (deps: SlackSharedChannelsDeps) => {
  const { run, setUp, withBot, slackApi, withAccountToken, withBotToken } = deps;

  const setEnabled = (
    member: WorkspaceMember,
    enabled: boolean,
  ): Effect.Effect<
    { readonly changed: boolean },
    | SlackNotConnected
    | SlackSharedChannelsScopesMissing
    | WorkspaceNotFound
    | WorkspaceActionNotAllowed
    | WorkspacesUnavailable
  > =>
    run(setSlackAllowSharedChannels(member, enabled)).pipe(
      Effect.catchTags({
        ...writeFailures,
        SlackSharedNotConnected: () => Effect.fail(notConnected),
        SlackSharedMissingScopes: () => Effect.fail(sharedScopesMissing),
      }),
    );

  const archiveOrphanChannel = (
    member: WorkspaceMember,
    slackChannelId: string,
    createdBy: "admin" | "bot",
  ): Effect.Effect<void> => {
    const archiveWith = (who: "admin" | "bot") =>
      who === "admin"
        ? withAccountToken(member, (token) => slackApi.archiveChannel(token, slackChannelId))
        : withBotToken(member.workspaceId, (token) =>
            slackApi.archiveChannel(token, slackChannelId),
          );
    const primary = archiveWith(createdBy);
    const withFallback =
      createdBy === "bot"
        ? primary.pipe(Effect.asVoid)
        : primary.pipe(
            Effect.flatMap((archived) =>
              Option.isSome(archived) ? Effect.void : archiveWith("bot").pipe(Effect.asVoid),
            ),
            Effect.catch(() => archiveWith("bot").pipe(Effect.asVoid)),
          );
    return withFallback.pipe(
      Effect.catch(() =>
        Effect.logWarning(
          "Archiving an unshared Slack channel after a failed invite did not succeed.",
        ),
      ),
    );
  };

  const createSlackChannel = (
    member: WorkspaceMember,
    prepared: PreparedSlackSharedChannel,
    input: { readonly name: string; readonly isPrivate: boolean },
  ): Effect.Effect<CreatedSlackChannel, CreateSlackSharedChannelFailure> => {
    const createWithBot = () =>
      withBotToken(member.workspaceId, (token) => slackApi.createChannel(token, input)).pipe(
        Effect.flatMap((result) =>
          Option.isSome(result)
            ? Effect.succeed<CreatedSlackChannel>({
                ...result.value,
                createdBy: "bot",
                creatorSlackUserId: null,
              })
            : Effect.fail(sharedScopesMissing),
        ),
        Effect.catch((failure) =>
          failure instanceof SlackSharedChannelsScopesMissing
            ? Effect.fail(failure)
            : failSlackCall("Creating a Slack shared channel as Zeke Sync", failure),
        ),
      );

    if (prepared.adminCreator === null) {
      return createWithBot();
    }
    const adminSlackUserId = prepared.adminCreator.slackUserId;
    return withAccountToken(member, (token) => slackApi.createChannel(token, input)).pipe(
      Effect.result,
      Effect.flatMap((attempt) => {
        if (Result.isSuccess(attempt) && Option.isSome(attempt.success)) {
          return Effect.succeed<CreatedSlackChannel>({
            ...attempt.success.value,
            createdBy: "admin",
            creatorSlackUserId: adminSlackUserId,
          });
        }
        const canFallback =
          Result.isSuccess(attempt) ||
          attempt.failure instanceof SlackMissingScope ||
          attempt.failure instanceof SlackTokenRevoked;
        if (canFallback && prepared.botCanCreate) {
          return createWithBot();
        }
        return Result.isFailure(attempt)
          ? failSlackCall("Creating a Slack shared channel as an admin", attempt.failure)
          : Effect.fail(sharedScopesMissing);
      }),
    );
  };

  const create = (
    member: WorkspaceMember,
    request: CreateSlackSharedChannelRequest,
  ): Effect.Effect<SlackSharedChannelLinkMade, CreateSlackSharedChannelFailure> =>
    Effect.gen(function* () {
      if (!canManageSlack(member.role)) {
        return yield* workspaceActionNotAllowed;
      }
      if (setUp === undefined) {
        return yield* notSetUp;
      }
      const visibility = request.visibility ?? "private";
      const isPrivate = visibility === "private";
      const recipientEmail = normalizeInviteEmail(request.recipientEmail);
      const externalLimited = request.externalLimited ?? true;

      const prepared = yield* run(
        prepareSlackSharedChannel(member, { name: request.name, visibility }),
      ).pipe(
        Effect.catchTags({
          ...writeFailures,
          SlackSharedNotConnected: () => Effect.fail(notConnected),
          SlackSharedNotEnabled: () => Effect.fail(sharedChannelsDisabled),
          SlackSharedMissingScopes: () => Effect.fail(sharedScopesMissing),
          ChannelNameInUse: () => Effect.fail(zekeNameTaken),
        }),
      );

      // Step 1: Create the Slack channel — admin's own Slack account first, Zeke Sync fallback.
      const created = yield* createSlackChannel(member, prepared, {
        name: request.name,
        isPrivate,
      });

      // Step 2: Ensure Zeke Sync bot is a member of the channel (required for `conversations.inviteShared`).
      if (created.createdBy === "admin") {
        const putBotIn = isPrivate
          ? withAccountToken(member, (token) =>
              slackApi.inviteToChannel(token, {
                slackChannelId: created.slackChannelId,
                slackUserId: prepared.botUserId,
              }),
            )
          : withBotToken(member.workspaceId, (token) =>
              slackApi.joinChannel(token, created.slackChannelId),
            ).pipe(
              Effect.catch((joinFailure) => {
                if (joinFailure instanceof WorkspacesUnavailable) {
                  return Effect.fail(joinFailure);
                }
                if (
                  joinFailure instanceof SlackMissingScope ||
                  joinFailure instanceof SlackRefused
                ) {
                  return withAccountToken(member, (token) =>
                    slackApi.inviteToChannel(token, {
                      slackChannelId: created.slackChannelId,
                      slackUserId: prepared.botUserId,
                    }),
                  );
                }
                return Effect.fail(joinFailure);
              }),
            );
        const joined = yield* putBotIn.pipe(Effect.result);
        if (Result.isFailure(joined) || Option.isNone(joined.success)) {
          yield* archiveOrphanChannel(member, created.slackChannelId, created.createdBy);
          return Result.isFailure(joined)
            ? yield* failSlackCall("Adding Zeke Sync to a new shared channel", joined.failure)
            : yield* sharedScopesMissing;
        }
      }

      // Step 3: Send the Slack Connect external invite using the Zeke Sync bot token.
      const invited = yield* withBotToken(member.workspaceId, (token) =>
        slackApi.inviteShared(token, {
          slackChannelId: created.slackChannelId,
          email: recipientEmail,
          externalLimited,
        }),
      ).pipe(Effect.result);

      if (Result.isFailure(invited) || Option.isNone(invited.success)) {
        yield* archiveOrphanChannel(member, created.slackChannelId, created.createdBy);
        return Result.isFailure(invited)
          ? yield* failSlackCall("Sending a Slack Connect shared channel invite", invited.failure)
          : yield* sharedScopesMissing;
      }

      // Step 4: Persist the Slack channel, new Zeke channel, link, and pending invite atomically.
      return yield* run(
        createSlackSharedChannelLink(member, {
          slackChannelId: created.slackChannelId,
          name: request.name,
          visibility,
          slackInviteId: invited.success.value.inviteId,
          recipientEmail,
          creatorSlackUserId: created.creatorSlackUserId,
          botMember: true,
          slackCreatedAt:
            created.createdSeconds === null ? null : new Date(created.createdSeconds * 1000),
          withBot,
        }),
      ).pipe(
        Effect.catchTags({
          ...writeFailures,
          SlackSharedNotConnected: () => Effect.fail(notConnected),
          ChannelNameInUse: () => Effect.fail(zekeNameTaken),
        }),
      );
    });

  const inviteResolved = (input: {
    readonly teamId: string;
    readonly slackInviteId?: string;
    readonly slackChannelId?: string;
    readonly outcome: "accepted" | "declined";
  }): Effect.Effect<ReadonlyArray<SlackChange>, WorkspacesUnavailable> =>
    run(resolveSlackSharedInvite(input)).pipe(
      Effect.map((outcome): ReadonlyArray<SlackChange> =>
        outcome !== undefined && (outcome.changed || outcome.linksChanged)
          ? [{ workspaceId: outcome.workspaceId, linksChanged: outcome.linksChanged }]
          : [],
      ),
      Effect.catchTags(databaseFailures),
    );

  return {
    setEnabled,
    create,
    inviteResolved,
  };
};
