import type { SlackAutoSyncAction } from "@zeke/shared";
import { Effect, Result } from "effect";
import { describeFailure } from "../accounts/accountSessions.ts";
import { type ServerApi, ServerUnreachable } from "../ServerApi.ts";
import { autoSyncTab } from "./slackAutoSyncLists.ts";
import { autoSyncNoticeFor } from "./slackNotices.ts";
import { makeTabLoads, type TabDeps } from "./slackPagedActions.ts";
import { withRowFailed, withRowOutdated, withRowSaving } from "./slackPagedLists.ts";

/**
 * "Auto-sync new channels" calls, for `Slack`: loading its list (the
 * paged tabs' runner, `slackPagedActions.ts`, with one page), the window
 * saying whether it shows Settings › Slack, and an owner's or admin's decision on a held or auto-synced channel.
 * The rules are `slackAutoSyncLists.ts`'s. The switch is one of
 * `Slack`'s workspace actions (`runWorkspaceAction`).
 */
export const makeAutoSyncActions = (
  deps: TabDeps & {
    readonly server: ServerApi["Service"];
    /** Loads the connection again, quietly. */
    readonly reloadConnection: Effect.Effect<void>;
    /** Loads the Channels tab's search again, if the window shows it. */
    readonly reloadChannels: Effect.Effect<void>;
    /** Runs `effect` apart, in `Slack`'s scope: what follows an answer never holds the call. */
    readonly inBackground: (effect: Effect.Effect<void>) => Effect.Effect<void>;
  },
) => {
  const { server, getState, updateState, sessionFor, afterRefusal, inBackground } = deps;
  const loads = makeTabLoads(
    autoSyncTab,
    (load) => server.listSlackAutoSync(load.token, load.workspaceId),
    "Slack's auto-synced channels",
    deps,
  );

  /**
   * Runs `action` on Slack channel `slackChannelId` of the workspace on
   * screen. Its row shows as being decided until the server answered,
   * then outdated until the list's reload brings it as it is now. The
   * call answers as soon as the server does; the reloads run after it.
   */
  const decide = (
    accountId: string,
    workspaceId: string,
    slackChannelId: string,
    action: SlackAutoSyncAction,
  ) =>
    Effect.gen(function* () {
      const session = yield* sessionFor(accountId, workspaceId);
      if (session === undefined) {
        return;
      }
      const list = autoSyncTab.get(yield* getState).list;
      const channelName =
        [...(list?.rows ?? []), ...(list?.extra.synced ?? [])].find(
          (row) => row.id === slackChannelId,
        )?.name ?? "";
      yield* updateState((current) =>
        withRowSaving(autoSyncTab, current, accountId, workspaceId, slackChannelId, true),
      );
      const answer = yield* server
        .decideSlackAutoSync(session.token, workspaceId, slackChannelId, action)
        .pipe(Effect.result);
      if (Result.isFailure(answer)) {
        const failure = answer.failure;
        yield* Effect.logWarning(
          `Deciding for an auto-synced Slack channel failed: ${describeFailure(failure)}`,
        );
        yield* updateState((current) =>
          withRowFailed(autoSyncTab, current, accountId, workspaceId, {
            slackChannelId,
            channelName,
            notice: autoSyncNoticeFor(failure, action),
            action,
            canRetry: failure instanceof ServerUnreachable,
          }),
        );
        yield* afterRefusal(session, workspaceId, failure);
      }
      // Answered or not (an unreachable server may have taken it), the list
      // as it is now says, once a reload brings it.
      yield* updateState((current) =>
        withRowOutdated(autoSyncTab, current, accountId, workspaceId, slackChannelId),
      );
      yield* inBackground(loads.reload);
      yield* inBackground(deps.reloadChannels);
      yield* inBackground(deps.reloadConnection);
    });

  return {
    /** Loads the list (the window asks once it shows Settings › Slack). */
    loadAutoSync: (accountId: string, workspaceId: string) =>
      loads.search(accountId, workspaceId, "", null),
    /** Starts the load the window asked for, if it could not start then and can now. */
    loadWanted: loads.loadWanted,
    /** Loads the list again, if the window shows it: for `Live`. */
    reloadAutoSync: loads.reload,
    /** The window shows auto-sync's list of the workspace on screen, or no longer does. */
    setAutoSyncShown: loads.setShown,
    decide,
  };
};
