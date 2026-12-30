import { grantsDmSync } from "@zeke/shared/slackDms";
import {
  type ChannelAccess,
  type Database,
  resumeChannelSlackDmSync,
  type ResumedChannelSlackDm,
  setSlackAllowDmSync,
  startSlackDmSync,
  stopChannelSlackDmSync,
  type StoppedChannelSlackDm,
  stopSlackDmSync,
  type WorkspaceMember,
} from "@zeke/db";
import {
  SlackAccountNeeded,
  SlackDmScopesMissing,
  SlackDmSyncDisabled,
  SlackDmSyncRemoving,
  type SlackNotConnected,
  type WorkspaceActionNotAllowed,
  type WorkspaceNotFound,
  type WorkspacesUnavailable,
} from "@zeke/shared/Server";
import { type Cause, Effect } from "effect";
import { databaseFailures, workspaceNotFound, writeFailures } from "../Workspaces.ts";
import { notConnected } from "./slackRefusals.ts";

/**
 * Server-side orchestration for per-person Slack DM sync settings and
 * workspace policy (`slackDmSync.ts` in `@zeke/db`). Kept in its own
 * module so discovery, history and copy-removal orchestration in later
 * layers stay isolated from `Slack.ts`.
 */

export const dmSyncDisabled = new SlackDmSyncDisabled({
  message: "An admin has turned off Slack direct message sync for this workspace.",
});

const dmAccountNeeded = new SlackAccountNeeded({
  message: "Connect your Slack account first to sync your direct messages.",
});

const dmScopesMissing = new SlackDmScopesMissing({
  message: "Zeke needs permission from Slack to read your direct messages.",
});

const dmSyncRemoving = new SlackDmSyncRemoving({
  message: "Previous Slack direct message copies are still being removed. Try again shortly.",
});

/**
 * Whether an OAuth authorize request should ask Slack for the optional DM
 * scopes: only on personal OAuth (`purpose: "own"`) while the workspace
 * allows DM sync, when the member explicitly requested DMs (`dms: true`)
 * or is reconnecting an account that already granted DM scopes or has DM
 * sync active/revoked (so a routine reconnect does not drop them).
 */
export const asksDmScopes = (input: {
  readonly purpose: "workspace" | "own";
  readonly allowDmSync: boolean;
  readonly requestDms: boolean;
  readonly grantedScopes: string | null;
  readonly dmSyncActiveOrRevoked: boolean;
}): boolean =>
  input.purpose === "own" &&
  input.allowDmSync &&
  (input.requestDms ||
    (input.grantedScopes !== null && grantsDmSync(input.grantedScopes)) ||
    input.dmSyncActiveOrRevoked);

export const makeSlackDmSync = (input: {
  readonly run: <A, E>(
    effect: Effect.Effect<A, E, Database>,
  ) => Effect.Effect<A, E | Cause.TimeoutError>;
}) => {
  const { run } = input;

  const setAllow = (
    member: WorkspaceMember,
    allowed: boolean,
  ): Effect.Effect<
    { readonly changed: boolean; readonly linksChanged: boolean },
    SlackNotConnected | WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
  > =>
    run(setSlackAllowDmSync(member, allowed)).pipe(
      Effect.catchTags({
        ...writeFailures,
        SlackDmNotConnected: () => Effect.fail(notConnected),
      }),
    );

  const start = (
    member: WorkspaceMember,
  ): Effect.Effect<
    { readonly activated: boolean },
    | SlackNotConnected
    | SlackDmSyncDisabled
    | SlackAccountNeeded
    | SlackDmScopesMissing
    | SlackDmSyncRemoving
    | WorkspaceNotFound
    | WorkspacesUnavailable
  > =>
    run(startSlackDmSync(member)).pipe(
      Effect.catchTags({
        ...databaseFailures,
        NotAWorkspaceMember: () => Effect.fail(workspaceNotFound),
        SlackDmNotConnected: () => Effect.fail(notConnected),
        SlackDmSyncNotAllowed: () => Effect.fail(dmSyncDisabled),
        SlackDmAccountMissing: () => Effect.fail(dmAccountNeeded),
        SlackDmMissingScopes: () => Effect.fail(dmScopesMissing),
        SlackDmRemovalInProgress: () => Effect.fail(dmSyncRemoving),
      }),
    );

  const stop = (
    member: WorkspaceMember,
    options: { readonly removeCopies: boolean },
  ): Effect.Effect<
    { readonly changed: boolean; readonly linksChanged: boolean; readonly removing: boolean },
    WorkspaceNotFound | WorkspacesUnavailable
  > =>
    run(stopSlackDmSync(member, options)).pipe(
      Effect.catchTags({
        ...databaseFailures,
        NotAWorkspaceMember: () => Effect.fail(workspaceNotFound),
      }),
    );

  const stopChannel = (
    access: ChannelAccess,
  ): Effect.Effect<StoppedChannelSlackDm, WorkspacesUnavailable> =>
    run(stopChannelSlackDmSync(access)).pipe(Effect.catchTags(databaseFailures));

  const resumeChannel = (
    access: ChannelAccess,
  ): Effect.Effect<
    ResumedChannelSlackDm,
    | SlackNotConnected
    | SlackDmSyncDisabled
    | SlackAccountNeeded
    | SlackDmScopesMissing
    | WorkspacesUnavailable
  > =>
    run(resumeChannelSlackDmSync(access)).pipe(
      Effect.catchTags({
        ...databaseFailures,
        SlackDmNotConnected: () => Effect.fail(notConnected),
        SlackDmSyncNotAllowed: () => Effect.fail(dmSyncDisabled),
        SlackDmAccountMissing: () => Effect.fail(dmAccountNeeded),
        SlackDmMissingScopes: () => Effect.fail(dmScopesMissing),
      }),
    );

  return {
    setAllow,
    start,
    stop,
    stopChannel,
    resumeChannel,
  };
};
