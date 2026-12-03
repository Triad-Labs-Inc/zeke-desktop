import type {
  SlackChannelLinked,
  SlackChannelUnlinked,
  SlackLinkBotAdded,
  SlackLinkChoicesView,
  SlackLinkRequest,
  SlackLinkTarget,
} from "@zeke/shared";
import { SlackLinkNotFound } from "@zeke/shared";
import { Effect, Result } from "effect";
import { describeFailure } from "../accounts/accountSessions.ts";
import { type ServerApi, type SlackCallFailure, ServerUnreachable } from "../ServerApi.ts";
import { channelsTab } from "./slackChannelsLists.ts";
import { addBotNoticeFor, noticeFor, slackNotices } from "./slackNotices.ts";
import { makeTabLoads, type TabDeps } from "./slackPagedActions.ts";
import {
  withRowFailed,
  withRowOutdated,
  withRowReplaced,
  withRowSaving,
} from "./slackPagedLists.ts";

/**
 * The Channels tab's calls, for `Slack`: loading its pages (the shared
 * runner, `slackPagedActions.ts`), the window saying whether it shows the
 * tab, the link dialog's choices, and an owner's or admin's link or
 * unlink. The rules are `slackChannelsLists.ts`'s; `Slack` hands its
 * state and the steps it shares with the connection's actions.
 */
export const makeChannelsActions = (
  deps: TabDeps & {
    readonly server: ServerApi["Service"];
    /** Loads the connection again, quietly: a link changes the tab's count. */
    readonly reloadConnection: Effect.Effect<void>;
    /** Runs `effect` apart, in `Slack`'s scope: what follows an answer never holds the call. */
    readonly inBackground: (effect: Effect.Effect<void>) => Effect.Effect<void>;
    /** "Add Zeke Sync" worked: the channel list's `botPosts` may change (`Slack.followBot`). */
    readonly botAdded: Effect.Effect<void>;
  },
) => {
  const { server, getState, updateState, sessionFor, afterRefusal, inBackground } = deps;
  const loads = makeTabLoads(
    channelsTab,
    (load) =>
      server.listSlackChannels(load.token, load.workspaceId, {
        query: load.query,
        cursor: load.cursor,
        ...(load.limit === undefined ? {} : { limit: load.limit }),
      }),
    "Slack's channels",
    deps,
  );

  /**
   * Runs a link, an unlink or an "Add Zeke Sync" of Slack channel
   * `slackChannelId` on the workspace on screen. Its row shows as being
   * saved until the row as the server answered it is in place; an answer
   * without it leaves the row outdated until the tab's reload brings it,
   * however that reload goes, so its switch is never pressable in its old
   * position. The call answers as soon as the server does; the reloads
   * run after it.
   */
  const changeLink = (
    accountId: string,
    workspaceId: string,
    slackChannelId: string,
    request: SlackLinkRequest,
  ) =>
    Effect.gen(function* () {
      const session = yield* sessionFor(accountId, workspaceId);
      if (session === undefined) {
        return;
      }
      const channelName =
        channelsTab.get(yield* getState).list?.rows.find((row) => row.id === slackChannelId)
          ?.name ?? "";
      const saving = (on: boolean) =>
        updateState((current) =>
          withRowSaving(channelsTab, current, accountId, workspaceId, slackChannelId, on),
        );
      yield* saving(true);
      const call: Effect.Effect<
        SlackChannelLinked | SlackChannelUnlinked | SlackLinkBotAdded,
        SlackCallFailure
      > =
        request.kind === "link"
          ? server.linkSlackChannel(session.token, workspaceId, slackChannelId, request.target)
          : request.kind === "unlink"
            ? server.unlinkSlackChannel(session.token, workspaceId, request.linkId)
            : server.addSlackBot(session.token, workspaceId, request.linkId);
      const answer = yield* Effect.result(call);
      /** The row is outdated until a reload started now brings it. */
      const outdatedUntilReload = updateState((current) =>
        withRowOutdated(channelsTab, current, accountId, workspaceId, slackChannelId),
      ).pipe(Effect.andThen(inBackground(loads.reload)));
      const reloadConnection = inBackground(deps.reloadConnection);
      if (Result.isSuccess(answer)) {
        const row = answer.success.channel;
        if (row === undefined || row === null) {
          // A server whose answer does not carry the row, or a row the
          // person no longer sees: the reload says.
          yield* outdatedUntilReload;
        } else {
          yield* updateState((current) =>
            withRowSaving(
              channelsTab,
              withRowReplaced(channelsTab, current, accountId, workspaceId, slackChannelId, row),
              accountId,
              workspaceId,
              slackChannelId,
              false,
            ),
          );
          // Others' rows may have changed meanwhile.
          yield* inBackground(loads.reload);
        }
        if (request.kind === "bot") {
          yield* inBackground(deps.botAdded);
        }
        yield* reloadConnection;
        return;
      }
      const failure = answer.failure;
      const what =
        request.kind === "link"
          ? "Linking a Slack channel"
          : request.kind === "unlink"
            ? "Unlinking a Slack channel"
            : "Adding Zeke Sync to a Slack channel";
      yield* Effect.logWarning(`${what} failed: ${describeFailure(failure)}`);
      if (request.kind === "unlink" && failure instanceof SlackLinkNotFound) {
        // The link is off already, as the person asked.
        yield* outdatedUntilReload;
        yield* reloadConnection;
        return;
      }
      const canRetry = failure instanceof ServerUnreachable;
      yield* updateState((current) =>
        withRowFailed(channelsTab, current, accountId, workspaceId, {
          slackChannelId,
          channelName,
          notice:
            request.kind === "bot"
              ? addBotNoticeFor(failure)
              : noticeFor(failure, slackNotices.notAllowedLinks),
          request,
          canRetry,
        }),
      );
      yield* afterRefusal(session, workspaceId, failure);
      // Even unreachable, the request may have reached the server: the row
      // as it is now says, once a reload brings it. Try again stays offered.
      yield* outdatedUntilReload;
      yield* reloadConnection;
    });

  /** The link dialog's choices for Slack channel `slackChannelId`, from the server. */
  const linkChoices = (
    accountId: string,
    workspaceId: string,
    slackChannelId: string,
  ): Effect.Effect<SlackLinkChoicesView> =>
    Effect.gen(function* () {
      const session = yield* sessionFor(accountId, workspaceId);
      if (session === undefined) {
        return { kind: "failed", notice: slackNotices.notDone, canRetry: true } as const;
      }
      const answer = yield* server
        .slackLinkChoices(session.token, workspaceId, slackChannelId)
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        return { kind: "choices", channels: answer.success.channels } as const;
      }
      yield* Effect.logWarning(
        `Loading a link's choices failed: ${describeFailure(answer.failure)}`,
      );
      yield* afterRefusal(session, workspaceId, answer.failure);
      return {
        kind: "failed",
        notice: noticeFor(answer.failure, slackNotices.notAllowedLinks),
        canRetry: answer.failure instanceof ServerUnreachable,
      } as const;
    });

  return {
    /** Loads the Channels tab's first page for `query` (empty for everyone). */
    searchChannels: (accountId: string, workspaceId: string, query: string) =>
      loads.search(accountId, workspaceId, query, null),
    /** Loads the Channels tab's next page. */
    moreChannels: loads.more,
    /** Starts the search the window asked for, if it could not start then and can now. */
    loadWanted: loads.loadWanted,
    /** Loads the search shown again, if the window shows the tab: for `Live`. */
    reloadChannels: loads.reload,
    /** The window shows the Channels tab of the workspace on screen, or no longer does. */
    setChannelsShown: loads.setShown,
    linkChoices,
    /** Links a Slack channel (the tab's `id`) to a new or an existing channel (owners and admins). */
    linkChannel: (
      accountId: string,
      workspaceId: string,
      slackChannelId: string,
      target: SlackLinkTarget,
    ) => changeLink(accountId, workspaceId, slackChannelId, { kind: "link", target }),
    /** Turns the link `linkId` of Slack channel `slackChannelId` off (owners and admins). */
    unlinkChannel: (
      accountId: string,
      workspaceId: string,
      slackChannelId: string,
      linkId: string,
    ) => changeLink(accountId, workspaceId, slackChannelId, { kind: "unlink", linkId }),
    /**
     * "Add Zeke Sync": puts the bot in the Slack channel of link `linkId`
     * (owners and admins, where the row offers it: `canAddBot`).
     */
    addBot: (accountId: string, workspaceId: string, slackChannelId: string, linkId: string) =>
      changeLink(accountId, workspaceId, slackChannelId, { kind: "bot", linkId }),
  };
};
