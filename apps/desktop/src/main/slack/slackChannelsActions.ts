import {
  type SlackLinkRequest,
  type SlackLinkTarget,
  WorkspaceActionNotAllowed,
} from "@zeke/shared";
import { Effect, Result } from "effect";
import type { SignedInSession } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { ServerApi, SlackCallFailure } from "../ServerApi.ts";
import {
  type ChannelsRequest,
  finishChannelsLoad,
  type StartedChannelsLoad,
  startChannelsLoad,
  startWantedChannelsLoad,
  withChannelsShown,
  withChannelsWanted,
  withLinkFailed,
  withLinking,
} from "./slackChannelsLists.ts";
import { isOnScreen, type SlackState } from "./slackLists.ts";
import { noticeFor, slackNotices } from "./slackNotices.ts";

/**
 * The Channels tab's calls, for `Slack`: loading its pages, the window
 * saying whether it shows the tab, and an owner's or admin's link or
 * unlink. The rules are `slackChannelsLists.ts`'s; `Slack` hands its
 * state and the steps it shares with the connection's actions.
 */
export const makeChannelsActions = (deps: {
  readonly server: ServerApi["Service"];
  readonly getState: Effect.Effect<SlackState>;
  readonly modifyState: <A>(
    modify: (current: SlackState) => readonly [A, SlackState],
  ) => Effect.Effect<A>;
  readonly updateState: (update: (current: SlackState) => SlackState) => Effect.Effect<void>;
  /** The account's session for an action on the workspace on screen, or `undefined`. */
  readonly sessionFor: (
    accountId: string,
    workspaceId: string,
  ) => Effect.Effect<SignedInSession | undefined>;
  /** Repairs what a refusal says is out of date: a 401 or a workspace gone. */
  readonly afterRefusal: (
    session: SignedInSession,
    workspaceId: string | undefined,
    failure: SlackCallFailure,
  ) => Effect.Effect<void>;
  /** Loads the connection again, quietly: a link changes the tab's count. */
  readonly reloadConnection: Effect.Effect<void>;
}) => {
  const { server, getState, modifyState, updateState, sessionFor, afterRefusal } = deps;

  const runChannelsLoad = (load: StartedChannelsLoad): Effect.Effect<void> =>
    Effect.gen(function* () {
      const answer = yield* server
        .listSlackChannels(load.token, load.workspaceId, {
          query: load.query,
          cursor: load.cursor,
          ...(load.limit === undefined ? {} : { limit: load.limit }),
        })
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        const reloadNow = yield* modifyState((current) =>
          finishChannelsLoad(current, load.number, { kind: "page", page: answer.success }),
        );
        if (reloadNow) {
          yield* loadChannels({ kind: "reload" });
        }
        return;
      }
      yield* Effect.logWarning(
        `Loading Slack's channels failed: ${describeFailure(answer.failure)}`,
      );
      const latest = (yield* getState).channels?.load?.number === load.number;
      const reloadNow = yield* modifyState((current) =>
        finishChannelsLoad(current, load.number, {
          kind: "failed",
          refused: answer.failure instanceof WorkspaceActionNotAllowed,
        }),
      );
      if (latest) {
        yield* afterRefusal(
          { accountId: load.accountId, token: load.token },
          load.workspaceId,
          answer.failure,
        );
      }
      if (reloadNow) {
        yield* loadChannels({ kind: "reload" });
      }
    });

  const loadChannels = (request: ChannelsRequest): Effect.Effect<void> =>
    Effect.gen(function* () {
      const started = yield* modifyState((current) => startChannelsLoad(current, request));
      if (started !== undefined) {
        yield* runChannelsLoad(started);
      }
    });

  /** Runs `request` for the workspace on screen through `accountId` only. */
  const onScreen = (accountId: string, workspaceId: string, request: ChannelsRequest) =>
    Effect.gen(function* () {
      if ((yield* sessionFor(accountId, workspaceId)) !== undefined) {
        yield* loadChannels(request);
      }
    });

  /**
   * Runs a link or an unlink of Slack channel `slackChannelId` on the
   * workspace on screen: its row shows as being saved until the answer, a
   * failure stays under the row with Try again, and the tab and the
   * connection load again either way (the rows may have changed
   * meanwhile).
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
      yield* updateState((current) =>
        withLinking(current, accountId, workspaceId, slackChannelId, true),
      );
      const call: Effect.Effect<unknown, SlackCallFailure> =
        request.kind === "link"
          ? server.linkSlackChannel(session.token, workspaceId, slackChannelId, request.target)
          : server.unlinkSlackChannel(session.token, workspaceId, request.linkId);
      const answer = yield* Effect.result(call);
      yield* updateState((current) =>
        withLinking(current, accountId, workspaceId, slackChannelId, false),
      );
      if (Result.isFailure(answer)) {
        const what = request.kind === "link" ? "Linking" : "Unlinking";
        yield* Effect.logWarning(
          `${what} a Slack channel failed: ${describeFailure(answer.failure)}`,
        );
        yield* updateState((current) =>
          withLinkFailed(current, accountId, workspaceId, {
            slackChannelId,
            notice: noticeFor(answer.failure, slackNotices.notAllowedLinks),
            request,
          }),
        );
        yield* afterRefusal(session, workspaceId, answer.failure);
      }
      if (isOnScreen(yield* getState, accountId, workspaceId)) {
        yield* loadChannels({ kind: "reload" });
        yield* deps.reloadConnection;
      }
    });

  return {
    /** Loads the Channels tab's first page for `query` (empty for everyone). */
    searchChannels: (accountId: string, workspaceId: string, query: string) =>
      // A search comes from the tab on screen, whatever order its report
      // and the search reached this process in.
      // The ask is kept, so it starts once it can if it cannot now.
      updateState((current) =>
        withChannelsShown(
          withChannelsWanted(current, accountId, workspaceId, query),
          accountId,
          workspaceId,
          true,
        ),
      ).pipe(Effect.andThen(onScreen(accountId, workspaceId, { kind: "search", query }))),
    /** Loads the Channels tab's next page. */
    moreChannels: (accountId: string, workspaceId: string) =>
      onScreen(accountId, workspaceId, { kind: "more" }),
    /**
     * Starts the search the window asked for, if it could not start then
     * and can now: after every change of the target (its workspace on
     * screen, its token).
     */
    loadWanted: Effect.gen(function* () {
      // Most changes start nothing: no write, so the window is told nothing.
      if (startWantedChannelsLoad(yield* getState)[0] === undefined) {
        return;
      }
      const started = yield* modifyState(startWantedChannelsLoad);
      if (started !== undefined) {
        yield* runChannelsLoad(started);
      }
    }),
    /** Loads the search shown again, if the window shows the tab: for `Live`. */
    reloadChannels: loadChannels({ kind: "reload" }),
    /** The window shows the Channels tab of the workspace on screen, or no longer does. */
    setChannelsShown: (accountId: string, workspaceId: string, shown: boolean) =>
      updateState((current) => withChannelsShown(current, accountId, workspaceId, shown)),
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
  };
};
